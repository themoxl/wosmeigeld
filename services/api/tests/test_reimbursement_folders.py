"""Alte Belegordner nach dem Umzug in Akten: lesen bleibt (ein Release lang),
schreiben antwortet 410. Kostentraeger-Akten filtern wie zuvor die
intelligenten Ordner. Synthetische Personen und Belege."""

import os
import uuid

import psycopg
from fastapi.testclient import TestClient
from psycopg.types.json import Jsonb

from app.main import app
from tests.test_household_isolation import _auth_headers, _signup, _user_id_from_token

client = TestClient(app)
BASE = "/v1/reimbursements/document-folders"
_DSN = os.environ.get(
    "TEST_DIRECT_DATABASE_URL", "postgresql://postgres:postgres@127.0.0.1:55322/postgres"
)


def _sql(query: str, *params: object) -> None:
    with psycopg.connect(_DSN, autocommit=True) as connection:
        connection.execute(query, params)


def _household() -> tuple[dict[str, str], dict[str, str], str, str]:
    owner_token = _signup(f"folder-owner-{uuid.uuid4().hex}@finanzplaner.test", "horse-battery-42")
    editor_token = _signup(
        f"folder-editor-{uuid.uuid4().hex}@finanzplaner.test", "horse-battery-43"
    )
    response = client.post(
        "/v1/households", json={"name": "Private Ordner"}, headers=_auth_headers(owner_token)
    )
    assert response.status_code == 201, response.text
    household_id = str(response.json()["id"])
    owner = {**_auth_headers(owner_token), "X-Household-Id": household_id}
    invite = client.post("/v1/households/invites", json={"role": "editor"}, headers=owner)
    redeem = client.post(
        "/v1/households/invites/redeem",
        json={"code": invite.json()["code"]},
        headers=_auth_headers(editor_token),
    )
    assert redeem.status_code == 200, redeem.text
    editor = {**_auth_headers(editor_token), "X-Household-Id": household_id}
    return owner, editor, household_id, _user_id_from_token(editor_token)


def _person(headers: dict[str, str], name: str) -> str:
    result = client.post("/v1/reimbursements/people", json={"display_name": name}, headers=headers)
    assert result.status_code == 201, result.text
    return str(result.json()["id"])


def test_legacy_folders_stay_readable_under_health_grants_and_writes_are_gone() -> None:
    owner, editor, household_id, editor_id = _household()
    person = _person(owner, "Mara Beispiel")
    folder_id = str(uuid.uuid4())
    _sql(
        "insert into reimbursement_document_folders (id, household_id, insured_person_id, name) "
        "values (%s, %s, %s, 'Zahnarzt')",
        folder_id, household_id, person,
    )
    listed = client.get(BASE, headers=owner)
    assert listed.status_code == 200, listed.text
    assert [entry["id"] for entry in listed.json()["folders"]] == [folder_id]
    assert client.get(BASE, headers=editor).json()["folders"] == []
    _sql(
        "insert into health_access_grants (household_id, insured_person_id, user_id, permission) "
        "values (%s, %s, %s, 'read')",
        household_id, person, editor_id,
    )
    assert [entry["id"] for entry in client.get(BASE, headers=editor).json()["folders"]] == [
        folder_id
    ]

    document = str(uuid.uuid4())
    for method, path, body in (
        ("post", BASE, {"insured_person_id": person, "name": "Neu"}),
        ("patch", f"{BASE}/{folder_id}", {"name": "Anders"}),
        ("delete", f"{BASE}/{folder_id}", None),
        ("put", f"{BASE}/{folder_id}/documents/{document}", None),
        ("delete", f"{BASE}/{folder_id}/documents/{document}", None),
    ):
        kwargs = {"json": body} if body is not None else {}
        response = client.request(method.upper(), path, headers=owner, **kwargs)
        assert response.status_code == 410, (method, path, response.text)
        assert response.json()["detail"] == "reimbursement_folders_retired"


def _dms_receipt(household_id: str, person: str, filename: str) -> tuple[str, str]:
    """DMS-Dokument einer Person mit Erstattungsfacette (direkt per SQL)."""
    document_id, facet_id = str(uuid.uuid4()), str(uuid.uuid4())
    sha = uuid.uuid4().hex * 2
    _sql(
        "insert into household_documents (id, household_id, title, title_source, "
        "original_filename, mime_type, size_bytes, sha256, storage_key, status, "
        "health_person_id, filed_at) values (%s, %s, %s, 'file', %s, 'application/pdf', 100, "
        "%s, %s, 'ready', %s, now())",
        document_id, household_id, filename, filename, sha,
        f"households/{household_id}/{document_id}.pdf", person,
    )
    _sql(
        "insert into reimbursement_documents (id, household_id, insured_person_id, "
        "original_filename, object_key, sha256, mime_type, size_bytes, processing_status, "
        "household_document_id) values (%s, %s, %s, %s, %s, %s, 'application/pdf', 100, "
        "'needs_review', %s)",
        facet_id, household_id, person, filename,
        f"households/{household_id}/{document_id}.pdf", sha, document_id,
    )
    return document_id, facet_id


def _extraction(household_id: str, person: str, facet_id: str, payer: str, *, confirmed: bool,
                evidence: dict[str, object] | None = None) -> None:
    data = {"document_type": "benefit_statement", "payer_name": payer}
    _sql(
        "insert into document_extractions (household_id, insured_person_id, document_id, "
        "extractor_version, schema_version, status, structured_data, field_evidence, "
        "confirmed_data, confirmed_at) values (%s, %s, %s, 'test', 'test', 'needs_review', "
        "%s, %s, %s, case when %s then now() else null end)",
        household_id, person, facet_id, Jsonb(data), Jsonb(evidence or {}),
        Jsonb(data) if confirmed else None, confirmed,
    )


def test_payer_collections_follow_decisions_then_confirmed_readings() -> None:
    owner, editor, household_id, _editor_id = _household()
    person = _person(owner, "Mara Beispiel")
    other_person = _person(owner, "Lena Beispiel")
    confirmed_doc, confirmed_facet = _dms_receipt(household_id, person, "bescheid.pdf")
    guess_doc, guess_facet = _dms_receipt(household_id, person, "vermutung.pdf")
    decided_doc, decided_facet = _dms_receipt(household_id, person, "entschieden.pdf")
    foreign_doc, foreign_facet = _dms_receipt(household_id, other_person, "fremd.pdf")
    _extraction(household_id, person, confirmed_facet, "Musterkasse", confirmed=True)
    _extraction(
        household_id, person, guess_facet, "Musterkasse", confirmed=False,
        evidence={"payer_name": {"source": "local_ai"}},
    )
    _extraction(household_id, person, decided_facet, "Musterkasse", confirmed=True)
    _extraction(household_id, other_person, foreign_facet, "Musterkasse", confirmed=True)
    other_payer = client.post(
        "/v1/reimbursements/payers", headers=owner,
        json={"name": "Andere Versicherung", "payer_type": "pkv"},
    )
    assert other_payer.status_code == 201, other_payer.text
    case_id = str(uuid.uuid4())
    _sql(
        "insert into health_expense_cases (id, household_id, insured_person_id, provider_name, "
        "invoice_date, billed_minor) values (%s, %s, %s, 'Test', current_date, 100)",
        case_id, household_id, person,
    )
    # Ein entschiedener Bescheid zaehlt vor der (moeglicherweise veralteten) Auslese.
    _sql(
        "insert into reimbursement_submissions (household_id, insured_person_id, case_id, "
        "payer_id, source_document_id, decision_source, status) "
        "values (%s, %s, %s, %s, %s, 'document', 'decided')",
        household_id, person, case_id, other_payer.json()["id"], decided_facet,
    )

    smart = client.post(
        "/v1/documents/collections",
        headers=owner,
        json={
            "name": "Musterkasse", "kind": "smart", "payer_name": "mUsTerkasse",
            "health_person_id": person,
        },
    )
    assert smart.status_code == 201, smart.text
    smart_id = smart.json()["id"]
    listed = client.get(
        "/v1/documents", params={"collection_id": smart_id, "limit": 50}, headers=owner
    )
    assert listed.status_code == 200, listed.text
    ids = {item["id"] for item in listed.json()["items"]}
    assert ids == {confirmed_doc}, (ids, guess_doc, decided_doc, foreign_doc)

    other = client.post(
        "/v1/documents/collections",
        headers=owner,
        json={
            "name": "Andere", "kind": "smart", "payer_name": "Andere Versicherung",
            "health_person_id": person,
        },
    )
    listed = client.get(
        "/v1/documents", params={"collection_id": other.json()["id"]}, headers=owner
    )
    assert {item["id"] for item in listed.json()["items"]} == {decided_doc}
    # Ohne Gesundheitsfreigabe ist die private Akte unsichtbar.
    names = {
        item["name"] for item in client.get("/v1/documents/collections", headers=editor).json()
    }
    assert "Musterkasse" not in names
