"""Abruf ueber finanzblick (worker/bank/finanzblick.py und runner.py) gegen
ein echtes lokales Postgres - finanzblick selbst ist per httpx.MockTransport
nachgebaut, es geht kein Aufruf hinaus.

Festgehalten wird:
- Anmeldung, Kontenliste und CSV-Export laufen wie in der Weboberflaeche;
  der Worker nennt sich "wosmeigeld", nicht Browser.
- Ein abgelehntes Passwort haelt die Verbindung an, und kein weiterer Lauf
  meldet sich damit noch einmal an.
- Ein Export, der Buchungen eines anderen Kontos enthaelt, wird verworfen.
- Abgerufen wird zur Pruefung (Importlauf 'bank_sync'), nicht gebucht.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx
import pytest
from app.bank import sealing
from app.bank.sealing import Pin
from app.core import config as api_config
from sqlalchemy import text

from worker import config as worker_config
from worker.bank import runner
from worker.bank.finanzblick import FinanzblickAccount, FinanzblickClient
from worker.bank.gateway import BankRefused, BankUnreachable, PinRejected
from worker.db import get_session_factory

GIRO_IBAN = "DE02120300000000202051"
CARD_IBAN = "DE02120300000000209999"
HEADER = (
    "Buchungsdatum;Wertstellungsdatum;Empfaenger;Verwendungszweck;Buchungstext;Betrag;IBAN;"
    "BIC;Kategorie;Konto;Umbuchung;Notiz;Schlagworte;SteuerKategorie;ParentKategorie;"
    "AbweichenderEmpfaenger;Splitbuchung;Auswertungsdatum"
)


@pytest.fixture(autouse=True)
def _secrets(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("SUPABASE_JWT_SECRET", "test-geheimnis-fuer-den-bankabruf-0123456789")
    monkeypatch.delenv("FINTS_PRODUCT_ID", raising=False)
    api_config.get_settings.cache_clear()
    worker_config.get_settings.cache_clear()
    yield
    api_config.get_settings.cache_clear()
    worker_config.get_settings.cache_clear()


def csv_rows(own_iban: str, *rows: tuple[str, str, str, str]) -> bytes:
    """(Datum TT.MM.JJJJ, Betrag mit Komma, Empfaenger, Zweck)"""
    lines = [HEADER]
    for day, amount, payee, purpose in rows:
        lines.append(
            f"{day};{day};{payee};{purpose};;{amount};;;Lebensmittel;{own_iban};;;;;Haushalt;;"
            f"False;{day}"
        )
    return ("\r\n".join(lines) + "\r\n").encode("utf-8")


class FakeFinanzblick:
    """Nachbau der finanzblick-Weboberflaechen-Schnittstelle."""

    def __init__(self, *, state: str = "Success", accounts: list[dict[str, Any]] | None = None,
                 exports: dict[str, bytes] | None = None) -> None:
        self.state = state
        self.accounts = accounts if accounts is not None else [
            _account("acc-giro", GIRO_IBAN, "Kontokorrent", "Giro"),
            _account("acc-card", CARD_IBAN, "Kreditkartenkonto", "CreditCard"),
            _account("acc-old", "DE02120300000000200000", "Altes Konto", "Giro", archived=True),
        ]
        self.exports = exports or {}
        self.logins = 0
        self.logouts = 0
        self.export_calls: list[tuple[str, str, str]] = []
        self.user_agents: set[str] = set()

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.user_agents.add(request.headers.get("user-agent", ""))
        path = request.url.path
        if path.endswith("/auth/user/loginWithCredentials"):
            self.logins += 1
            body = json.loads(request.content)
            assert body["platform"] == "Web" and body["redirectFromApp"] is None
            if self.state != "Success":
                return httpx.Response(200, json={"state": self.state})
            return httpx.Response(200, json={"state": "Success", "token": "tok-123"})
        if path.endswith("/auth/user/logout"):
            self.logouts += 1
            return httpx.Response(200)
        assert request.headers.get("authorization") == "Bearer tok-123"
        if path.endswith("/accounts/accountbases"):
            return httpx.Response(200, json=self.accounts)
        if "/importexport/Export/csv/" in path:
            account_id = path.rsplit("/", 1)[1]
            self.export_calls.append(
                (account_id, request.url.params["StartDate"], request.url.params["EndDate"])
            )
            return httpx.Response(200, content=self.exports.get(account_id, HEADER.encode()),
                                  headers={"content-type": "text/csv"})
        return httpx.Response(404)

    def factory(self, email: str, password: Pin) -> FinanzblickClient:
        assert password.reveal() == "geheim-123"
        return FinanzblickClient(email, password, transport=httpx.MockTransport(self.handler))


def _account(account_id: str, iban: str, name: str, kind: str, *, archived: bool = False,
             failed: bool = False, updated: datetime | None = None) -> dict[str, Any]:
    return {
        "id": account_id, "iban": iban, "bankCode": "12030000", "productName": name,
        "type": kind, "isArchiveAccount": archived, "autobankingFailed": failed,
        "lastUpdateDateUtc": (updated or datetime.now(UTC)).isoformat().replace("+00:00", "Z"),
    }


# ---------- Client ---------------------------------------------------------------


async def test_client_logs_in_lists_accounts_and_logs_out() -> None:
    fake = FakeFinanzblick()
    async with fake.factory("max@example.test", Pin("geheim-123")) as client:
        accounts = await client.accounts()
    assert [a.id for a in accounts] == ["acc-giro", "acc-card", "acc-old"]
    assert accounts[0].iban == GIRO_IBAN and accounts[2].archived
    assert fake.logins == 1 and fake.logouts == 1
    assert all(agent.startswith("wosmeigeld/") for agent in fake.user_agents)


@pytest.mark.parametrize(("state", "error", "text_part"), [
    ("CredentialsWrong", PinRejected, "Passwort"),
    ("UnknownUser", PinRejected, "Passwort"),
    ("AgreementsMissing", BankRefused, "Nutzungsbedingungen"),
    ("Failed", BankRefused, "Failed"),
])
async def test_login_refusals_are_named(state: str, error: type[Exception],
                                        text_part: str) -> None:
    fake = FakeFinanzblick(state=state)
    with pytest.raises(error, match=text_part):
        async with fake.factory("max@example.test", Pin("geheim-123")):
            pass


async def test_unreachable_and_changed_interfaces_are_clear_errors() -> None:
    def broken(_request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("weg")

    with pytest.raises(BankUnreachable):
        async with FinanzblickClient("m@example.test", Pin("x"),
                                     transport=httpx.MockTransport(broken)):
            pass

    def changed(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"errors": {"userEmail": ["unbekannt"]}})

    with pytest.raises(BankRefused, match="Schnittstelle"):
        async with FinanzblickClient("m@example.test", Pin("x"),
                                     transport=httpx.MockTransport(changed)):
            pass


async def test_export_of_another_account_is_rejected() -> None:
    fake = FakeFinanzblick(exports={
        "acc-giro": csv_rows(CARD_IBAN, ("01.12.2026", "-4,20", "Laden", "Einkauf")),
    })
    account = FinanzblickAccount("acc-giro", GIRO_IBAN, "12030000", "Kontokorrent", "Giro",
                                 None, False, False)
    async with fake.factory("max@example.test", Pin("geheim-123")) as client:
        with pytest.raises(BankRefused, match="anderen Kontos"):
            await client.export_csv(account, date(2026, 11, 1), date(2026, 12, 6))
    assert fake.export_calls[0][1] == "2026-11-01T00:00:00.000Z"
    assert fake.export_calls[0][2] == "2026-12-06T23:59:59.000Z"


# ---------- Ablauf ---------------------------------------------------------------


async def _sql(sql: str, params: dict[str, Any] | None = None) -> list[Any]:
    session_factory = get_session_factory()
    async with session_factory() as session:
        result = await session.execute(text(sql), params or {})
        rows = result.all() if result.returns_rows else []
        await session.commit()
    return rows


async def _household() -> tuple[uuid.UUID, uuid.UUID, uuid.UUID]:
    household_id, account_id, user_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await _sql("insert into auth.users (id, email) values (:id, :email)",
               {"id": str(user_id), "email": f"fb-{user_id}@example.test"})
    await _sql("insert into households (id, name) values (:id, 'finanzblick-Test')",
               {"id": str(household_id)})
    await _sql("insert into household_members (household_id, user_id, role, status) "
               "values (:h, :u, 'owner', 'active')", {"h": str(household_id), "u": str(user_id)})
    await _sql("insert into accounts (id, household_id, name, account_type) "
               "values (:id, :h, 'Girokonto', 'checking')",
               {"id": str(account_id), "h": str(household_id)})
    return household_id, account_id, user_id


async def _connection(household_id: uuid.UUID, user_id: uuid.UUID,
                      status: str = "needs_setup") -> uuid.UUID:
    connection_id = uuid.uuid4()
    await _sql(
        "insert into bank_connections (id, household_id, provider, label, login_name, "
        "pin_ciphertext, status, schedule_enabled, created_by) values (:id, :h, 'finanzblick', "
        "'finanzblick', 'max@example.test', :pin, :status, false, :user)",
        {"id": str(connection_id), "h": str(household_id), "status": status,
         "pin": sealing.seal_pin(household_id, connection_id, "geheim-123", 128),
         "user": str(user_id)},
    )
    return connection_id


async def _run(household_id: uuid.UUID, connection_id: uuid.UUID, kind: str,
               link_ids: list[uuid.UUID] | None = None) -> uuid.UUID:
    rows = await _sql("insert into bank_fetch_runs (household_id, connection_id, kind, "
                      "account_link_ids) values (:h, :c, :k, cast(:links as uuid[])) "
                      "returning id",
                      {"h": str(household_id), "c": str(connection_id), "k": kind,
                       "links": [str(link_id) for link_id in link_ids] if link_ids else None})
    return uuid.UUID(str(rows[0].id))


async def _run_row(run_id: uuid.UUID) -> Any:
    return (await _sql("select * from bank_fetch_runs where id = :id", {"id": str(run_id)}))[0]


async def _setup(fake: FakeFinanzblick) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID]:
    household_id, account_id, user_id = await _household()
    connection_id = await _connection(household_id, user_id)
    run_id = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(run_id, finanzblick_factory=fake.factory)
    assert (await _run_row(run_id)).status == "completed"
    return household_id, account_id, connection_id


async def test_setup_lists_the_accounts_without_any_tan_step() -> None:
    fake = FakeFinanzblick()
    household_id, _, connection_id = await _setup(fake)
    connection = (await _sql("select status, tan_options from bank_connections where id = :id",
                             {"id": str(connection_id)}))[0]
    assert connection.status == "active" and connection.tan_options == []
    links = await _sql("select label, iban_masked, source_updated_at, account_ciphertext "
                       "from bank_connection_accounts where connection_id = :c order by label",
                       {"c": str(connection_id)})
    # Archivierte Konten bleiben draussen.
    assert [(row.label, row.iban_masked) for row in links] == [
        ("Kontokorrent", "DE…2051"), ("Kreditkartenkonto", "DE…9999"),
    ]
    assert all(row.source_updated_at is not None for row in links)
    assert all("202051" not in row.account_ciphertext for row in links)


async def test_fetch_lays_out_the_export_for_review() -> None:
    today = date.today()
    day = today.strftime("%d.%m.%Y")
    fake = FakeFinanzblick(exports={"acc-giro": csv_rows(
        GIRO_IBAN,
        (day, "-4,20", "Baeckerei   Muster", "Kartenzahlung       Filiale 12      DE"),
        (day, "1.500,00", "Arbeitgeber GmbH", "Gehalt"),
    )})
    household_id, account_id, connection_id = await _setup(fake)
    await _sql("update bank_connection_accounts set account_id = :a where connection_id = :c "
               "and label = 'Kontokorrent'", {"a": str(account_id), "c": str(connection_id)})

    run_id = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(run_id, finanzblick_factory=fake.factory)

    run = await _run_row(run_id)
    assert run.status == "completed", run.status_message
    assert run.result["to_review"] == 2
    imports = await _sql("select id, source, status, detected_format, new_count from import_runs "
                         "where account_id = :a", {"a": str(account_id)})
    assert [(r.source, r.status, r.detected_format, r.new_count) for r in imports] == [
        ("bank_sync", "ready", "csv_generic", 2),
    ]
    rows = await _sql("select payee_raw, purpose, amount_minor from import_rows "
                      "where import_run_id = :id order by row_number",
                      {"id": str(imports[0].id)})
    assert [(r.payee_raw, r.purpose, r.amount_minor) for r in rows] == [
        ("Baeckerei Muster", "Kartenzahlung Filiale 12 DE", -420),
        ("Arbeitgeber GmbH", "Gehalt", 150000),
    ]
    # Nur das zugeordnete Konto wird abgerufen.
    assert [call[0] for call in fake.export_calls] == ["acc-giro"]
    assert await _sql("select 1 from transactions where account_id = :a",
                      {"a": str(account_id)}) == []
    assert fake.logins == 2 and fake.logouts == 2


async def test_fetch_can_be_limited_to_chosen_accounts() -> None:
    fake = FakeFinanzblick()
    household_id, account_id, connection_id = await _setup(fake)
    card_account = uuid.uuid4()
    await _sql("insert into accounts (id, household_id, name, account_type) "
               "values (:id, :h, 'Kreditkarte', 'checking')",
               {"id": str(card_account), "h": str(household_id)})
    links: dict[str, uuid.UUID] = {}
    for label, target in (("Kontokorrent", account_id), ("Kreditkartenkonto", card_account)):
        rows = await _sql(
            "update bank_connection_accounts set account_id = :a where connection_id = :c "
            "and label = :label returning id",
            {"a": str(target), "c": str(connection_id), "label": label},
        )
        links[label] = uuid.UUID(str(rows[0].id))

    run_id = await _run(household_id, connection_id, "fetch",
                        link_ids=[links["Kreditkartenkonto"]])
    await runner.run_bank_job(run_id, finanzblick_factory=fake.factory)

    run = await _run_row(run_id)
    assert run.status == "completed", run.status_message
    # Beide Konten sind zugeordnet, geholt wird nur das gewaehlte.
    assert [call[0] for call in fake.export_calls] == ["acc-card"]
    assert [entry["bank_account_id"] for entry in run.result["accounts"]] == [
        str(links["Kreditkartenkonto"])
    ]

    everything = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(everything, finanzblick_factory=fake.factory)
    assert sorted(call[0] for call in fake.export_calls[1:]) == ["acc-card", "acc-giro"]


async def test_fetch_says_when_finanzblick_itself_is_behind() -> None:
    fake = FakeFinanzblick()
    fake.accounts[0] = _account("acc-giro", GIRO_IBAN, "Kontokorrent", "Giro", failed=True)
    household_id, account_id, connection_id = await _setup(fake)
    await _sql("update bank_connection_accounts set account_id = :a where connection_id = :c "
               "and label = 'Kontokorrent'", {"a": str(account_id), "c": str(connection_id)})
    link = (await _sql("select source_warning from bank_connection_accounts "
                       "where account_id = :a", {"a": str(account_id)}))[0]
    assert "nicht aktualisieren" in link.source_warning

    run_id = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(run_id, finanzblick_factory=fake.factory)
    run = await _run_row(run_id)
    assert run.status == "completed"
    assert "Hinweis: finanzblick" in run.status_message
    assert run.result["accounts"][0]["warning"]


def test_an_old_finanzblick_state_is_mentioned() -> None:
    now = datetime.now(UTC)
    old = FinanzblickAccount("a", GIRO_IBAN, "12030000", "Kontokorrent", "Giro",
                             now - timedelta(days=10), False, False)
    fresh = FinanzblickAccount("a", GIRO_IBAN, "12030000", "Kontokorrent", "Giro",
                               now - timedelta(hours=5), False, False)
    assert "seit" in (runner._finanzblick_warning(old, now) or "")
    assert runner._finanzblick_warning(fresh, now) is None


async def test_wrong_password_stops_the_connection_for_good() -> None:
    fake = FakeFinanzblick(state="CredentialsWrong")
    household_id, _, user_id = await _household()
    connection_id = await _connection(household_id, user_id)

    first = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(first, finanzblick_factory=fake.factory)
    assert (await _run_row(first)).status == "failed"
    connection = (await _sql("select status, pin_ciphertext from bank_connections "
                             "where id = :id", {"id": str(connection_id)}))[0]
    assert connection.status == "pin_invalid" and connection.pin_ciphertext is None

    second = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(second, finanzblick_factory=fake.factory)
    assert (await _run_row(second)).status == "failed"
    assert fake.logins == 1


async def test_finanzblick_needs_no_fints_product_id() -> None:
    # FINTS_PRODUCT_ID ist in diesem Modul leer (Fixture) - und trotzdem geht es.
    fake = FakeFinanzblick()
    await _setup(fake)
    assert fake.logins == 1


async def test_a_saved_column_profile_applies_to_every_fetch() -> None:
    today = date.today().strftime("%d.%m.%Y")
    lines = [
        HEADER,
        f"{today};{today};Zahlungsdienst;Ref 123;Lastschrift Strom;-80,00;;;Energie;{GIRO_IBAN};"
        f";;;;Wohnen;Stadtwerke Muster;False;{today}",
    ]
    fake = FakeFinanzblick(exports={"acc-giro": ("\r\n".join(lines) + "\r\n").encode()})
    household_id, account_id, connection_id = await _setup(fake)
    profile_id = uuid.uuid4()
    await _sql(
        "insert into import_mapping_profiles (id, household_id, name, bank_format, "
        "column_mapping) values (:id, :h, 'finanzblick mit Abweichendem Empfaenger', "
        "'csv_generic', cast(:mapping as jsonb))",
        {"id": str(profile_id), "h": str(household_id), "mapping": json.dumps({
            "booked_date": "Buchungsdatum", "amount": "Betrag",
            "payee": "AbweichenderEmpfaenger", "purpose": "Buchungstext",
        })},
    )
    await _sql("update bank_connection_accounts set account_id = :a, mapping_profile_id = :p "
               "where connection_id = :c and label = 'Kontokorrent'",
               {"a": str(account_id), "p": str(profile_id), "c": str(connection_id)})

    run_id = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(run_id, finanzblick_factory=fake.factory)

    assert (await _run_row(run_id)).status == "completed"
    imported = (await _sql("select id, mapping_profile_id from import_runs where account_id = :a",
                           {"a": str(account_id)}))[0]
    assert str(imported.mapping_profile_id) == str(profile_id)
    row = (await _sql("select payee_raw, purpose, amount_minor from import_rows "
                      "where import_run_id = :id", {"id": str(imported.id)}))[0]
    assert (row.payee_raw, row.purpose, row.amount_minor) == (
        "Stadtwerke Muster", "Lastschrift Strom", -8000,
    )


# ---------- Bestaetigte Dubletten ------------------------------------------------


async def _card_purchases(household_id: uuid.UUID, account_id: uuid.UUID,
                          *purchases: tuple[date, int, str]) -> None:
    """Schon gebuchte Kartenumsaetze, wie sie aus dem Bank-CSV kommen: Haendler
    als Empfaenger, nichtssagender Zweck."""
    for day, amount, merchant in purchases:
        await _sql(
            "insert into transactions (household_id, account_id, booked_date, amount_minor, "
            "currency, payee_label, purpose_raw, source) values (:h, :a, :d, :amount, 'EUR', "
            ":payee, 'EINZUGSERMAECHTIGUNG', 'import')",
            {"h": str(household_id), "a": str(account_id), "d": day, "amount": amount,
             "payee": merchant},
        )


async def _fetch(household_id: uuid.UUID, connection_id: uuid.UUID,
                 fake: FakeFinanzblick) -> Any:
    run_id = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(run_id, finanzblick_factory=fake.factory)
    run = await _run_row(run_id)
    assert run.status == "completed", run.status_message
    return run


async def _open_import(account_id: uuid.UUID) -> uuid.UUID | None:
    rows = await _sql("select open_import_run_id from bank_connection_accounts "
                      "where account_id = :a", {"a": str(account_id)})
    value = rows[0].open_import_run_id
    return uuid.UUID(str(value)) if value else None


async def _confirm_duplicates(import_run_id: uuid.UUID, *purposes: str) -> None:
    """Wie "Ist eine Dublette" in der Pruefung (mark_import_row_skipped samt
    maybe_complete_run)."""
    for purpose in purposes:
        await _sql("update import_rows set status = 'skipped' where import_run_id = :r "
                   "and status = 'duplicate_possible' and purpose like :p",
                   {"r": str(import_run_id), "p": f"{purpose}%"})
    await _sql("update import_runs set status = 'completed', completed_at = now() "
               "where id = :r and not exists (select 1 from import_rows where import_run_id = :r "
               "and status in ('new', 'transfer_candidate', 'duplicate_possible'))",
               {"r": str(import_run_id)})


async def _card_setup(fake: FakeFinanzblick) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID]:
    household_id, account_id, connection_id = await _setup(fake)
    await _sql("update bank_connection_accounts set account_id = :a where connection_id = :c "
               "and label = 'Kreditkartenkonto'", {"a": str(account_id), "c": str(connection_id)})
    return household_id, account_id, connection_id


def _card_export(*purchases: tuple[date, str, str]) -> bytes:
    """finanzblick laesst den Empfaenger leer und schreibt den Haendler an den
    Anfang des Zwecks: gegen die gebuchte Zeile nur eine moegliche Dublette."""
    return csv_rows(CARD_IBAN, *(
        (day.strftime("%d.%m.%Y"), amount, "", f"{merchant} EUR {amount[1:]} Umsatz vom Montag")
        for day, amount, merchant in purchases
    ))


async def test_a_confirmed_duplicate_does_not_come_back_with_the_next_fetch() -> None:
    day = date.today() - timedelta(days=2)
    fake = FakeFinanzblick(exports={"acc-card": _card_export((day, "-7,99", "Muster Versand"))})
    household_id, account_id, connection_id = await _card_setup(fake)
    await _card_purchases(household_id, account_id, (day, -799, "Muster Versand  LUX"))

    first = await _fetch(household_id, connection_id, fake)
    assert first.status_message == "1 mögliche Dublette zum Prüfen unter Importe."
    staged = await _open_import(account_id)
    assert staged is not None
    await _confirm_duplicates(staged, "Muster Versand")

    second = await _fetch(household_id, connection_id, fake)
    assert second.status_message == "Keine neuen Buchungen."
    assert second.result["to_review"] == 0
    assert await _open_import(account_id) is None
    # Die Entscheidung bleibt stehen, auch fuer den uebernaechsten Abruf.
    third = await _fetch(household_id, connection_id, fake)
    assert third.result["to_review"] == 0
    assert await _sql("select 1 from import_rows where import_run_id = :r "
                      "and status = 'skipped'", {"r": str(staged)})


async def test_a_partly_reviewed_import_keeps_its_confirmed_duplicates() -> None:
    day = date.today() - timedelta(days=2)
    fake = FakeFinanzblick(exports={"acc-card": _card_export(
        (day, "-7,99", "Muster Versand"), (day, "-9,99", "Baeckerei Beispiel"),
    )})
    household_id, account_id, connection_id = await _card_setup(fake)
    await _card_purchases(household_id, account_id, (day, -799, "Muster Versand  LUX"),
                          (day, -999, "Baeckerei Beispiel  DEU"))

    first = await _fetch(household_id, connection_id, fake)
    assert first.status_message == "2 mögliche Dubletten zum Prüfen unter Importe."
    staged = await _open_import(account_id)
    assert staged is not None
    # Nur eine bestaetigt, die andere liegt noch offen - dann kommt der
    # naechste Abruf und ersetzt den offenen Import.
    await _confirm_duplicates(staged, "Muster Versand")

    second = await _fetch(household_id, connection_id, fake)
    assert second.status_message == "1 mögliche Dublette zum Prüfen unter Importe."
    replacement = await _open_import(account_id)
    assert replacement is not None and replacement != staged
    rows = await _sql("select status, purpose from import_rows where import_run_id = :r "
                      "order by row_number", {"r": str(replacement)})
    assert [(row.status, row.purpose.split()[0]) for row in rows] == [
        ("duplicate_exact", "Muster"), ("duplicate_possible", "Baeckerei"),
    ]
    old = await _sql("select r.status, count(x.id) as rows from import_runs r "
                     "left join import_rows x on x.import_run_id = r.id where r.id = :r "
                     "group by r.status", {"r": str(staged)})
    assert [(row.status, row.rows) for row in old] == [("completed", 1)]


async def test_a_confirmed_duplicate_counts_only_while_its_booking_exists() -> None:
    day = date.today() - timedelta(days=2)
    fake = FakeFinanzblick(exports={"acc-card": _card_export((day, "-7,99", "Muster Versand"))})
    household_id, account_id, connection_id = await _card_setup(fake)
    await _card_purchases(household_id, account_id, (day, -799, "Muster Versand  LUX"))
    await _fetch(household_id, connection_id, fake)
    staged = await _open_import(account_id)
    assert staged is not None
    await _confirm_duplicates(staged, "Muster Versand")

    # Die Buchung, deren Dublette die Zeile war, ist weg: dann ist sie neu.
    await _sql("update transactions set is_archived = true where account_id = :a",
               {"a": str(account_id)})
    again = await _fetch(household_id, connection_id, fake)
    assert again.status_message == "1 neue Buchung zum Prüfen unter Importe."


def test_the_message_tells_new_bookings_from_possible_duplicates() -> None:
    assert runner._review_phrase(0, 0) == ""
    assert runner._review_phrase(1, 0) == "1 neue Buchung"
    assert runner._review_phrase(3, 16) == "3 neue Buchungen und 16 mögliche Dubletten"
    assert runner._review_phrase(0, 1) == "1 mögliche Dublette"


def test_finanzblick_a_day_behind_is_mentioned() -> None:
    now = datetime.now(UTC)
    behind = FinanzblickAccount("a", GIRO_IBAN, "12030000", "Kontokorrent", "Giro",
                                now - timedelta(hours=30), False, False)
    assert "finanzblick-App aktualisieren" in (runner._finanzblick_warning(behind, now) or "")
