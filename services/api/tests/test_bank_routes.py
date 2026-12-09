"""Bankverbindungen ueber die API - gegen die echte Datenbank.

Festgehalten wird:
* Die PIN geht nur hinein: keine Antwort und kein Datenbankfeld enthaelt sie
  im Klartext; die Oberflaeche erfaehrt nur "hinterlegt".
* Einrichten darf nur der Owner (sein Bankzugang); Umsaetze abrufen darf jedes
  Mitglied mit Schreibrecht, Betrachter sehen nur den Stand.
* Ohne FinTS-Produkt-ID auf dem Server gibt es keinen direkten FinTS-Abruf,
  nur eine Erklaerung - der Weg ueber finanzblick geht trotzdem.
* Je Verbindung laeuft hoechstens ein Durchlauf; ein Konto der App bekommt
  seine Buchungen von hoechstens einem Bankkonto.
* Uebernommene Buchungen aus einem Bankabruf tragen die Herkunft 'bank_sync'.
"""

import json
import uuid
from collections.abc import Iterator
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from app.core.config import get_settings
from app.main import app
from tests.test_household_isolation import _auth_headers, _invite_member, _signup

client = TestClient(app)

_DSN = get_settings().database_url.replace("postgresql+psycopg://", "postgresql://")
PIN = "pin-98765"
CONNECTION = {
    "provider": "fints",
    "label": "Sparkasse",
    "bank_code": "12030000",
    "server_url": "https://fints.example.test/fints30",
    "login_name": "max-mustermann",
    "pin": PIN,
}


@pytest.fixture()
def fints_enabled(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("FINTS_PRODUCT_ID", "TESTPRODUKT")
    get_settings.cache_clear()
    yield
    monkeypatch.delenv("FINTS_PRODUCT_ID", raising=False)
    get_settings.cache_clear()


def _household(prefix: str) -> dict[str, str]:
    token = _signup(f"{prefix}-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-6")
    household = client.post(
        "/v1/households", json={"name": "Bank-Testhaushalt"}, headers=_auth_headers(token)
    ).json()
    return {**_auth_headers(token), "X-Household-Id": household["id"]}


@pytest.fixture()
def owner() -> dict[str, str]:
    return _household("bank")


def _sql(sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
    with psycopg.connect(_DSN) as conn:
        cursor = conn.execute(sql, params)
        rows = cursor.fetchall() if cursor.description else []
        conn.commit()
    return rows


def _account(headers: dict[str, str], name: str = "Girokonto") -> str:
    response = client.post(
        "/v1/accounts", json={"name": name, "account_type": "checking"}, headers=headers
    )
    assert response.status_code in (200, 201), response.text
    return str(response.json()["id"])


def _create(headers: dict[str, str], **overrides: Any) -> dict[str, Any]:
    response = client.post("/v1/bank-connections", json={**CONNECTION, **overrides},
                           headers=headers)
    assert response.status_code == 201, response.text
    return dict(response.json())


def _finish_runs(connection_id: str) -> None:
    _sql("update bank_fetch_runs set status = 'completed', finished_at = now() "
         "where connection_id = %s and status in ('queued', 'running', 'awaiting_tan')",
         (connection_id,))


def _complete_setup(connection_id: str, household_id: str) -> str:
    """Den Stand nach einer erfolgreichen Einrichtung herstellen, wie ihn der
    Worker hinterliesse. Gibt die ID des gemeldeten Bankkontos zurueck."""
    _finish_runs(connection_id)
    options = [{"code": "923", "name": "pushTAN 2.0", "decoupled": True, "needs_medium": False}]
    _sql("update bank_connections set status = 'active', tan_options = %s::jsonb, "
         "tan_mechanism = '923' where id = %s", (json.dumps(options), connection_id))
    rows = _sql(
        "insert into bank_connection_accounts (household_id, connection_id, account_key, "
        "account_ciphertext, iban_masked, label) values (%s, %s, %s, 'geheim', 'DE…2051', "
        "'Girokonto') returning id",
        (household_id, connection_id, uuid.uuid4().hex),
    )
    return str(rows[0][0])


FINANZBLICK = {
    "provider": "finanzblick",
    "label": "finanzblick",
    "login_name": "max@example.test",
    "pin": "ein-langes-buhl-passwort-mit-mehr-als-64-zeichen-" + "x" * 30,
}


def test_without_product_id_only_fints_is_off(owner: dict[str, str]) -> None:
    overview = client.get("/v1/bank-connections", headers=owner)
    assert overview.status_code == 200
    body = overview.json()
    assert body["available"] is True
    assert body["fints_available"] is False
    assert "FINTS_PRODUCT_ID" in body["fints_unavailable_reason"]
    assert body["connections"] == []
    refused = client.post("/v1/bank-connections", json=CONNECTION, headers=owner)
    assert refused.status_code == 409
    via_finanzblick = client.post("/v1/bank-connections", json=FINANZBLICK, headers=owner)
    assert via_finanzblick.status_code == 201, via_finanzblick.text


def test_finanzblick_needs_only_email_and_password(owner: dict[str, str]) -> None:
    created = client.post("/v1/bank-connections", json=FINANZBLICK, headers=owner)
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["provider"] == "finanzblick"
    assert body["bank_code"] is None and body["server_url"] is None
    assert body["setup_step"] == "loading_accounts"
    assert body["latest_run"]["kind"] == "setup"
    assert FINANZBLICK["pin"] not in created.text
    stored = _sql("select pin_ciphertext from bank_connections where id = %s", (body["id"],))
    assert FINANZBLICK["pin"] not in stored[0][0]

    connection_id = body["id"]
    _finish_runs(connection_id)
    no_tan = client.patch(f"/v1/bank-connections/{connection_id}",
                          json={"tan_mechanism": "923"}, headers=owner)
    assert no_tan.status_code == 400
    no_mail = client.patch(f"/v1/bank-connections/{connection_id}",
                           json={"login_name": "kein-mail"}, headers=owner)
    assert no_mail.status_code == 400

    # Nach der Einrichtung (wie der Worker sie hinterlaesst) ist sofort
    # "Konten zuordnen" dran - ein TAN-Verfahren gibt es nicht.
    _sql("update bank_connections set status = 'active' where id = %s", (connection_id,))
    link = str(_sql(
        "insert into bank_connection_accounts (household_id, connection_id, account_key, "
        "account_ciphertext, iban_masked, label, source_updated_at, source_warning) values "
        "(%s, %s, %s, 'geheim', 'DE…9876', 'Kreditkarte', now(), 'veraltet') returning id",
        (owner["X-Household-Id"], connection_id, uuid.uuid4().hex),
    )[0][0])
    seen = client.get("/v1/bank-connections", headers=owner).json()["connections"][0]
    assert seen["setup_step"] == "map_accounts"
    assert seen["accounts"][0]["source_warning"] == "veraltet"
    assert seen["accounts"][0]["source_updated_at"] is not None
    account_id = _account(owner)
    mapped = client.patch(f"/v1/bank-connections/{connection_id}/accounts/{link}",
                          json={"account_id": account_id}, headers=owner)
    assert mapped.json()["setup_step"] == "ready"
    fetch = client.post(f"/v1/bank-connections/{connection_id}/runs", json={"kind": "fetch"},
                        headers=owner)
    assert fetch.status_code == 202, fetch.text


def test_finanzblick_wants_an_email(owner: dict[str, str]) -> None:
    refused = client.post("/v1/bank-connections",
                          json={**FINANZBLICK, "login_name": "max"}, headers=owner)
    assert refused.status_code == 400
    assert "E-Mail" in refused.json()["detail"]


def test_owner_creates_a_connection_whose_pin_never_comes_back(
    owner: dict[str, str], fints_enabled: None
) -> None:
    created = _create(owner)
    assert created["pin_stored"] is True
    assert created["setup_step"] == "discovering"
    assert created["status"] == "needs_setup"
    assert created["schedule_enabled"] is True and created["schedule_time"] == "06:00"
    assert created["latest_run"]["kind"] == "setup"
    assert created["latest_run"]["status"] == "queued"
    assert PIN not in json.dumps(created)

    overview = client.get("/v1/bank-connections", headers=owner)
    assert overview.json()["available"] is True
    assert PIN not in overview.text

    stored = _sql("select pin_ciphertext from bank_connections where id = %s", (created["id"],))
    assert stored[0][0] and PIN not in stored[0][0]


def test_input_is_checked(owner: dict[str, str], fints_enabled: None) -> None:
    insecure = client.post("/v1/bank-connections",
                           json={**CONNECTION, "server_url": "http://fints.example.test/x"},
                           headers=owner)
    assert insecure.status_code == 400
    assert "https://" in insecure.json()["detail"]
    short_code = client.post("/v1/bank-connections", json={**CONNECTION, "bank_code": "1203000"},
                             headers=owner)
    assert short_code.status_code == 422
    bad_time = client.post("/v1/bank-connections",
                           json={**CONNECTION, "schedule_time": "25:00"}, headers=owner)
    assert bad_time.status_code == 422


def test_roles_owner_sets_up_editor_fetches_viewer_watches(
    owner: dict[str, str], fints_enabled: None
) -> None:
    household_id = owner["X-Household-Id"]
    editor = _invite_member(client, owner, household_id, "editor", "banked")
    viewer = _invite_member(client, owner, household_id, "viewer", "bankvw")

    assert client.post("/v1/bank-connections", json=CONNECTION, headers=editor).status_code == 403
    created = _create(owner)
    connection_id = created["id"]
    assert client.patch(f"/v1/bank-connections/{connection_id}", json={"label": "x"},
                        headers=editor).status_code == 403
    assert client.delete(f"/v1/bank-connections/{connection_id}",
                         headers=editor).status_code == 403

    link_id = _complete_setup(connection_id, household_id)
    account_id = _account(owner)
    assert client.patch(f"/v1/bank-connections/{connection_id}/accounts/{link_id}",
                        json={"account_id": account_id}, headers=editor).status_code == 403
    mapped = client.patch(f"/v1/bank-connections/{connection_id}/accounts/{link_id}",
                          json={"account_id": account_id}, headers=owner)
    assert mapped.status_code == 200, mapped.text
    assert mapped.json()["setup_step"] == "ready"

    assert client.post(f"/v1/bank-connections/{connection_id}/runs", json={"kind": "setup"},
                       headers=editor).status_code == 403
    assert client.post(f"/v1/bank-connections/{connection_id}/runs", json={"kind": "fetch"},
                       headers=viewer).status_code == 403
    fetch = client.post(f"/v1/bank-connections/{connection_id}/runs", json={"kind": "fetch"},
                        headers=editor)
    assert fetch.status_code == 202, fetch.text
    assert fetch.json()["status"] == "queued" and fetch.json()["kind"] == "fetch"

    seen = client.get("/v1/bank-connections", headers=viewer).json()["connections"][0]
    assert seen["latest_run"]["id"] == fetch.json()["id"]
    assert seen["accounts"][0]["iban_masked"] == "DE…2051"
    runs = client.get(f"/v1/bank-connections/{connection_id}/runs", headers=viewer)
    assert [run["kind"] for run in runs.json()] == ["fetch", "setup"]


def test_only_one_run_at_a_time_and_fetch_needs_a_finished_setup(
    owner: dict[str, str], fints_enabled: None
) -> None:
    created = _create(owner)
    connection_id = created["id"]
    busy = client.post(f"/v1/bank-connections/{connection_id}/runs", json={"kind": "setup"},
                       headers=owner)
    assert busy.status_code == 409
    assert "läuft" in busy.json()["detail"]

    _finish_runs(connection_id)
    early = client.post(f"/v1/bank-connections/{connection_id}/runs", json={"kind": "fetch"},
                        headers=owner)
    assert early.status_code == 409

    _complete_setup(connection_id, owner["X-Household-Id"])
    unmapped = client.post(f"/v1/bank-connections/{connection_id}/runs", json={"kind": "fetch"},
                           headers=owner)
    assert unmapped.status_code == 409
    assert "zugeordnet" in unmapped.json()["detail"]


def test_a_fetch_can_be_limited_to_chosen_accounts(
    owner: dict[str, str], fints_enabled: None
) -> None:
    connection_id = _create(owner)["id"]
    household_id = owner["X-Household-Id"]
    giro = _complete_setup(connection_id, household_id)
    card = str(_sql(
        "insert into bank_connection_accounts (household_id, connection_id, account_key, "
        "account_ciphertext, iban_masked, label) values (%s, %s, %s, 'geheim', 'DE…9999', "
        "'Kreditkarte') returning id",
        (household_id, connection_id, uuid.uuid4().hex),
    )[0][0])
    unmapped = str(_sql(
        "insert into bank_connection_accounts (household_id, connection_id, account_key, "
        "account_ciphertext, label) values (%s, %s, %s, 'geheim', 'Depot') returning id",
        (household_id, connection_id, uuid.uuid4().hex),
    )[0][0])
    links = f"/v1/bank-connections/{connection_id}/accounts"
    for link_id, name in ((giro, "Girokonto"), (card, "Kreditkarte")):
        assert client.patch(f"{links}/{link_id}", json={"account_id": _account(owner, name)},
                            headers=owner).status_code == 200
    runs = f"/v1/bank-connections/{connection_id}/runs"

    def fetch_runs() -> int:
        return int(_sql("select count(*) from bank_fetch_runs where connection_id = %s "
                        "and kind = 'fetch'", (connection_id,))[0][0])

    # Eine Auswahl gibt es nur beim Umsatzabruf, und eine leere ist ein
    # Eingabefehler - nie stillschweigend "alle".
    assert client.post(runs, json={"kind": "setup", "account_link_ids": [giro]},
                       headers=owner).status_code == 400
    assert client.post(runs, json={"kind": "fetch", "account_link_ids": []},
                       headers=owner).status_code == 422
    # Unbekannt, nicht zugeordnet oder ausgeschaltet: lieber absagen, als
    # weniger abzurufen, als die Auswahl verspricht.
    assert client.patch(f"{links}/{card}", json={"fetch_enabled": False},
                        headers=owner).status_code == 200
    for chosen in ([giro, str(uuid.uuid4())], [unmapped], [card]):
        refused = client.post(runs, json={"kind": "fetch", "account_link_ids": chosen},
                              headers=owner)
        assert refused.status_code == 409, refused.text
        assert "gewähltes Konto" in refused.json()["detail"]
    assert fetch_runs() == 0
    assert client.patch(f"{links}/{card}", json={"fetch_enabled": True},
                        headers=owner).status_code == 200

    only_card = client.post(runs, json={"kind": "fetch", "account_link_ids": [card, card]},
                            headers=owner)
    assert only_card.status_code == 202, only_card.text
    assert only_card.json()["account_link_ids"] == [card]
    stored = _sql("select account_link_ids from bank_fetch_runs where id = %s",
                  (only_card.json()["id"],))[0][0]
    assert [str(link_id) for link_id in stored] == [card]
    latest = client.get("/v1/bank-connections", headers=owner).json()["connections"][0]
    assert latest["latest_run"]["account_link_ids"] == [card]

    # Ohne Angabe: alle - gespeichert wird dann keine Liste.
    _finish_runs(connection_id)
    everything = client.post(runs, json={"kind": "fetch"}, headers=owner)
    assert everything.status_code == 202, everything.text
    assert everything.json()["account_link_ids"] is None


def test_an_app_account_takes_bookings_from_one_bank_account_only(
    owner: dict[str, str], fints_enabled: None
) -> None:
    household_id = owner["X-Household-Id"]
    connection_id = _create(owner)["id"]
    first = _complete_setup(connection_id, household_id)
    second = str(_sql(
        "insert into bank_connection_accounts (household_id, connection_id, account_key, "
        "account_ciphertext, label) values (%s, %s, %s, 'geheim', 'Kreditkarte') returning id",
        (household_id, connection_id, uuid.uuid4().hex),
    )[0][0])
    account_id = _account(owner)
    assert client.patch(f"/v1/bank-connections/{connection_id}/accounts/{first}",
                        json={"account_id": account_id}, headers=owner).status_code == 200
    clash = client.patch(f"/v1/bank-connections/{connection_id}/accounts/{second}",
                         json={"account_id": account_id}, headers=owner)
    assert clash.status_code == 409

    # Ein anderes Zielkonto setzt den Abrufstand zurueck.
    _sql("update bank_connection_accounts set fetched_until = current_date where id = %s",
         (first,))
    other = _account(owner, "Zweitkonto")
    moved = client.patch(f"/v1/bank-connections/{connection_id}/accounts/{first}",
                         json={"account_id": other}, headers=owner).json()
    link = next(item for item in moved["accounts"] if item["id"] == first)
    assert link["account_id"] == other and link["fetched_until"] is None

    unlinked = client.patch(f"/v1/bank-connections/{connection_id}/accounts/{first}",
                            json={"account_id": None}, headers=owner).json()
    assert next(i for i in unlinked["accounts"] if i["id"] == first)["account_id"] is None


def test_choosing_the_tan_method_and_a_new_pin_restart_the_setup(
    owner: dict[str, str], fints_enabled: None
) -> None:
    connection_id = _create(owner)["id"]
    _finish_runs(connection_id)
    options = [
        {"code": "923", "name": "pushTAN 2.0", "decoupled": True, "needs_medium": False},
        {"code": "946", "name": "SecureGo plus", "decoupled": True, "needs_medium": False},
    ]
    _sql("update bank_connections set tan_options = %s::jsonb where id = %s",
         (json.dumps(options), connection_id))
    assert client.get("/v1/bank-connections", headers=owner).json()["connections"][0][
        "setup_step"] == "choose_tan"

    unknown = client.patch(f"/v1/bank-connections/{connection_id}",
                           json={"tan_mechanism": "999"}, headers=owner)
    assert unknown.status_code == 400
    chosen = client.patch(f"/v1/bank-connections/{connection_id}",
                          json={"tan_mechanism": "946"}, headers=owner)
    assert chosen.status_code == 200, chosen.text
    assert chosen.json()["tan_mechanism_name"] == "SecureGo plus"
    assert chosen.json()["latest_run"]["status"] == "queued"

    _finish_runs(connection_id)
    _sql("update bank_connections set status = 'pin_invalid', pin_ciphertext = null, "
         "status_message = 'PIN abgelehnt' where id = %s", (connection_id,))
    blocked = client.get("/v1/bank-connections", headers=owner).json()["connections"][0]
    assert blocked["setup_step"] == "blocked" and blocked["pin_stored"] is False
    assert client.post(f"/v1/bank-connections/{connection_id}/runs", json={"kind": "setup"},
                       headers=owner).status_code == 409

    renewed = client.patch(f"/v1/bank-connections/{connection_id}", json={"pin": "neue-pin"},
                           headers=owner)
    assert renewed.status_code == 200
    body = renewed.json()
    assert body["status"] == "needs_setup" and body["pin_stored"] is True
    assert body["latest_run"]["status"] == "queued"
    assert "neue-pin" not in renewed.text


def test_new_credentials_forget_what_the_old_bank_offered(
    owner: dict[str, str], fints_enabled: None
) -> None:
    connection_id = _create(owner)["id"]
    _complete_setup(connection_id, owner["X-Household-Id"])
    changed = client.patch(f"/v1/bank-connections/{connection_id}",
                           json={"login_name": "anderer-name", "schedule_time": "7:30"},
                           headers=owner)
    assert changed.status_code == 200, changed.text
    body = changed.json()
    assert body["tan_options"] == [] and body["tan_mechanism"] is None
    assert body["setup_step"] == "discovering"
    assert body["schedule_time"] == "07:30"
    assert body["latest_run"]["kind"] == "setup"


def test_delete_removes_the_connection(owner: dict[str, str], fints_enabled: None) -> None:
    connection_id = _create(owner)["id"]
    assert client.delete(f"/v1/bank-connections/{connection_id}",
                         headers=owner).status_code == 204
    assert client.get("/v1/bank-connections", headers=owner).json()["connections"] == []
    assert _sql("select 1 from bank_fetch_runs where connection_id = %s", (connection_id,)) == []


def test_committed_bank_sync_rows_are_marked_as_such(owner: dict[str, str]) -> None:
    household_id = owner["X-Household-Id"]
    account_id = _account(owner)
    run_id = str(_sql(
        "insert into import_runs (household_id, account_id, filename, file_hash, "
        "file_size_bytes, status, source, detected_format, period_start, period_end, "
        "total_rows, new_count) values (%s, %s, 'Bankabruf Test', 'x', 1, 'ready', "
        "'bank_sync', 'camt', current_date - 7, current_date, 1, 1) returning id",
        (household_id, account_id),
    )[0][0])
    _sql("insert into import_rows (household_id, import_run_id, row_number, raw_data, "
         "booked_date, amount_minor, currency, payee_raw, purpose, status) values "
         "(%s, %s, 1, '{}'::jsonb, current_date, -1234, 'EUR', 'Laden', 'Einkauf', 'new')",
         (household_id, run_id))

    listed = client.get("/v1/imports", headers=owner).json()
    run = next(item for item in listed if item["id"] == run_id)
    assert run["source"] == "bank_sync"
    assert run["period_end"] is not None

    committed = client.post(f"/v1/imports/{run_id}/commit", json={}, headers=owner)
    assert committed.status_code == 200, committed.text
    source = _sql("select source::text from transactions where import_run_id = %s", (run_id,))
    assert source == [("bank_sync",)]


def test_an_account_names_its_import_only_while_it_awaits_review(
    owner: dict[str, str], fints_enabled: None
) -> None:
    connection_id = _create(owner)["id"]
    household_id = owner["X-Household-Id"]
    link_id = _complete_setup(connection_id, household_id)
    account_id = _account(owner)
    assert client.patch(f"/v1/bank-connections/{connection_id}/accounts/{link_id}",
                        json={"account_id": account_id}, headers=owner).status_code == 200
    run_id = str(_sql(
        "insert into import_runs (household_id, account_id, filename, file_hash, "
        "file_size_bytes, status, source, detected_format, period_start, period_end, "
        "total_rows, new_count) values (%s, %s, 'Bankabruf Test', 'x', 1, 'ready', "
        "'bank_sync', 'camt', current_date - 7, current_date, 1, 1) returning id",
        (household_id, account_id),
    )[0][0])
    _sql("update bank_connection_accounts set open_import_run_id = %s where id = %s",
         (run_id, link_id))

    def open_import() -> str | None:
        listed = client.get("/v1/bank-connections", headers=owner).json()["connections"][0]
        return listed["accounts"][0]["open_import_run_id"]  # type: ignore[no-any-return]

    assert open_import() == run_id
    # Uebernommen: der Verweis in der Tabelle bleibt bis zum naechsten Abruf
    # stehen, die Oberflaeche soll trotzdem nichts mehr zur Pruefung anbieten.
    _sql("update import_runs set status = 'completed', completed_at = now() where id = %s",
         (run_id,))
    assert open_import() is None


def test_an_account_can_use_a_saved_column_profile(owner: dict[str, str]) -> None:
    household_id = owner["X-Household-Id"]
    connection_id = client.post("/v1/bank-connections", json=FINANZBLICK,
                                headers=owner).json()["id"]
    _finish_runs(connection_id)
    link = str(_sql(
        "insert into bank_connection_accounts (household_id, connection_id, account_key, "
        "account_ciphertext, label) values (%s, %s, %s, 'geheim', 'Kontokorrent') returning id",
        (household_id, connection_id, uuid.uuid4().hex),
    )[0][0])
    csv_profile = str(_sql(
        "insert into import_mapping_profiles (household_id, name, bank_format, column_mapping) "
        "values (%s, 'finanzblick', 'csv_generic', '{}'::jsonb) returning id", (household_id,),
    )[0][0])
    mt940_profile = str(_sql(
        "insert into import_mapping_profiles (household_id, name, bank_format, column_mapping) "
        "values (%s, 'mt940', 'mt940', '{}'::jsonb) returning id", (household_id,),
    )[0][0])
    url = f"/v1/bank-connections/{connection_id}/accounts/{link}"

    chosen = client.patch(url, json={"mapping_profile_id": csv_profile}, headers=owner)
    assert chosen.status_code == 200, chosen.text
    assert chosen.json()["accounts"][0]["mapping_profile_id"] == csv_profile
    wrong = client.patch(url, json={"mapping_profile_id": mt940_profile}, headers=owner)
    assert wrong.status_code == 400
    unknown = client.patch(url, json={"mapping_profile_id": str(uuid.uuid4())}, headers=owner)
    assert unknown.status_code == 404
    automatic = client.patch(url, json={"mapping_profile_id": None}, headers=owner)
    assert automatic.json()["accounts"][0]["mapping_profile_id"] is None


@pytest.mark.parametrize(
    "result",
    [
        {"step": "accounts", "account_count": 9},
        # So hinterliess 0.6.0 jede Einrichtung - die Uebersicht brach daran ab.
        {"step": "accounts", "accounts": 9},
    ],
)
def test_the_overview_survives_a_finished_setup(
    owner: dict[str, str], result: dict[str, Any]
) -> None:
    connection_id = client.post("/v1/bank-connections", json=FINANZBLICK,
                                headers=owner).json()["id"]
    _sql("update bank_fetch_runs set status = 'completed', finished_at = now(), "
         "status_message = '9 Konten gefunden.', result = %s::jsonb where connection_id = %s",
         (json.dumps(result), connection_id))
    _sql("update bank_connections set status = 'active' where id = %s", (connection_id,))
    overview = client.get("/v1/bank-connections", headers=owner)
    assert overview.status_code == 200, overview.text
    latest = overview.json()["connections"][0]["latest_run"]
    assert latest["kind"] == "setup" and latest["accounts"] == []
