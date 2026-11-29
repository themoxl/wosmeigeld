"""Private Ordner: dieselbe Personenfreigabe wie fuer den Originalbeleg."""

import os
import uuid
from unittest.mock import AsyncMock, patch

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg.types.json import Jsonb

from app.main import app
from app.services.health_document_storage import HealthDocumentStorage
from tests.test_household_isolation import _auth_headers, _signup, _user_id_from_token

client = TestClient(app)
BASE = "/v1/reimbursements/document-folders"
_DSN = os.environ.get(
    "TEST_DIRECT_DATABASE_URL", "postgresql://postgres:postgres@127.0.0.1:55322/postgres"
)


def _person(headers: dict[str, str], name: str) -> str:
    result = client.post("/v1/reimbursements/people", json={"display_name": name}, headers=headers)
    assert result.status_code == 201, result.text
    return str(result.json()["id"])


def _document(household_id: str, person_id: str, filename: str) -> str:
    document_id = uuid.uuid4()
    with psycopg.connect(_DSN, autocommit=True) as connection:
        connection.execute(
            "insert into reimbursement_documents "
            "(id, household_id, insured_person_id, original_filename, object_key, "
            "sha256, mime_type, size_bytes, processing_status) "
            "values (%s, %s, %s, %s, %s, %s, 'application/pdf', 100, 'failed')",
            (
                document_id,
                household_id,
                person_id,
                filename,
                str(document_id),
                uuid.uuid4().hex * 2,
            ),
        )
    return str(document_id)


def test_folder_membership_is_private_and_removal_keeps_original() -> None:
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
    assert invite.status_code == 201, invite.text
    redeem = client.post(
        "/v1/households/invites/redeem",
        json={"code": invite.json()["code"]},
        headers=_auth_headers(editor_token),
    )
    assert redeem.status_code == 200, redeem.text
    editor = {**_auth_headers(editor_token), "X-Household-Id": household_id}

    person_a = _person(owner, "Mara")
    person_b = _person(owner, "Lena")
    document_a = _document(household_id, person_a, "Barmenia.pdf")
    document_b = _document(household_id, person_b, "Anderer Beleg.pdf")

    created = client.post(
        BASE, headers=owner, json={"insured_person_id": person_a, "name": " Barmenia "}
    )
    assert created.status_code == 201, created.text
    folder = created.json()
    assert folder["name"] == "Barmenia"
    folder_id = folder["id"]
    folder_url = f"{BASE}/{folder_id}"
    path = f"{folder_url}/documents/{document_a}"

    duplicate = client.post(
        BASE, headers=owner, json={"insured_person_id": person_a, "name": "barmenia"}
    )
    assert duplicate.status_code == 409, duplicate.text
    assert client.put(path, headers=owner).status_code == 204
    assert client.put(path, headers=owner).status_code == 204
    assert client.put(f"{folder_url}/documents/{document_b}", headers=owner).status_code == 404
    assert client.get(BASE, headers=owner).json()["folders"][0]["document_ids"] == [document_a]

    # The composite FK protects even an accidental write inside an otherwise
    # authorized session. A folder cannot point to another person's file.
    with psycopg.connect(_DSN, autocommit=True) as connection:
        with pytest.raises(psycopg.errors.ForeignKeyViolation):
            connection.execute(
                "insert into reimbursement_document_folder_members "
                "(household_id, insured_person_id, folder_id, document_id) "
                "values (%s, %s, %s, %s)",
                (household_id, person_a, folder_id, document_b),
            )

    # Household editor alone cannot see or modify this person's folder.
    hidden = client.get(BASE, headers=editor)
    assert hidden.status_code == 200, hidden.text
    assert hidden.json() == {"folders": [], "manageable_person_ids": []}
    assert client.patch(folder_url, json={"name": "Verboten"}, headers=editor).status_code == 404
    assert client.delete(path, headers=editor).status_code == 404

    # A health read grant allows reading but not changing the folder (even
    # though this user has the household editor role).
    with psycopg.connect(_DSN, autocommit=True) as connection:
        connection.execute(
            "insert into health_access_grants "
            "(household_id, insured_person_id, user_id, permission) values (%s, %s, %s, 'read')",
            (household_id, person_a, _user_id_from_token(editor_token)),
        )
    visible = client.get(BASE, headers=editor).json()
    assert [entry["id"] for entry in visible["folders"]] == [folder_id]
    assert visible["folders"][0]["document_ids"] == [document_a]
    assert visible["manageable_person_ids"] == []
    assert client.patch(folder_url, json={"name": "Verboten"}, headers=editor).status_code == 403
    assert client.delete(path, headers=editor).status_code == 403

    renamed = client.patch(folder_url, headers=owner, json={"name": "Barmenia 2026"})
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["document_ids"] == [document_a]
    assert client.delete(path, headers=owner).status_code == 204
    assert client.get(BASE, headers=owner).json()["folders"][0]["document_ids"] == []
    assert client.put(path, headers=owner).status_code == 204

    # Deleting the folder deletes only link rows, never the original document
    # or its storage object. The original remains usable for reimbursement.
    with patch.object(HealthDocumentStorage, "delete", AsyncMock()) as storage_delete:
        assert client.delete(folder_url, headers=owner).status_code == 204
        storage_delete.assert_not_awaited()
    assert client.get(BASE, headers=owner).json()["folders"] == []
    assert (
        client.get(f"/v1/reimbursements/documents/{document_a}", headers=owner).status_code == 200
    )

    # Smart folders are filtered at read time. A confirmed payer for another
    # person, a mere AI guess, or a conflicting/unverified reading do not count.
    payer = client.post(
        "/v1/reimbursements/payers",
        headers=owner,
        json={"name": "Barmenia", "payer_type": "pkv"},
    )
    assert payer.status_code == 201, payer.text
    other_payer = client.post(
        "/v1/reimbursements/payers",
        headers=owner,
        json={"name": "Andere Versicherung", "payer_type": "pkv"},
    )
    assert other_payer.status_code == 201, other_payer.text
    auto_doc = _document(household_id, person_a, "Bescheid mit PDF-Fundstelle.pdf")
    guess_doc = _document(household_id, person_a, "Unbelegter KI-Vorschlag.pdf")
    structured = {"document_type": "benefit_statement", "payer_name": "Barmenia"}
    with psycopg.connect(_DSN, autocommit=True) as connection:
        for document_id, person_id, confirmed, evidence in [
            (document_a, person_a, True, {}),
            (document_b, person_b, True, {}),
            (guess_doc, person_a, False, {"payer_name": {"source": "local_ai"}}),
            (
                auto_doc,
                person_a,
                False,
                {
                    "payer_name": {
                        "source": "text_rule",
                        "rule_value": "Barmenia",
                        "conflict": False,
                        "locations": [{"page_number": 1, "method": "pdf_text"}],
                    }
                },
            ),
        ]:
            connection.execute(
                "update reimbursement_documents set processing_status = %s where id = %s",
                ("confirmed" if confirmed else "needs_review", document_id),
            )
            connection.execute(
                "insert into document_extractions (household_id, insured_person_id, document_id, "
                "extractor_version, schema_version, status, structured_data, field_evidence, "
                "confirmed_data, confirmed_at) values (%s, %s, %s, 'test', 'test', 'needs_review', "
                "%s, %s, %s, case when %s then now() else null end)",
                (
                    household_id,
                    person_id,
                    document_id,
                    Jsonb(structured),
                    Jsonb(evidence),
                    Jsonb(structured) if confirmed else None,
                    confirmed,
                ),
            )
    invalid = client.post(
        BASE,
        headers=owner,
        json={
            "insured_person_id": person_a,
            "name": "Ohne Regel",
            "kind": "smart",
        },
    )
    assert invalid.status_code == 422
    smart = client.post(
        BASE,
        headers=owner,
        json={
            "insured_person_id": person_a,
            "name": "Automatik",
            "kind": "smart",
            "payer_name": "bArMenia",
        },
    )
    assert smart.status_code == 201, smart.text
    smart_id = smart.json()["id"]
    assert set(smart.json()["document_ids"]) == {document_a, auto_doc}
    assert smart.json()["document_count"] == 2
    assert smart.json()["kind"] == "smart"
    other_folder = client.post(
        BASE,
        headers=owner,
        json={
            "insured_person_id": person_b,
            "name": "Privat",
            "kind": "smart",
            "payer_name": "Barmenia",
        },
    )
    assert other_folder.status_code == 201

    def smart_members() -> set[str]:
        result = client.get(BASE, headers=editor)
        assert result.status_code == 200, result.text
        assert [f["id"] for f in result.json()["folders"]] == [smart_id]
        return set(result.json()["folders"][0]["document_ids"])

    assert smart_members() == {document_a, auto_doc}
    assert client.put(f"{BASE}/{smart_id}/documents/{guess_doc}", headers=owner).status_code == 409
    with psycopg.connect(_DSN, autocommit=True) as connection:
        with pytest.raises(psycopg.errors.ForeignKeyViolation):
            connection.execute(
                "insert into reimbursement_document_folder_members "
                "(household_id, insured_person_id, folder_id, document_id) values (%s, %s, %s, %s)",
                (household_id, person_a, smart_id, guess_doc),
            )
        # A decision linked to the original document uses the explicitly selected
        # payer, not the possibly outdated name in the extraction.
        case_id = uuid.uuid4()
        connection.execute(
            "insert into health_expense_cases (id, household_id, insured_person_id, provider_name, "
            "invoice_date, billed_minor) values (%s,%s,%s,'Test',current_date,100)",
            (case_id, household_id, person_a),
        )
        connection.execute(
            "insert into reimbursement_submissions (household_id, insured_person_id, case_id, "
            "payer_id, source_document_id, decision_source, status) "
            "values (%s,%s,%s,%s,%s,'document','decided')",
            (household_id, person_a, case_id, other_payer.json()["id"], document_a),
        )
        # After a new confirmation the former guess joins dynamically.
        connection.execute(
            "update document_extractions set confirmed_at=now(), confirmed_data=%s "
            "where document_id=%s",
            (Jsonb(structured), guess_doc),
        )
    assert smart_members() == {guess_doc, auto_doc}
    edited = client.patch(
        f"{BASE}/{smart_id}",
        headers=owner,
        json={
            "name": "Andere Versicherung",
            "payer_name": "Andere Versicherung",
        },
    )
    assert edited.status_code == 200, edited.text
    assert edited.json()["document_ids"] == [document_a]
    with patch.object(HealthDocumentStorage, "delete", AsyncMock()) as storage_delete:
        assert client.delete(f"{BASE}/{smart_id}", headers=owner).status_code == 204
        storage_delete.assert_not_awaited()
    assert client.get(f"/v1/reimbursements/documents/{auto_doc}", headers=owner).status_code == 200
