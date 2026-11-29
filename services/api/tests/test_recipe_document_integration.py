"""Reviewed recipe import keeps one original and one bidirectional DMS relationship."""

from tests.test_household_documents import (
    _household,
    _pdf,
    _process,
    _upload,
    client,
    storage_root,  # noqa: F401 - isolated storage fixture for each integration test
)


def test_reviewed_recipe_import_links_original_atomically() -> None:
    headers, foreign = _household(), _household()
    uploaded = _upload(
        headers,
        _pdf(["Rezept: Linsensuppe", "4 Portionen", "200 g Linsen", "Salz", "Linsen kochen."]),
        filename="Rezept.pdf",
    )
    assert uploaded.status_code == 201, uploaded.text
    document_id = uploaded.json()["document"]["id"]
    reviewed = {
        "document_id": document_id,
        "name": "Linsensuppe aus Rezept",
        "servings": 4,
        "preparation": "Linsen kochen.",
        "ingredients": [
            {"name": "Linsen", "quantity": "200", "unit": "g"},
            {"name": "Salz", "quantity": None, "unit": None},
        ],
    }

    assert (
        client.post("/v1/dishes/from-document", json=reviewed, headers=foreign).status_code == 404
    )
    assert (
        client.post("/v1/dishes/from-document", json=reviewed, headers=headers).status_code == 409
    )
    _process()

    imported = client.post("/v1/dishes/from-document", json=reviewed, headers=headers)
    assert imported.status_code == 201, imported.text
    dish = imported.json()
    dish_id = dish["id"]
    assert dish["note"] == reviewed["preparation"]  # canonical source lives in DMS, not free text
    assert dish["default_servings"] == 4
    ingredients = client.get(f"/v1/dishes/{dish_id}/ingredients", headers=headers)
    assert ingredients.status_code == 200, ingredients.text
    assert [(item["name"], item["quantity"]) for item in ingredients.json()] == [
        ("Linsen", "200.00"),
        ("Salz", None),
    ]

    linked = client.get(
        "/v1/documents", params={"entity_type": "dish", "entity_id": dish_id}, headers=headers
    )
    assert linked.status_code == 200, linked.text
    assert [item["id"] for item in linked.json()["items"]] == [document_id]
    duplicate = client.post("/v1/dishes/from-document", json=reviewed, headers=headers)
    assert duplicate.status_code == 409, duplicate.text
    detail = client.get(f"/v1/documents/{document_id}", headers=headers)
    assert detail.status_code == 200, detail.text
    assert [
        (link["entity_type"], link["entity_id"], link["role"]) for link in detail.json()["links"]
    ] == [
        ("dish", dish_id, "source"),
    ]

    assert client.delete(f"/v1/dishes/{dish_id}", headers=headers).status_code == 204
    original = client.get(f"/v1/documents/{document_id}", headers=headers)
    assert original.status_code == 200
    assert original.json()["links"] == []
