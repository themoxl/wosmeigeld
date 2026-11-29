"""API/DB: Wissensquelle in einer Akte, Wiederverwendung und Haushaltstrennung."""

from tests.test_household_documents import (
    _household,
    _process,
    client,
    storage_root,  # noqa: F401 - importierte autouse-Ablagefixture
)
from tests.test_household_isolation import _invite_member


def test_knowledge_source_is_indexed_once_and_keeps_manual_collection_scope() -> None:
    owner = _household()
    viewer = _invite_member(client, owner, owner["X-Household-Id"], "viewer", "knowledge")
    foreign = _household()
    collection = client.post(
        "/v1/documents/collections",
        headers=owner,
        json={"name": "Förderwissen", "kind": "manual"},
    )
    assert collection.status_code == 201, collection.text
    collection_id = collection.json()["id"]
    payload = {
        "title": "Gespeicherte Förderbedingungen",
        "text": "Konditionen\nDer Fördermittelantrag darf erst nach Prüfung der Maßnahme erfolgen.",
        "source_url": "https://example.invalid/foerderung",
        "source_date": "2026-10-01",
        "collection_id": collection_id,
    }
    path = "/v1/documents/knowledge"
    assert client.post(path, headers=viewer, json=payload).status_code == 403
    assert client.post(path, headers=foreign, json=payload).status_code == 404
    first = client.post(path, headers=owner, json=payload)
    assert first.status_code == 201, first.text
    saved = first.json()
    assert saved["document"]["document_date"] == "2026-10-01"
    assert not saved["reused"]
    document_id = saved["document"]["id"]
    assert "https://example.invalid/foerderung" in saved["document"]["notes"]

    repeat = client.post(path, headers=owner, json=payload)
    assert repeat.status_code == 201 and repeat.json()["reused"]
    assert repeat.json()["document"]["id"] == document_id
    _process()
    results = client.get(
        "/v1/documents",
        headers=owner,
        params={"q": "Fördermittelantrag", "collection_id": collection_id},
    )
    assert results.status_code == 200
    assert [item["id"] for item in results.json()["items"]] == [document_id]
    content = client.get(f"/v1/documents/{document_id}/pages/1/text", headers=owner)
    assert content.status_code == 200 and "Fördermittelantrag" in content.json()["text"]
    assert client.get(f"/v1/documents/{document_id}", headers=foreign).status_code == 404
    assert client.get("/v1/documents", headers=foreign).json()["total"] == 0
