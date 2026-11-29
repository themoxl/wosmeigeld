"""DB/API-Test der kleinen, anfuegenden DMS-Trigger-Historie."""

import json

from tests.test_household_documents import (
    INVOICE_LINES,
    _contract,
    _household,
    _pdf,
    _process,
    _sql,
    _upload,
    client,
    storage_root,  # noqa: F401 - autouse-Ablagefixitur
)
from tests.test_household_isolation import _invite_member, _user_id_from_token


def test_dms_history_tracks_metadata_filing_relations_and_reminder_without_contents() -> None:
    owner = _household("DMS Verlauf")
    foreign = _household("DMS fremder Verlauf")
    viewer = _invite_member(client, owner, owner["X-Household-Id"], "viewer", "history")
    upload = _upload(owner, _pdf(INVOICE_LINES), filename="Unprotokolliert.pdf", doc_type="invoice")
    assert upload.status_code == 201, upload.text
    document = upload.json()["document"]["id"]
    _process()
    url = f"/v1/documents/{document}"
    history_url = f"/v1/documents/history/{document}"
    changed = client.patch(
        url,
        headers=owner,
        json={"title": "Vertraulicher Testtitel", "notes": "Testgeheimnis", "tags": ["Testtag"]},
    )
    assert changed.status_code == 200, changed.text
    filed = client.post(
        "/v1/documents/review", headers=owner, json={"document_ids": [document], "state": "filed"}
    )
    assert filed.status_code == 200, filed.text
    contract = _contract(owner)
    link = client.post(
        f"{url}/links", headers=owner, json={"entity_type": "contract", "entity_id": contract}
    )
    assert link.status_code == 201, link.text
    assert client.delete(f"{url}/links/{link.json()['id']}", headers=owner).status_code == 204
    collection = client.post(
        "/v1/documents/collections", headers=owner, json={"name": "Testakte", "kind": "manual"}
    )
    assert collection.status_code == 201, collection.text
    membership = f"/v1/documents/collections/{collection.json()['id']}/documents/{document}"
    assert client.put(membership, headers=owner).status_code == 204
    assert client.delete(membership, headers=owner).status_code == 204
    reminder = client.post(
        "/v1/documents/reminders",
        headers=owner,
        json={"document_id": document, "title": "Testnotiz", "due_on": "2026-12-12"},
    )
    assert reminder.status_code == 201, reminder.text
    done = client.patch(
        f"/v1/documents/reminders/{reminder.json()['id']}",
        headers=owner,
        json={"status": "done", "expected_updated_at": reminder.json()["updated_at"]},
    )
    assert done.status_code == 200, done.text
    history = client.get(history_url, headers=viewer, params={"limit": 100})
    assert history.status_code == 200, history.text
    items = history.json()["items"]
    names = {item["event"] for item in items}
    assert {
        "document_created",
        "document_updated",
        "link_added",
        "link_removed",
        "collection_added",
        "collection_removed",
        "reminder_created",
        "reminder_updated",
    } <= names
    own = str(_user_id_from_token(owner["Authorization"].removeprefix("Bearer ")))
    changed = next(item for item in items if "notes" in item["facts"]["fields"])
    assert changed["actor_user_id"] == own
    assert any(item["facts"]["status_after"] == "ready" for item in items)
    assert any(item["facts"]["filed_after"] is True for item in items)
    payload = json.dumps(items)
    for private in (
        "Testgeheimnis",
        "Vertraulicher Testtitel",
        "Testtag",
        "Unprotokolliert.pdf",
        "Testnotiz",
        INVOICE_LINES[0],
    ):
        assert private not in payload
    assert client.get(history_url, headers=foreign).status_code == 404
    first = client.get(history_url, params={"limit": 2}, headers=owner).json()
    second = client.get(history_url, params={"limit": 2, "offset": 2}, headers=owner).json()
    assert first["total"] >= 8 and not {item["id"] for item in first["items"]} & {
        item["id"] for item in second["items"]
    }
    assert _sql(
            "select has_table_privilege('authenticated','household_document_history','INSERT'), "
            "has_table_privilege('authenticated','household_document_history','UPDATE'), "
            "has_table_privilege('authenticated','household_document_history','DELETE')"
    )[0] == (False, False, False)
    assert client.delete(url, headers=owner).status_code == 204
    assert client.get(history_url, headers=owner).status_code == 404
    assert (
        _sql(
            "select count(*) from household_document_history "
            "where document_id=%s and event='document_deleted'",
            document,
        )[0][0]
        == 1
    )
