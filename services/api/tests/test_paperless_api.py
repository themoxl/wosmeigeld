"""Paperless-Anbindung ueber die API - echte Datenbank, nachgebautes Paperless.

Festgehalten wird:
* Der Schluessel geht nur hinein: weder eine Antwort noch die Datenbank
  enthaelt ihn im Klartext; die Oberflaeche sieht die letzten vier Zeichen.
* Gespeichert wird nur, was Paperless angenommen hat.
* Einrichten darf nur der Owner, einen Abruf anstossen jedes Mitglied mit
  Schreibrecht.
* Die Vorschau wird durchgereicht, fremdes HTML nie als Seite ausgeliefert.
* "Neu pruefen" und "Doch bezahlen" an geprueften Dokumenten.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from typing import Any

import httpx
import psycopg
import pytest
from fastapi.testclient import TestClient

from app.core.config import get_settings
from app.main import app
from app.paperless.client import PaperlessError, normalize_base_url, parse_document
from app.services import paperless_service
from tests.test_household_isolation import _auth_headers, _invite_member, _signup

client = TestClient(app)
_DSN = get_settings().database_url.replace("postgresql+psycopg://", "postgresql://")
Headers = dict[str, str]
TOKEN = "0123456789abcdef0123456789abcdef01234567"
BASE = "http://paperless.test:8000"


def _sql(sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
    with psycopg.connect(_DSN) as conn:
        cursor = conn.execute(sql, params)
        rows = cursor.fetchall() if cursor.description else []
        conn.commit()
    return rows


def _household(prefix: str = "paperless") -> Headers:
    token = _signup(f"{prefix}-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-6")
    household = client.post(
        "/v1/households", json={"name": "Paperless-Testhaushalt"}, headers=_auth_headers(token)
    ).json()
    return {**_auth_headers(token), "X-Household-Id": household["id"]}


class FakePaperless:
    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.files: dict[int, tuple[bytes, str]] = {
            5: (b"%PDF-1.4 test", "application/pdf"),
            6: (b"<script>alert(1)</script>", "text/html; charset=utf-8"),
        }

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.headers.get("authorization") != f"Token {TOKEN}":
            return httpx.Response(401, json={"detail": "Invalid token."})
        path = request.url.path
        if path == "/api/documents/":
            return httpx.Response(200, json={"count": 3, "next": None, "results": []})
        for doc_id, (content, content_type) in self.files.items():
            if path == f"/api/documents/{doc_id}/preview/":
                return httpx.Response(200, content=content, headers={"content-type": content_type})
        return httpx.Response(404, json={"detail": "Not found."})


@pytest.fixture()
def fake() -> Iterator[FakePaperless]:
    paperless = FakePaperless()
    paperless_service.use_transport(httpx.MockTransport(paperless.handler))
    yield paperless
    paperless_service.use_transport(None)


@pytest.fixture()
def owner() -> Headers:
    return _household()


def _save(headers: Headers, **overrides: Any) -> httpx.Response:
    return client.put(
        "/v1/paperless", json={"base_url": BASE + "/api/", "token": TOKEN, **overrides},
        headers=headers,
    )


def test_base_url_and_document_parsing() -> None:
    assert normalize_base_url("paperless:8000/") == "http://paperless:8000"
    assert normalize_base_url("https://host/sub/api") == "https://host/sub"
    with pytest.raises(PaperlessError):
        normalize_base_url("ftp://host")
    with pytest.raises(PaperlessError):
        normalize_base_url("http://user:pw@host")
    doc = parse_document({"id": 4, "title": " Rechnung ", "content": "x", "correspondent": 2,
                          "document_type": None, "created": "2026-12-01T00:00:00+01:00",
                          "added": "2026-12-09T10:00:00Z", "tags": [1, 3]})
    assert doc.title == "Rechnung" and doc.created is not None and doc.created.day == 1
    assert doc.added is not None and doc.added.tzinfo is not None
    assert doc.tags == (1, 3)


def test_token_is_sealed_and_never_shown(owner: Headers, fake: FakePaperless) -> None:
    saved = _save(owner)
    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert body["base_url"] == BASE
    assert body["token_hint"] == "…4567"
    assert body["status"] == "active"
    assert TOKEN not in saved.text
    stored = _sql("select token_ciphertext from paperless_connections where household_id = %s",
                  (owner["X-Household-Id"],))
    assert stored and TOKEN not in stored[0][0]
    overview = client.get("/v1/paperless", headers=owner).json()
    assert overview["can_manage"] is True
    assert TOKEN not in json.dumps(overview)
    # Aendern ohne Schluessel: der hinterlegte bleibt und wird nicht neu geprueft.
    calls = len(fake.requests)
    updated = client.put("/v1/paperless", json={"base_url": BASE, "write_tags": False},
                         headers=owner)
    assert updated.status_code == 200, updated.text
    assert updated.json()["write_tags"] is False
    assert len(fake.requests) == calls


def test_rejected_key_is_not_saved(owner: Headers, fake: FakePaperless) -> None:
    refused = _save(owner, token="f" * 40)
    assert refused.status_code == 422
    assert "abgelehnt" in refused.json()["detail"]
    assert client.get("/v1/paperless", headers=owner).json()["connection"] is None
    test = client.post("/v1/paperless/test", json={"base_url": BASE, "token": "f" * 40},
                       headers=owner)
    assert test.status_code == 200 and test.json()["ok"] is False
    good = client.post("/v1/paperless/test", json={"base_url": BASE, "token": TOKEN},
                       headers=owner).json()
    assert good["ok"] is True and good["document_count"] == 3


def test_only_owner_manages_editor_may_sync(owner: Headers, fake: FakePaperless) -> None:
    assert _save(owner).status_code == 200
    editor = _invite_member(client, owner, owner["X-Household-Id"], "editor", "paperless-ed")
    assert client.get("/v1/paperless", headers=editor).json()["can_manage"] is False
    assert _save(editor).status_code == 403
    assert client.delete("/v1/paperless", headers=editor).status_code == 403
    synced = client.post("/v1/paperless/sync", headers=editor)
    assert synced.status_code == 202
    assert client.delete("/v1/paperless", headers=owner).status_code == 204
    assert client.post("/v1/paperless/sync", headers=owner).status_code == 409


def _document(headers: Headers, paperless_id: int, **fields: Any) -> str:
    columns = {"title": "Rechnung", "check_status": "checked", "verdict": "no_payment", **fields}
    names = ", ".join(columns)
    placeholders = ", ".join(["%s"] * len(columns))
    rows = _sql(
        f"insert into paperless_documents (household_id, paperless_id, {names}) "
        f"values (%s, %s, {placeholders}) returning id",
        (headers["X-Household-Id"], paperless_id, *columns.values()),
    )
    return str(rows[0][0])


def test_preview_passthrough_and_html_is_neutralised(owner: Headers, fake: FakePaperless) -> None:
    assert _save(owner).status_code == 200
    pdf_doc = _document(owner, 5)
    html_doc = _document(owner, 6)
    missing = _document(owner, 99)
    preview = client.get(f"/v1/paperless/documents/{pdf_doc}/preview", headers=owner)
    assert preview.status_code == 200
    assert preview.headers["content-type"] == "application/pdf"
    assert preview.content == b"%PDF-1.4 test"
    assert preview.headers["content-security-policy"] == "sandbox"
    html = client.get(f"/v1/paperless/documents/{html_doc}/preview", headers=owner)
    assert html.headers["content-type"] == "application/octet-stream"
    assert html.headers["content-disposition"] == "attachment"
    gone = client.get(f"/v1/paperless/documents/{missing}/preview", headers=owner)
    assert gone.status_code == 404


def test_documents_list_recheck_and_pay_anyway(owner: Headers, fake: FakePaperless) -> None:
    assert _save(owner).status_code == 200
    plain = _document(owner, 11, title="Info-Brief", verdict_reason="Nur eine Information")
    billed = _document(owner, 12, title="Rechnung 12", verdict="transfer")
    payment = _sql(
        "insert into open_payments (household_id, source, paperless_document_id, title, "
        "  amount_minor) values (%s, 'paperless', %s, 'Rechnung 12', 1000) returning id",
        (owner["X-Household-Id"], billed),
    )[0][0]
    listed = client.get("/v1/paperless/documents", headers=owner).json()
    assert listed["total"] == 2
    by_id = {item["id"]: item for item in listed["items"]}
    assert by_id[plain]["verdict"] == "no_payment"
    assert by_id[plain]["url"] == f"{BASE}/documents/11/details"
    browser = client.put("/v1/paperless", json={"base_url": BASE,
                                                "public_url": "https://dokumente.example.test/"},
                         headers=owner)
    assert browser.status_code == 200 and browser.json()["public_url"] == (
        "https://dokumente.example.test")
    relisted = client.get("/v1/paperless/documents", headers=owner).json()
    assert {item["url"] for item in relisted["items"]} == {
        "https://dokumente.example.test/documents/11/details",
        "https://dokumente.example.test/documents/12/details"}
    assert by_id[billed]["open_payment_id"] == str(payment)
    only_open = client.get("/v1/paperless/documents?without_payment=true", headers=owner).json()
    assert [item["id"] for item in only_open["items"]] == [plain]

    # Doch bezahlen: aus dem "keine Zahlung"-Dokument wird eine offene Zahlung.
    created = client.post(f"/v1/paperless/documents/{plain}/payment", headers=owner)
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["source"] == "paperless" and body["status"] == "open"
    assert "manual_override" in body["warnings"]
    assert body["paperless"]["paperless_id"] == 11
    again = client.post(f"/v1/paperless/documents/{plain}/payment", headers=owner)
    assert again.status_code == 409

    # Neu pruefen: die unbearbeitete Zahlung geht mit, das Dokument wartet wieder.
    recheck = client.post(f"/v1/paperless/documents/{billed}/recheck", headers=owner)
    assert recheck.status_code == 202, recheck.text
    state = _sql("select check_status, verdict from paperless_documents where id = %s", (billed,))
    assert state[0] == ("pending", None)
    assert _sql("select count(*) from open_payments where id = %s", (payment,))[0][0] == 0

    # Eine abgehakte Zahlung haelt das Dokument fest.
    client.put(f"/v1/open-payments/{body['id']}/review", json={"reviewed": True}, headers=owner)
    blocked = client.post(f"/v1/paperless/documents/{plain}/recheck", headers=owner)
    assert blocked.status_code == 409
