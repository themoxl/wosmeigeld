"""Datenbankgestützte End-to-End-Prüfung der Ablageregeln."""

from tests.test_household_documents import (
    _household,
    _invite_member,
    _pdf,
    _process,
    _upload,
    client,
    storage_root,  # noqa: F401 - importierte Ablagefixitur
)


def test_confirmed_rule_applies_only_matching_and_selected_documents() -> None:
    headers = _household()
    foreign = _household("Fremde Akten")
    viewer = _invite_member(client, headers, headers["X-Household-Id"], "viewer", "automation")
    collection = client.post(
        "/v1/documents/collections",
        json={"name": "Energiekosten", "kind": "manual"},
        headers=headers,
    )
    assert collection.status_code == 201, collection.text
    collection_id = collection.json()["id"]
    other = client.post(
        "/v1/documents/collections", json={"name": "Andere", "kind": "manual"}, headers=foreign
    ).json()["id"]
    docs = [
        _upload(
            headers,
            _pdf(["Musterstadt Rechnung", "123,00 EUR"]),
            filename="1.pdf",
            doc_type="invoice",
        ).json()["document"],
        _upload(
            headers,
            _pdf(["Musterstadt Rechnung", "456,00 EUR"]),
            filename="2.pdf",
            doc_type="invoice",
        ).json()["document"],
        _upload(
            headers, _pdf(["Anderer Anbieter", "789,00 EUR"]), filename="3.pdf", doc_type="invoice"
        ).json()["document"],
        _upload(
            foreign,
            _pdf(["Musterstadt Rechnung", "987,00 EUR"]),
            filename="f.pdf",
            doc_type="invoice",
        ).json()["document"],
    ]
    _process()
    payload = {
        "name": "Stadtwerke",
        "match_doc_type": "invoice",
        "match_text": "Musterstadt",
        "collection_id": collection_id,
        "add_tags": ["Energie"],
    }
    path = "/v1/documents/automation"
    assert client.post(path, json=payload, headers=viewer).status_code == 403
    assert (
        client.post(path, json={**payload, "collection_id": other}, headers=headers).status_code
        == 404
    )
    response = client.post(path, json=payload, headers=headers)
    assert response.status_code == 201, response.text
    rule = response.json()
    rule_url = f"{path}/{rule['id']}"
    assert client.get(path, headers=foreign).json() == []
    assert client.get(f"{rule_url}/preview", headers=foreign).status_code == 404

    # Regelvorschlag im Posteingang: noch keine Schreiboperation.
    suggestions = client.get(
        f"/v1/documents/{docs[0]['id']}/filing-suggestions", headers=headers
    ).json()
    assert {item["reason"] for item in suggestions["collections"]} >= {"rule"}
    assert "Energie" in suggestions["tags"]

    preview = client.get(f"{rule_url}/preview", headers=viewer)
    assert preview.status_code == 200, preview.text
    found = preview.json()
    assert {doc["id"] for doc in found["documents"]} == {docs[0]["id"], docs[1]["id"]}
    picked = next(doc for doc in found["documents"] if doc["id"] == docs[0]["id"])
    apply_payload = {
        "expected_rule_updated_at": rule["updated_at"],
        "documents": [
            {key: picked[key] for key in ("id", "updated_at", "add_tags", "add_to_collection")}
        ],
    }
    assert client.post(f"{rule_url}/apply", json=apply_payload, headers=viewer).status_code == 403
    applied = client.post(f"{rule_url}/apply", json=apply_payload, headers=headers)
    assert applied.status_code == 200, applied.text
    assert applied.json() == {"document_count": 1, "collection_count": 1, "tags_count": 1}
    assert client.post(f"{rule_url}/apply", json=apply_payload, headers=headers).status_code == 409
    assert client.get(f"/v1/documents/{docs[0]['id']}", headers=headers).json()["tags"] == [
        "Energie"
    ]
    assert client.get(f"/v1/documents/{docs[1]['id']}", headers=headers).json()["tags"] == []
    remaining = client.get(f"{rule_url}/preview", headers=headers).json()["documents"]
    assert [item["id"] for item in remaining] == [docs[1]["id"]]

    # Löschen der Regel löscht weder Zuordnungen noch Originaldokumente.
    assert client.delete(rule_url, headers=headers).status_code == 204
    members = client.get(
        "/v1/documents", params={"collection_id": collection_id}, headers=headers
    ).json()
    assert {item["id"] for item in members["items"]} == {docs[0]["id"]}
