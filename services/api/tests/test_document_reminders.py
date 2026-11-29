"""DB/API: DMS-Fundstellen bleiben Vorschlaege bis zur Bestaetigung, mit RLS."""

from tests.test_household_documents import (
    _household,
    _pdf,
    _process,
    _upload,
    client,
    storage_root,  # noqa: F401 - autouse-Ablagefixitur
)
from tests.test_household_isolation import _invite_member

PATH = "/v1/documents/reminders"


def test_reminder_lifecycle_household_isolation_and_no_implicit_writes() -> None:
    owner = _household("DMS Erinnerungen")
    viewer = _invite_member(client, owner, owner["X-Household-Id"], "viewer", "dms-reminders")
    foreign = _household("Andere Erinnerungen")
    upload = _upload(
        owner,
        _pdf(
            [
                "Zahlbar bis: 12.06.2026",
                "Garantie bis 31.12.2027",
                "Rechnungsdatum: 01.06.2026",
            ]
        ),
        filename="Erinnerungen.pdf",
        doc_type="invoice",
    )
    assert upload.status_code == 201, upload.text
    document = upload.json()["document"]["id"]
    _process()
    url = f"{PATH}/proposals/{document}"
    suggestions = client.get(url, headers=owner)
    assert suggestions.status_code == 200, suggestions.text
    items = suggestions.json()["items"]
    assert {item["kind"] for item in items} == {"payment", "warranty"}
    assert all(item["source_page"] == 1 for item in items)
    assert client.get(url, headers=foreign).status_code == 404
    assert client.get(PATH, headers=owner).json()["total"] == 0
    payment = next(item for item in items if item["kind"] == "payment")
    payload = {"document_id": document, "proposal_key": payment["key"]}
    assert client.post(f"{PATH}/confirm", headers=viewer, json=payload).status_code == 403
    assert client.post(f"{PATH}/confirm", headers=foreign, json=payload).status_code == 404
    forged = client.post(
        f"{PATH}/confirm", headers=owner, json={**payload, "proposal_key": "a" * 64}
    )
    assert forged.status_code == 409
    response = client.post(f"{PATH}/confirm", headers=owner, json=payload)
    assert response.status_code == 200, response.text
    reminder = response.json()
    assert reminder["source"] == "ocr" and reminder["due_on"] == "2026-06-12"
    assert payment["key"] not in [
        item["key"] for item in client.get(url, headers=owner).json()["items"]
    ]
    assert (
        client.post(f"{PATH}/confirm", headers=owner, json=payload).json()["id"] == reminder["id"]
    )
    assert client.get(PATH, headers=foreign).json()["total"] == 0
    assert client.get(PATH, params={"document_id": document}, headers=foreign).status_code == 404
    assert client.get(PATH, headers=viewer).json()["total"] == 1
    manual = client.post(
        PATH,
        headers=owner,
        json={
            "document_id": document,
            "title": "Garantie prüfen",
            "kind": "warranty",
            "due_on": "2027-12-31",
        },
    )
    assert manual.status_code == 201, manual.text
    filtered = client.get(
        PATH, headers=owner, params={"status": "open", "until": "2026-06-30"}
    ).json()
    assert filtered["total"] == 1 and filtered["items"][0]["id"] == reminder["id"]
    update = {"status": "done", "expected_updated_at": reminder["updated_at"]}
    assert client.patch(f"{PATH}/{reminder['id']}", headers=viewer, json=update).status_code == 403
    assert client.patch(f"{PATH}/{reminder['id']}", headers=foreign, json=update).status_code == 404
    done = client.patch(f"{PATH}/{reminder['id']}", headers=owner, json=update)
    assert done.status_code == 200 and done.json()["status"] == "done"
    assert client.patch(f"{PATH}/{reminder['id']}", headers=owner, json=update).status_code == 409
    assert client.get(PATH, headers=owner, params={"status": "open"}).json()["total"] == 1
    # Original and linkage survive status changes; only whole-document deletion cascades.
    assert client.get(f"/v1/documents/{document}", headers=owner).status_code == 200
