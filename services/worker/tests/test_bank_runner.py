"""Bankabruf (worker/bank/runner.py) gegen ein echtes lokales Postgres, mit
einer nachgebauten Bank statt python-fints.

Festgehalten wird vor allem, was schiefgehen darf und was nie:
- Eine abgelehnte PIN haelt die Verbindung an, loescht die PIN, und kein
  weiterer Lauf meldet sich bei der Bank (drei Fehlversuche sperren den
  Zugang).
- Ein Abruf bucht nichts, er legt einen Importlauf zur Pruefung an; ohne
  Neues entsteht keiner, und ein neuer Abruf ersetzt den noch offenen.
- Konto- und Zugangsdaten stehen nur verschluesselt in der Datenbank.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date, timedelta
from typing import Any

import pytest
from app.bank import sealing
from app.core import config as api_config
from sqlalchemy import text

from worker import config as worker_config
from worker.bank import runner
from worker.bank.gateway import (
    BankAccountRef,
    PinRejected,
    Product,
    Statement,
    TanOption,
    TanWaiter,
)
from worker.db import get_session_factory

PUSH_TAN = TanOption("923", "pushTAN 2.0", decoupled=True, needs_medium=False)
CHIP_TAN = TanOption("912", "chipTAN manuell", decoupled=False, needs_medium=False)
SECURE_GO = TanOption("946", "SecureGo plus", decoupled=True, needs_medium=False)

GIRO = BankAccountRef("DE02120300000000202051", "BYLADEM1001", "0000202051", None, "12030000",
                      "Girokonto")
CARD = BankAccountRef("DE02120300000000209999", "BYLADEM1001", "0000209999", None, "12030000",
                      "Kreditkarte")


@pytest.fixture(autouse=True)
def _secrets(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("SUPABASE_JWT_SECRET", "test-geheimnis-fuer-den-bankabruf-0123456789")
    monkeypatch.setenv("FINTS_PRODUCT_ID", "TESTPRODUKT")
    api_config.get_settings.cache_clear()
    worker_config.get_settings.cache_clear()
    yield
    api_config.get_settings.cache_clear()
    worker_config.get_settings.cache_clear()


# ---------- nachgebaute Bank -----------------------------------------------------


class FakeSession:
    def __init__(self, bank: FakeBank) -> None:
        self._bank = bank
        self.final_state: bytes | None = None

    def accounts(self) -> list[BankAccountRef]:
        return list(self._bank.accounts)

    def statements(self, account: BankAccountRef, start: date, end: date) -> Statement:
        self._bank.statement_calls.append((account.identity(), start, end))
        return self._bank.statements.get(account.identity(), Statement("camt", []))


class FakeBank:
    def __init__(
        self,
        *,
        options: list[TanOption] | None = None,
        media: list[str] | None = None,
        accounts: list[BankAccountRef] | None = None,
        statements: dict[str, Statement] | None = None,
        tan_polls: int = 0,
        discover_error: Exception | None = None,
        session_error: Exception | None = None,
    ) -> None:
        self.options = options if options is not None else [CHIP_TAN, PUSH_TAN]
        self.media = media or []
        self.accounts = accounts if accounts is not None else [GIRO]
        self.statements = statements or {}
        self.tan_polls = tan_polls
        self.discover_error = discover_error
        self.session_error = session_error
        self.discover_calls = 0
        self.session_calls: list[tuple[str, str | None]] = []
        self.statement_calls: list[tuple[str, date, date]] = []
        self.products: list[Product] = []

    def factory(self, product: Product) -> FakeBank:
        self.products.append(product)
        return self

    def discover(self, creds: Any, state: bytes | None) -> tuple[list[TanOption], bytes]:
        self.discover_calls += 1
        assert creds.pin.reveal() == "12345"
        if self.discover_error:
            raise self.discover_error
        return self.options, b"zustand-1"

    def tan_media(self, creds: Any, state: bytes | None, mechanism: str) -> tuple[list[str], bytes]:
        return self.media, b"zustand-2"

    @contextmanager
    def session(
        self, creds: Any, state: bytes | None, mechanism: str, medium: str | None,
        waiter: TanWaiter,
    ) -> Iterator[FakeSession]:
        self.session_calls.append((mechanism, medium))
        if self.session_error:
            raise self.session_error
        for attempt in range(self.tan_polls):
            waiter("Bitte den Auftrag in der App freigeben.", attempt)
        session = FakeSession(self)
        yield session
        session.final_state = b"zustand-ende"


def camt(*entries: tuple[str, str, str, str]) -> bytes:
    """camt.052 mit Eintraegen (Datum, Betrag mit Vorzeichen, Name, Zweck)."""
    blocks = []
    for index, (day, amount, name, purpose) in enumerate(entries):
        credit = not amount.startswith("-")
        side = "Dbtr" if credit else "Cdtr"
        blocks.append(
            f"""<Ntry><Amt Ccy="EUR">{amount.lstrip('-')}</Amt>
<CdtDbtInd>{'CRDT' if credit else 'DBIT'}</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts>
<BookgDt><Dt>{day}</Dt></BookgDt><ValDt><Dt>{day}</Dt></ValDt>
<AcctSvcrRef>REF-{day}-{index}-{amount}</AcctSvcrRef>
<NtryDtls><TxDtls><Refs><EndToEndId>NOTPROVIDED</EndToEndId></Refs>
<RltdPties><{side}><Nm>{name}</Nm></{side}></RltdPties>
<RmtInf><Ustrd>{purpose}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>"""
        )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.052.001.08">'
        "<BkToCstmrAcctRpt><GrpHdr><MsgId>1</MsgId></GrpHdr><Rpt><Id>1</Id>"
        + "".join(blocks)
        + "</Rpt></BkToCstmrAcctRpt></Document>"
    ).encode("utf-8")


def no_sleep(_seconds: float) -> None:
    return None


# ---------- Testdaten --------------------------------------------------------------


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
               {"id": str(user_id), "email": f"bank-{user_id}@example.test"})
    await _sql("insert into households (id, name) values (:id, 'Bank-Test-Haushalt')",
               {"id": str(household_id)})
    await _sql("insert into household_members (household_id, user_id, role, status) "
               "values (:h, :u, 'owner', 'active')", {"h": str(household_id), "u": str(user_id)})
    await _sql("insert into accounts (id, household_id, name, account_type) "
               "values (:id, :h, 'Girokonto', 'checking')",
               {"id": str(account_id), "h": str(household_id)})
    return household_id, account_id, user_id


async def _connection(
    household_id: uuid.UUID,
    user_id: uuid.UUID,
    *,
    status: str = "needs_setup",
    tan_options: list[TanOption] | None = None,
    tan_mechanism: str | None = None,
    schedule_enabled: bool = False,
    schedule_time: str = "06:00",
) -> uuid.UUID:
    connection_id = uuid.uuid4()
    await _sql(
        "insert into bank_connections (id, household_id, label, bank_code, server_url, "
        "login_name, pin_ciphertext, status, tan_options, tan_mechanism, schedule_enabled, "
        "schedule_time, created_by) values (:id, :h, 'Testbank', '12030000', "
        "'https://fints.example.test/fints', 'max', :pin, :status, cast(:options as jsonb), "
        ":mechanism, :schedule_enabled, cast(:schedule_time as time), :user)",
        {
            "id": str(connection_id),
            "h": str(household_id),
            "pin": sealing.seal_pin(household_id, connection_id, "12345"),
            "status": status,
            "options": json.dumps([o.as_json() for o in (tan_options or [])]),
            "mechanism": tan_mechanism,
            "schedule_enabled": schedule_enabled,
            "schedule_time": schedule_time,
            "user": str(user_id),
        },
    )
    return connection_id


async def _link(
    household_id: uuid.UUID, connection_id: uuid.UUID, account_id: uuid.UUID | None,
    ref: BankAccountRef = GIRO,
) -> uuid.UUID:
    key = sealing.account_key(household_id, connection_id, ref.identity())
    link_id = uuid.uuid4()
    await _sql(
        "insert into bank_connection_accounts (id, household_id, connection_id, account_key, "
        "account_ciphertext, iban_masked, label, account_id) values (:id, :h, :c, :key, "
        ":cipher, :masked, :label, :account)",
        {
            "id": str(link_id),
            "h": str(household_id),
            "c": str(connection_id),
            "key": key,
            "cipher": sealing.seal(household_id, connection_id, f"account:{key}",
                                   json.dumps(ref.as_json()).encode()),
            "masked": sealing.mask_iban(ref.iban),
            "label": ref.label,
            "account": str(account_id) if account_id else None,
        },
    )
    return link_id


async def _active(household_id: uuid.UUID, user_id: uuid.UUID, account_id: uuid.UUID,
                  **kwargs: Any) -> tuple[uuid.UUID, uuid.UUID]:
    connection_id = await _connection(household_id, user_id, status="active",
                                      tan_options=[PUSH_TAN], tan_mechanism="923", **kwargs)
    link_id = await _link(household_id, connection_id, account_id)
    return connection_id, link_id


async def _run(household_id: uuid.UUID, connection_id: uuid.UUID, kind: str,
               trigger: str = "manual", link_ids: list[uuid.UUID] | None = None) -> uuid.UUID:
    rows = await _sql(
        "insert into bank_fetch_runs (household_id, connection_id, kind, trigger, "
        "account_link_ids) values (:h, :c, :kind, :trigger, cast(:links as uuid[])) "
        "returning id",
        {"h": str(household_id), "c": str(connection_id), "kind": kind, "trigger": trigger,
         "links": [str(link_id) for link_id in link_ids] if link_ids else None},
    )
    return uuid.UUID(str(rows[0].id))


async def _run_row(run_id: uuid.UUID) -> Any:
    return (await _sql("select * from bank_fetch_runs where id = :id", {"id": str(run_id)}))[0]


async def _connection_row(connection_id: uuid.UUID) -> Any:
    return (await _sql("select * from bank_connections where id = :id",
                       {"id": str(connection_id)}))[0]


async def _bank_imports(account_id: uuid.UUID) -> list[Any]:
    return await _sql(
        "select id, status, source, new_count, period_start, period_end, filename "
        "from import_runs where account_id = :a order by created_at",
        {"a": str(account_id)},
    )


async def _today(household_id: uuid.UUID) -> date:
    rows = await _sql("select (now() at time zone timezone)::date as d from households "
                      "where id = :id", {"id": str(household_id)})
    return rows[0].d


# ---------- Einrichtung --------------------------------------------------------------


async def test_setup_picks_the_only_app_method_and_stores_accounts_encrypted() -> None:
    household_id, _, user_id = await _household()
    connection_id = await _connection(household_id, user_id)
    bank = FakeBank(options=[CHIP_TAN, PUSH_TAN], accounts=[GIRO, CARD])
    run_id = await _run(household_id, connection_id, "setup")

    await runner.run_bank_job(run_id, gateway_factory=bank.factory, sleeper=no_sleep)

    run = await _run_row(run_id)
    assert run.status == "completed", run.status_message
    assert run.status_message == "2 Konten gefunden."
    connection = await _connection_row(connection_id)
    assert connection.status == "active"
    assert connection.tan_mechanism == "923"
    assert [o["code"] for o in connection.tan_options] == ["912", "923"]
    assert connection.state_ciphertext
    assert bank.session_calls == [("923", None)]
    assert bank.products[0].product_id == "TESTPRODUKT"

    links = await _sql("select * from bank_connection_accounts where connection_id = :c "
                       "order by label", {"c": str(connection_id)})
    assert [(row.label, row.iban_masked) for row in links] == [
        ("Girokonto", "DE…2051"), ("Kreditkarte", "DE…9999"),
    ]
    for row in links:
        # Weder IBAN noch Kontonummer im Klartext - nur verschluesselt.
        assert "202051" not in row.account_ciphertext + row.account_key
        assert "209999" not in row.account_ciphertext + row.account_key


async def test_setup_asks_when_several_app_methods_exist_and_continues_after_the_choice() -> None:
    household_id, _, user_id = await _household()
    connection_id = await _connection(household_id, user_id)
    bank = FakeBank(options=[PUSH_TAN, SECURE_GO])

    first = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(first, gateway_factory=bank.factory, sleeper=no_sleep)
    run = await _run_row(first)
    assert run.status == "completed"
    assert run.result == {"step": "choose_tan"}
    connection = await _connection_row(connection_id)
    assert connection.status == "needs_setup"
    assert connection.tan_mechanism is None
    assert bank.session_calls == []

    await _sql("update bank_connections set tan_mechanism = '946' where id = :id",
               {"id": str(connection_id)})
    second = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(second, gateway_factory=bank.factory, sleeper=no_sleep)
    assert (await _run_row(second)).status == "completed"
    assert bank.discover_calls == 1  # die Verfahren sind bekannt, nicht noch einmal fragen
    assert bank.session_calls == [("946", None)]
    assert (await _connection_row(connection_id)).status == "active"


async def test_setup_asks_for_the_medium_when_the_bank_names_several() -> None:
    household_id, _, user_id = await _household()
    needs_medium = TanOption("923", "pushTAN 2.0", decoupled=True, needs_medium=True)
    connection_id = await _connection(household_id, user_id)
    bank = FakeBank(options=[needs_medium], media=["Handy", "Tablet"])

    first = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(first, gateway_factory=bank.factory, sleeper=no_sleep)
    assert (await _run_row(first)).result == {"step": "choose_medium"}
    connection = await _connection_row(connection_id)
    assert connection.tan_media == ["Handy", "Tablet"]
    assert connection.tan_mechanism == "923"

    await _sql("update bank_connections set tan_medium = 'Tablet' where id = :id",
               {"id": str(connection_id)})
    second = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(second, gateway_factory=bank.factory, sleeper=no_sleep)
    assert bank.session_calls == [("923", "Tablet")]


async def test_typed_tan_method_is_refused_without_contacting_the_bank_session() -> None:
    household_id, _, user_id = await _household()
    connection_id = await _connection(household_id, user_id, tan_options=[CHIP_TAN, PUSH_TAN],
                                      tan_mechanism="912")
    bank = FakeBank()
    run_id = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(run_id, gateway_factory=bank.factory, sleeper=no_sleep)
    run = await _run_row(run_id)
    assert run.status == "failed"
    assert "eingetippte TAN" in run.status_message
    assert bank.session_calls == []


async def test_rejected_pin_stops_the_connection_and_no_run_contacts_the_bank_again() -> None:
    household_id, _, user_id = await _household()
    connection_id = await _connection(household_id, user_id)
    bank = FakeBank(discover_error=PinRejected("PIN abgelehnt."))

    first = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(first, gateway_factory=bank.factory, sleeper=no_sleep)
    assert (await _run_row(first)).status == "failed"
    connection = await _connection_row(connection_id)
    assert connection.status == "pin_invalid"
    assert connection.pin_ciphertext is None

    second = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(second, gateway_factory=bank.factory, sleeper=no_sleep)
    refused = await _run_row(second)
    assert refused.status == "failed"
    # Die Meldung der Bank, nicht "unerwarteter Fehler".
    assert refused.status_message == "PIN abgelehnt."
    assert bank.discover_calls == 1


async def test_missing_product_id_fails_before_any_bank_contact(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FINTS_PRODUCT_ID", "")
    worker_config.get_settings.cache_clear()
    household_id, _, user_id = await _household()
    connection_id = await _connection(household_id, user_id)
    bank = FakeBank()
    run_id = await _run(household_id, connection_id, "setup")
    await runner.run_bank_job(run_id, gateway_factory=bank.factory, sleeper=no_sleep)
    run = await _run_row(run_id)
    assert run.status == "failed"
    assert "FINTS_PRODUCT_ID" in run.status_message
    assert bank.discover_calls == 0


# ---------- Umsatzabruf --------------------------------------------------------------


async def test_fetch_lays_out_an_import_for_review_and_books_nothing() -> None:
    household_id, account_id, user_id = await _household()
    connection_id, link_id = await _active(household_id, user_id, account_id)
    today = await _today(household_id)
    day = today.isoformat()
    bank = FakeBank(statements={GIRO.identity(): Statement("camt", [camt(
        (day, "-4.20", "Baeckerei", "Kartenzahlung"),
        (day, "-4.20", "Baeckerei", "Kartenzahlung"),
        (day, "1500.00", "Arbeitgeber GmbH", "Gehalt"),
    )])})
    run_id = await _run(household_id, connection_id, "fetch")

    await runner.run_bank_job(run_id, gateway_factory=bank.factory, sleeper=no_sleep)

    run = await _run_row(run_id)
    assert run.status == "completed", run.status_message
    assert run.result["to_review"] == 3
    imports = await _bank_imports(account_id)
    assert len(imports) == 1
    assert imports[0].source == "bank_sync"
    assert imports[0].status == "ready"
    # Zwei gleiche Kartenzahlungen am selben Tag sind zwei Buchungen, keine
    # Dublette - NOTPROVIDED ist keine Referenz.
    assert imports[0].new_count == 3
    assert imports[0].filename.startswith("Bankabruf Testbank")
    rows = await _sql("select payee_raw from import_rows where import_run_id = :id "
                      "order by row_number", {"id": str(imports[0].id)})
    assert [row.payee_raw for row in rows] == ["Baeckerei", "Baeckerei", "Arbeitgeber GmbH"]
    assert await _sql("select 1 from transactions where account_id = :a",
                      {"a": str(account_id)}) == []
    link = (await _sql("select * from bank_connection_accounts where id = :id",
                       {"id": str(link_id)}))[0]
    assert link.fetched_until == today
    assert str(link.open_import_run_id) == str(imports[0].id)
    assert (await _connection_row(connection_id)).state_ciphertext


async def test_fetch_windows_start_before_known_bookings_and_cover_the_open_review() -> None:
    household_id, account_id, user_id = await _household()
    connection_id, link_id = await _active(household_id, user_id, account_id)
    today = await _today(household_id)
    newest = today - timedelta(days=20)
    await _sql(
        "insert into transactions (household_id, account_id, booked_date, amount_minor, "
        "currency) values (:h, :a, :d, -100, 'EUR')",
        {"h": str(household_id), "a": str(account_id), "d": newest},
    )
    statement = Statement("camt", [camt((today.isoformat(), "-9.99", "Laden", "Einkauf"))])
    bank = FakeBank(statements={GIRO.identity(): statement})

    first = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(first, gateway_factory=bank.factory, sleeper=no_sleep)
    assert bank.statement_calls[-1][1] == newest - timedelta(days=runner.FIRST_FETCH_OVERLAP_DAYS)

    # Der erste Abruf ist noch ungeprueft offen: der zweite muss ihn ganz
    # abdecken und ersetzt ihn, statt dieselben Buchungen doppelt vorzulegen.
    second = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(second, gateway_factory=bank.factory, sleeper=no_sleep)
    assert bank.statement_calls[-1][1] == newest - timedelta(days=runner.FIRST_FETCH_OVERLAP_DAYS)
    imports = await _bank_imports(account_id)
    assert len(imports) == 1
    assert imports[0].status == "ready"

    # Ist nichts mehr offen, beginnt der naechste Abruf kurz vor dem Ende des letzten.
    await _sql("update bank_connection_accounts set open_import_run_id = null where id = :id",
               {"id": str(link_id)})
    await _sql("delete from import_runs where account_id = :a", {"a": str(account_id)})
    third = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(third, gateway_factory=bank.factory, sleeper=no_sleep)
    assert bank.statement_calls[-1][1] == today - timedelta(days=runner.REFETCH_OVERLAP_DAYS)
    assert bank.statement_calls[-1][2] == today


async def test_fetch_without_news_leaves_no_import_behind() -> None:
    household_id, account_id, user_id = await _household()
    connection_id, link_id = await _active(household_id, user_id, account_id)
    today = await _today(household_id)
    bank = FakeBank(statements={GIRO.identity(): Statement("camt", [camt(
        (today.isoformat(), "-12.00", "Kino", "Tickets"),
    )])})
    first = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(first, gateway_factory=bank.factory, sleeper=no_sleep)
    staged = (await _bank_imports(account_id))[0]

    # Die Buchung wird uebernommen, wie es der Nutzer im Importdialog taete.
    row = (await _sql("select * from import_rows where import_run_id = :id",
                      {"id": str(staged.id)}))[0]
    await _sql(
        "insert into transactions (household_id, account_id, booked_date, amount_minor, "
        "currency, external_reference, fingerprint, import_run_id, source) values "
        "(:h, :a, :d, :amount, 'EUR', :ref, :fp, :run, 'bank_sync')",
        {"h": str(household_id), "a": str(account_id), "d": row.booked_date,
         "amount": row.amount_minor, "ref": row.external_reference, "fp": row.fingerprint,
         "run": str(staged.id)},
    )
    await _sql("update import_rows set status = 'committed' where id = :id", {"id": str(row.id)})
    await _sql("update import_runs set status = 'completed' where id = :id",
               {"id": str(staged.id)})

    second = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(second, gateway_factory=bank.factory, sleeper=no_sleep)
    run = await _run_row(second)
    assert run.status == "completed"
    assert run.status_message == "Keine neuen Buchungen."
    assert [r.id for r in await _bank_imports(account_id)] == [staged.id]
    link = (await _sql("select open_import_run_id from bank_connection_accounts where id = :id",
                       {"id": str(link_id)}))[0]
    assert link.open_import_run_id is None


async def test_fetch_waits_for_app_approval_and_gives_up_after_the_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    household_id, account_id, user_id = await _household()
    connection_id, _ = await _active(household_id, user_id, account_id)
    clock = {"now": 1000.0}
    monkeypatch.setattr(runner.time, "monotonic", lambda: clock["now"])

    def fake_sleep(seconds: float) -> None:
        clock["now"] += seconds

    challenges: list[str] = []
    original = runner._awaiting_tan

    async def remember(job: Any, challenge: str) -> None:
        challenges.append(challenge)
        await original(job, challenge)

    monkeypatch.setattr(runner, "_awaiting_tan", remember)
    bank = FakeBank(tan_polls=10_000)
    run_id = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(run_id, gateway_factory=bank.factory, sleeper=fake_sleep)

    run = await _run_row(run_id)
    assert run.status == "tan_timeout"
    assert "Freigabe" in run.status_message
    assert run.tan_challenge is None
    assert challenges == ["Bitte den Auftrag in der App freigeben."]
    # Eine ausgebliebene Freigabe ist kein Grund, die Verbindung anzuhalten.
    assert (await _connection_row(connection_id)).status == "active"


async def test_scheduled_run_pushes_the_owner_when_the_bank_wants_approval(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    household_id, account_id, user_id = await _household()
    await _sql("insert into device_push_tokens (user_id, expo_token, platform) "
               "values (:u, :t, 'android')",
               {"u": str(user_id), "t": f"ExponentPushToken[{user_id}]"})
    connection_id, _ = await _active(household_id, user_id, account_id)
    sent: list[Any] = []

    async def fake_send(messages: list[Any]) -> list[Any]:
        sent.extend(messages)
        return []

    monkeypatch.setattr(runner, "send_expo_push_batch", fake_send)
    bank = FakeBank(tan_polls=1)
    run_id = await _run(household_id, connection_id, "fetch", trigger="schedule")
    await runner.run_bank_job(run_id, gateway_factory=bank.factory, sleeper=no_sleep)

    assert (await _run_row(run_id)).status == "completed"
    assert len(sent) == 1
    assert sent[0]["title"] == "Bankabruf wartet auf Freigabe"
    assert sent[0]["data"] == {"type": "bank_fetch", "connection_id": str(connection_id)}


async def test_fetch_needs_a_mapped_account() -> None:
    household_id, _, user_id = await _household()
    connection_id = await _connection(household_id, user_id, status="active",
                                      tan_options=[PUSH_TAN], tan_mechanism="923")
    await _link(household_id, connection_id, None)
    bank = FakeBank()
    run_id = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(run_id, gateway_factory=bank.factory, sleeper=no_sleep)
    run = await _run_row(run_id)
    assert run.status == "failed"
    assert "zugeordnet" in run.status_message
    assert bank.session_calls == []


async def test_fetch_takes_only_the_chosen_accounts() -> None:
    household_id, account_id, user_id = await _household()
    connection_id, giro_link = await _active(household_id, user_id, account_id)
    card_account = uuid.uuid4()
    await _sql("insert into accounts (id, household_id, name, account_type) "
               "values (:id, :h, 'Kreditkarte', 'checking')",
               {"id": str(card_account), "h": str(household_id)})
    card_link = await _link(household_id, connection_id, card_account, CARD)
    day = (await _today(household_id)).isoformat()
    bank = FakeBank(statements={
        GIRO.identity(): Statement("camt", [camt((day, "-4.20", "Baeckerei", "Kartenzahlung"))]),
        CARD.identity(): Statement("camt", [camt((day, "-17.99", "Versandhaus", "Bestellung"))]),
    })
    run_id = await _run(household_id, connection_id, "fetch", link_ids=[card_link])

    await runner.run_bank_job(run_id, gateway_factory=bank.factory, sleeper=no_sleep)

    run = await _run_row(run_id)
    assert run.status == "completed", run.status_message
    # Nur die Karte: nach dem Girokonto wird die Bank gar nicht erst gefragt,
    # und dessen Abrufstand bleibt, wie er war.
    assert [call[0] for call in bank.statement_calls] == [CARD.identity()]
    assert [entry["bank_account_id"] for entry in run.result["accounts"]] == [str(card_link)]
    assert run.result["to_review"] == 1
    assert len(await _bank_imports(card_account)) == 1
    assert await _bank_imports(account_id) == []
    giro = (await _sql("select fetched_until from bank_connection_accounts where id = :id",
                       {"id": str(giro_link)}))[0]
    assert giro.fetched_until is None

    # Ohne Auswahl sind es wieder alle.
    everything = await _run(household_id, connection_id, "fetch")
    await runner.run_bank_job(everything, gateway_factory=bank.factory, sleeper=no_sleep)
    assert sorted(call[0] for call in bank.statement_calls[1:]) == sorted(
        [GIRO.identity(), CARD.identity()]
    )


async def test_a_chosen_account_that_was_switched_off_is_not_fetched() -> None:
    household_id, account_id, user_id = await _household()
    connection_id, link_id = await _active(household_id, user_id, account_id)
    run_id = await _run(household_id, connection_id, "fetch", link_ids=[link_id])
    # Zwischen Anstossen und Start ausgeschaltet: die Auswahl hebelt den Haken
    # nicht aus.
    await _sql("update bank_connection_accounts set fetch_enabled = false where id = :id",
               {"id": str(link_id)})
    bank = FakeBank()

    await runner.run_bank_job(run_id, gateway_factory=bank.factory, sleeper=no_sleep)

    run = await _run_row(run_id)
    assert run.status == "failed"
    assert "gewählten Konten" in run.status_message
    assert bank.session_calls == []


# ---------- Zeitplan und Haengerkennung ----------------------------------------------


async def test_schedule_queues_each_due_connection_once_a_day() -> None:
    household_id, account_id, user_id = await _household()
    due, _ = await _active(household_id, user_id, account_id, schedule_enabled=True,
                           schedule_time="00:00")
    other_account = uuid.uuid4()
    await _sql("insert into accounts (id, household_id, name, account_type) "
               "values (:id, :h, 'Zweitkonto', 'checking')",
               {"id": str(other_account), "h": str(household_id)})
    blocked = await _connection(household_id, user_id, status="pin_invalid",
                                tan_options=[PUSH_TAN], tan_mechanism="923",
                                schedule_enabled=True, schedule_time="00:00")
    await _link(household_id, blocked, other_account, CARD)

    sent: list[str] = []
    first = await runner.enqueue_due_fetches(sent.append)
    mine = await _sql("select id, kind, trigger, status from bank_fetch_runs "
                      "where household_id = :h", {"h": str(household_id)})
    assert [(r.kind, r.trigger, r.status) for r in mine] == [("fetch", "schedule", "queued")]
    assert str(mine[0].id) in first
    assert (await _connection_row(due)).last_scheduled_on == await _today(household_id)

    sent.clear()
    second = await runner.enqueue_due_fetches(sent.append)
    assert str(mine[0].id) not in second
    assert len(await _sql("select 1 from bank_fetch_runs where household_id = :h",
                          {"h": str(household_id)})) == 1


async def test_schedule_waits_for_a_fetch_of_chosen_accounts() -> None:
    household_id, account_id, user_id = await _household()
    connection_id, link_id = await _active(household_id, user_id, account_id,
                                           schedule_enabled=True, schedule_time="00:00")
    partial = await _run(household_id, connection_id, "fetch", link_ids=[link_id])

    # Der Abruf von Hand gilt nur einzelnen Konten: der geplante faellt dafuer
    # nicht aus, er wartet - der Tag bleibt offen.
    assert await runner.enqueue_due_fetches([].append) == []
    assert (await _connection_row(connection_id)).last_scheduled_on is None

    await _sql("update bank_fetch_runs set status = 'completed', finished_at = now() "
               "where id = :id", {"id": str(partial)})
    queued = await runner.enqueue_due_fetches([].append)
    scheduled = await _sql("select id, account_link_ids from bank_fetch_runs "
                           "where connection_id = :c and trigger = 'schedule'",
                           {"c": str(connection_id)})
    assert [str(row.id) for row in scheduled] == queued
    # Der geplante Abruf gilt immer allen Konten.
    assert scheduled[0].account_link_ids is None
    assert (await _connection_row(connection_id)).last_scheduled_on == await _today(household_id)


async def test_a_running_fetch_of_all_accounts_covers_the_scheduled_one() -> None:
    household_id, account_id, user_id = await _household()
    connection_id, _ = await _active(household_id, user_id, account_id,
                                     schedule_enabled=True, schedule_time="00:00")
    await _run(household_id, connection_id, "fetch")

    assert await runner.enqueue_due_fetches([].append) == []
    assert (await _connection_row(connection_id)).last_scheduled_on == await _today(household_id)
    assert len(await _sql("select 1 from bank_fetch_runs where connection_id = :c",
                          {"c": str(connection_id)})) == 1


async def test_stale_runs_are_finished() -> None:
    household_id, account_id, user_id = await _household()
    connection_id, _ = await _active(household_id, user_id, account_id)
    run_id = await _run(household_id, connection_id, "fetch")
    await _sql("update bank_fetch_runs set status = 'awaiting_tan', "
               "heartbeat_at = now() - interval '1 hour' where id = :id", {"id": str(run_id)})
    assert str(run_id) in await runner.fail_stale_bank_runs()
    assert (await _run_row(run_id)).status == "failed"
