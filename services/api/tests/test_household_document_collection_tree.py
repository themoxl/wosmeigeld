"""Akten als Baum: Pfade, Unterakten in der Liste, Zyklus- und Tiefengrenze,
Loeschen mit und ohne Unterakten sowie private Akten unter RLS.

Gegen die echte Datenbank (test_household_documents.py). Alle Namen und
Belegtexte sind erfunden.
"""

from __future__ import annotations

from typing import Any

from tests.test_household_documents import (  # noqa: F401 - storage_root ist autouse
    Headers,
    _household,
    _pdf,
    _sql,
    _upload,
    client,
    storage_root,
)
from tests.test_household_isolation import _invite_member

COLLECTIONS = "/v1/documents/collections"


def _akte(headers: Headers, name: str, **extra: Any) -> dict[str, Any]:
    response = client.post(
        COLLECTIONS, json={"name": name, "kind": "manual", **extra}, headers=headers
    )
    assert response.status_code == 201, response.text
    return dict(response.json())


def _akten(headers: Headers) -> dict[str, dict[str, Any]]:
    response = client.get(COLLECTIONS, headers=headers)
    assert response.status_code == 200, response.text
    return {item["name"]: item for item in response.json()}


def _person(headers: Headers, name: str) -> str:
    response = client.post(
        "/v1/reimbursements/people", json={"display_name": name}, headers=headers
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def _doc_in(headers: Headers, collection_id: str, text: str) -> str:
    response = _upload(headers, _pdf([text]), filename=f"{text}.pdf", collection_id=collection_id)
    assert response.status_code == 201, response.text
    return str(response.json()["document"]["id"])


def _listed(headers: Headers, **params: Any) -> set[str]:
    response = client.get("/v1/documents", params=params, headers=headers)
    assert response.status_code == 200, response.text
    return {item["id"] for item in response.json()["items"]}


def _parent(collection_id: str) -> str | None:
    rows = _sql(
        "select parent_id::text from household_document_collections where id = %s",
        collection_id,
    )
    return rows[0][0] if rows else None


def test_tree_paths_subfolders_limits_and_delete() -> None:
    owner = _household()
    haus = _akte(owner, "Haus")
    strom = _akte(owner, "Strom", parent_id=haus["id"])
    abschlag = _akte(owner, "Abschläge", parent_id=strom["id"])
    akten = _akten(owner)
    assert akten["Haus"]["child_count"] == 1 and akten["Haus"]["path"] == []
    assert [item["name"] for item in akten["Abschläge"]["path"]] == ["Haus", "Strom"]

    # Zyklus, intelligente Elternakte und Tiefe lehnt die Datenbank ab.
    cycle = client.patch(
        f"{COLLECTIONS}/{haus['id']}", json={"parent_id": abschlag["id"]}, headers=owner
    )
    assert cycle.status_code == 422, cycle.text
    assert cycle.json()["detail"] == "household_document_collection_cycle"
    smart = client.post(
        COLLECTIONS, json={"name": "Alles Strom", "kind": "smart", "query": "Strom"}, headers=owner
    ).json()
    under_smart = client.post(
        COLLECTIONS,
        json={"name": "Darunter", "kind": "manual", "parent_id": smart["id"]},
        headers=owner,
    )
    assert under_smart.status_code == 422, under_smart.text
    assert under_smart.json()["detail"] == "household_document_collection_parent_invalid"
    parent_id = abschlag["id"]
    for level in range(4, 7):
        parent_id = _akte(owner, f"Ebene {level}", parent_id=parent_id)["id"]
    too_deep = client.post(
        COLLECTIONS,
        json={"name": "Ebene 7", "kind": "manual", "parent_id": parent_id},
        headers=owner,
    )
    assert too_deep.status_code == 422, too_deep.text
    assert too_deep.json()["detail"] == "household_document_collection_depth"

    # Eine Akte umfasst ihre Unterakten, ausser include_subfolders=false.
    oben = _doc_in(owner, haus["id"], "Grundsteuerbescheid")
    unten = _doc_in(owner, abschlag["id"], "Abschlagsplan")
    assert _listed(owner, collection_id=haus["id"]) == {oben, unten}
    assert _listed(owner, collection_id=haus["id"], include_subfolders="false") == {oben}

    # Nur diese Akte: die Unterakten ruecken eine Ebene nach oben.
    removed = client.delete(f"{COLLECTIONS}/{strom['id']}", headers=owner)
    assert removed.status_code == 204, removed.text
    assert _parent(abschlag["id"]) == haus["id"]
    assert _listed(owner, collection_id=haus["id"]) == {oben, unten}

    # Samt Unterakten: alles weg, die Dokumente bleiben.
    removed = client.delete(f"{COLLECTIONS}/{haus['id']}?recursive=true", headers=owner)
    assert removed.status_code == 204, removed.text
    assert set(_akten(owner)) == {"Alles Strom"}
    assert {oben, unten} <= _listed(owner)


def test_private_akten_follow_person_rights() -> None:
    owner = _household()
    household_id = owner["X-Household-Id"]
    person = _person(owner, "Testperson Beispiel")
    other = _person(owner, "Zweite Person Beispiel")
    editor = _invite_member(client, owner, household_id, "editor", "akten-baum")

    privat = _akte(owner, "Belege Testperson", health_person_id=person)
    zahnarzt = _akte(owner, "Zahnarzt", parent_id=privat["id"])
    assert zahnarzt["health_person_id"] == person  # erbt die Person
    foreign = client.post(
        COLLECTIONS,
        json={
            "name": "Fremd",
            "kind": "manual",
            "parent_id": privat["id"],
            "health_person_id": other,
        },
        headers=owner,
    )
    assert foreign.status_code == 409, foreign.text
    assert foreign.json()["detail"] == "collection_scope_mismatch"

    allgemein = _akte(owner, "Allgemein")
    unter_allgemein = _akte(
        owner, "Privat unter Allgemein", parent_id=allgemein["id"], health_person_id=person
    )
    assert set(_akten(editor)) == {"Allgemein"}

    # Ein allgemeines Dokument kommt nur mit ausdruecklicher Zuordnung hinein.
    doc = _doc_in(owner, allgemein["id"], "Arztrechnung Muster")
    path = f"{COLLECTIONS}/{zahnarzt['id']}/documents/{doc}"
    refused = client.put(path, headers=owner)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == "collection_scope_mismatch"
    assigned = client.put(path, params={"assign_person": "true"}, headers=owner)
    assert assigned.status_code == 204, assigned.text
    assert _sql("select health_person_id::text from household_documents where id = %s", doc) == [
        (person,)
    ]

    # Die allgemeine Akte zaehlt den Gesundheitsbeleg nur fuer Berechtigte.
    assert _akten(owner)["Allgemein"]["total_count"] == 1
    assert _akten(editor)["Allgemein"]["total_count"] == 0
    assert _listed(editor, collection_id=allgemein["id"]) == set()

    # Der Editor loescht die allgemeine Akte: die unsichtbare private
    # Unterakte bleibt und landet auf der obersten Ebene.
    removed = client.delete(f"{COLLECTIONS}/{allgemein['id']}?recursive=true", headers=editor)
    assert removed.status_code == 204, removed.text
    assert _parent(unter_allgemein["id"]) is None
    assert "Privat unter Allgemein" in _akten(owner)
