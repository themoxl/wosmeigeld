"""Ein DMS fuer alle Belege: DMS-Dokumente als Erstattungsbelege.

Gegen die echte Datenbank, mit Worker ueber den Stub-Broker
(test_household_documents.py). Geprueft wird der ganze Weg: Upload ins DMS,
Erkennung im Worker, Uebernahme in Erstattungen, Upload aus Erstattungen ins
DMS, Rechte fuer Mitglieder ohne Gesundheitsfreigabe, der Schutz vor Thea und
das Nachholen fuer Dokumente, die vor der Erkennung gelesen wurden.
Alle Belegtexte sind erfunden.
"""

import asyncio
import uuid
from pathlib import Path
from typing import Any

import pytest

from app.assistant.tools.base import read_only_session
from app.core.db import get_session_factory
from app.services import household_document_queries as queries
from tests.test_household_documents import (  # noqa: F401 - storage_root ist autouse
    Headers,
    _household,
    _pdf,
    _process,
    _sql,
    _upload,
    client,
    storage_root,
)
from tests.test_household_isolation import _invite_member, _user_id_from_token

BENEFIT_LINES = [
    "Musterkasse Krankenversicherung AG",
    "Leistungsabrechnung",
    "Datum 03.02.2026",
    "Testperson Beispiel, geb. 12.04.1980",
    "01 Ambulante Behandlung TARIF1 120,00 120,00 96,00 2026",
    "Summe der Rechnungsbetraege / Erstattung 120,00 96,00",
    "Auszahlungsbetrag 96,00",
]
CONTRACT_LETTER_LINES = [
    "Musterkasse Krankenversicherung AG",
    "Beitragsanpassung zum 01.01.2027",
    "Sehr geehrte Damen und Herren,",
    "zum 01.01.2027 aendern sich Ihre Beitraege.",
]
BODY_ONLY_LINES = [
    "Musterkasse",
    "Seite 2 von 2",
    "Krankenversicherung, versicherte Person Testperson Beispiel",
    "Auszahlungsbetrag 45,00",
]


def _person(headers: Headers, name: str = "Testperson Beispiel") -> str:
    response = client.post(
        "/v1/reimbursements/people", json={"display_name": name}, headers=headers
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def _state(document_id: str) -> dict[str, Any]:
    row = _sql(
        "select health_person_id, health_detection, filed_at, status "
        "from household_documents where id = %s",
        document_id,
    )[0]
    return {
        "person": str(row[0]) if row[0] else None,
        "detection": row[1] or {},
        "filed": row[2] is not None,
        "status": row[3],
    }


def _facets(document_id: str) -> list[tuple[Any, ...]]:
    return _sql(
        "select id, insured_person_id, created_by from reimbursement_documents "
        "where household_document_id = %s",
        document_id,
    )


def _upload_processed(headers: Headers, lines: list[str], filename: str) -> str:
    response = _upload(headers, _pdf(lines), filename=filename)
    assert response.status_code == 201, response.text
    _process()
    return str(response.json()["document"]["id"])


def test_benefit_statement_in_dms_becomes_reimbursement_document() -> None:
    owner = _household()
    person = _person(owner)
    document_id = _upload_processed(owner, BENEFIT_LINES, "Scan.pdf")

    state = _state(document_id)
    assert state["status"] == "ready"
    assert state["person"] == person
    assert state["detection"]["outcome"] == "adopted"
    assert state["detection"]["document_type"] == "benefit_statement"
    assert state["filed"], "zugeordnete Belege liegen nicht mehr im Eingang"
    facets = _facets(document_id)
    assert len(facets) == 1 and str(facets[0][1]) == person

    listed = client.get(
        "/v1/reimbursements/documents", params={"person_id": person}, headers=owner
    ).json()
    assert [item["household_document_id"] for item in listed] == [document_id]
    task = _sql(
        "select input->>'document_id' from ai_tasks where household_id = %s "
        "and task_type = 'health_document_extraction'",
        owner["X-Household-Id"],
    )
    assert task == [(str(facets[0][0]),)]
    # Gesundheitsbelege gehen nicht an das Vertragsfeld-Modell.
    extraction = _sql(
        "select status, reason from household_document_extractions where document_id = %s",
        document_id,
    )
    assert extraction == [("skipped", "health_document")]

    detail = client.get(f"/v1/documents/{document_id}", headers=owner).json()
    assert detail["health_person_id"] == person
    assert detail["reimbursement_document_id"] == str(facets[0][0])
    assert detail["can_edit"] is True


def test_contract_letter_stays_general_document() -> None:
    owner = _household()
    _person(owner)
    document_id = _upload_processed(owner, CONTRACT_LETTER_LINES, "Brief.pdf")
    state = _state(document_id)
    assert state["person"] is None
    assert state["detection"]["outcome"] == "not_health"
    assert _facets(document_id) == []


def test_reimbursement_upload_lands_in_dms_and_release_keeps_it_private() -> None:
    owner = _household()
    person = _person(owner)
    response = client.post(
        "/v1/reimbursements/documents",
        data={"person_id": person},
        files={"file": ("Rechnung.pdf", _pdf(BENEFIT_LINES), "application/pdf")},
        headers=owner,
    )
    assert response.status_code == 201, response.text
    facet = response.json()["document"]
    document_id = facet["household_document_id"]
    assert document_id is not None
    state = _state(document_id)
    assert state["person"] == person and state["filed"]
    assert state["detection"]["outcome"] == "uploaded"

    # Der DMS-Lauf liest Seiten und Suche, erkennt aber nichts neu.
    _process()
    assert _state(document_id)["detection"]["outcome"] == "uploaded"
    health = client.get("/v1/documents", params={"area": "health"}, headers=owner).json()
    assert [item["id"] for item in health["items"]] == [document_id]
    general = client.get("/v1/documents", params={"area": "general"}, headers=owner).json()
    assert general["items"] == []

    # Aus Erstattungen entfernen: Datei und Marker bleiben im DMS.
    removed = client.delete(f"/v1/reimbursements/documents/{facet['id']}", headers=owner)
    assert removed.status_code == 204, removed.text
    state = _state(document_id)
    assert state["person"] == person
    assert state["detection"]["outcome"] == "released"
    assert _facets(document_id) == []
    download = client.get(f"/v1/documents/{document_id}/download", headers=owner)
    assert download.status_code == 200

    # Das Nachholen uebernimmt einen entfernten Beleg nie wieder.
    from worker.household_documents.orchestrator import detect_health_backlog

    asyncio.run(detect_health_backlog())
    assert _facets(document_id) == []


def test_same_file_already_in_dms_is_reused() -> None:
    owner = _household()
    person = _person(owner)
    content = _pdf(BODY_ONLY_LINES)
    first = _upload(owner, content, filename="Seite2.pdf").json()["document"]
    _process()
    response = client.post(
        "/v1/reimbursements/documents",
        data={"person_id": person},
        files={"file": ("Seite2.pdf", content, "application/pdf")},
        headers=owner,
    )
    assert response.status_code == 201, response.text
    assert response.json()["document"]["household_document_id"] == first["id"]
    count = _sql(
        "select count(*) from household_documents where household_id = %s",
        owner["X-Household-Id"],
    )
    assert count == [(1,)]
    assert _state(first["id"])["person"] == person


def test_member_without_health_grant_does_not_see_health_documents() -> None:
    owner = _household()
    _person(owner)
    editor = _invite_member(client, owner, owner["X-Household-Id"], "editor", "health-dms")
    document_id = _upload_processed(owner, BENEFIT_LINES, "Scan.pdf")
    assert _state(document_id)["detection"]["outcome"] == "adopted"

    listing = client.get("/v1/documents", headers=editor).json()
    assert listing["total"] == 0
    for path in (
        f"/v1/documents/{document_id}",
        f"/v1/documents/{document_id}/download",
        f"/v1/documents/{document_id}/pages/1/text",
    ):
        assert client.get(path, headers=editor).status_code == 404, path
    assert client.get("/v1/documents/summary", headers=editor).json()["total"] == 0
    assert client.delete(f"/v1/documents/{document_id}", headers=editor).status_code == 404
    hits = client.get("/v1/search", params={"q": "Leistungsabrechnung"}, headers=owner)
    if hits.status_code == 200:
        # Die globale Suche zeigt nur allgemeine Dokumente - auch dem Owner.
        assert document_id not in hits.text


def test_uploader_without_grant_gets_suggestion_and_owner_assigns() -> None:
    owner = _household()
    person = _person(owner)
    editor = _invite_member(client, owner, owner["X-Household-Id"], "editor", "health-up")
    document_id = _upload_processed(editor, BENEFIT_LINES, "Scan.pdf")
    state = _state(document_id)
    assert state["person"] is None
    assert state["detection"]["outcome"] == "suggested"
    assert state["detection"]["reason"] == "uploader_cannot_manage"
    assert _facets(document_id) == []

    suggestion = client.get(
        f"/v1/documents/{document_id}/filing-suggestions", headers=owner
    ).json()["health_person"]
    assert suggestion["person_id"] == person
    assert client.get("/v1/documents/summary", headers=owner).json()["health_suggested"] == 1

    # Das Mitglied ohne Freigabe sieht die Person nicht und kann nicht zuordnen.
    denied = client.put(
        f"/v1/documents/{document_id}/health-person", json={"person_id": person}, headers=editor
    )
    assert denied.status_code == 404, denied.text
    assert denied.json()["detail"] == "insured_person_not_found"
    assigned = client.put(
        f"/v1/documents/{document_id}/health-person", json={"person_id": person}, headers=owner
    )
    assert assigned.status_code == 200, assigned.text
    assert assigned.json()["health_person_id"] == person
    assert len(_facets(document_id)) == 1
    assert client.get(f"/v1/documents/{document_id}", headers=editor).status_code == 404


def test_dismiss_suggestion_and_unassign_rules() -> None:
    owner = _household()
    person = _person(owner)
    editor = _invite_member(client, owner, owner["X-Household-Id"], "editor", "health-dis")
    suggested = _upload_processed(editor, BENEFIT_LINES, "Scan.pdf")
    dismissed = client.delete(f"/v1/documents/{suggested}/health-suggestion", headers=owner)
    assert dismissed.status_code == 200, dismissed.text
    assert _state(suggested)["detection"]["outcome"] == "dismissed"
    again = client.delete(f"/v1/documents/{suggested}/health-suggestion", headers=owner)
    assert again.status_code == 409

    adopted = _upload_processed(owner, BENEFIT_LINES + ["Zweite Fassung"], "Scan2.pdf")
    assert _state(adopted)["person"] == person
    blocked = client.delete(f"/v1/documents/{adopted}/health-person", headers=owner)
    assert blocked.status_code == 409
    assert blocked.json()["detail"] == "household_document_in_reimbursements"
    facet_id = str(_facets(adopted)[0][0])
    assert client.delete(
        f"/v1/reimbursements/documents/{facet_id}", headers=owner
    ).status_code == 204
    freed = client.delete(f"/v1/documents/{adopted}/health-person", headers=owner)
    assert freed.status_code == 200, freed.text
    assert freed.json()["health_person_id"] is None
    assert _state(adopted)["detection"]["outcome"] == "dismissed"


async def test_thea_reads_health_documents_only_as_far_as_rls_allows() -> None:
    owner = _household()
    person = _person(owner)
    editor = _invite_member(client, owner, owner["X-Household-Id"], "editor", "health-thea")
    other = _invite_member(client, owner, owner["X-Household-Id"], "editor", "health-thea-2")
    adopted = _upload(owner, _pdf(BENEFIT_LINES), filename="A.pdf").json()["document"]["id"]
    suggested = _upload(editor, _pdf(BODY_ONLY_LINES), filename="B.pdf").json()["document"]["id"]
    general = _upload(owner, _pdf(CONTRACT_LETTER_LINES), filename="C.pdf").json()["document"]["id"]
    await asyncio.to_thread(_process)
    assert (await asyncio.to_thread(_state, adopted))["person"] == person
    assert (await asyncio.to_thread(_state, suggested))["detection"]["outcome"] == "suggested"

    household_id = uuid.UUID(owner["X-Household-Id"])

    async def visible(headers: dict[str, str]) -> set[str]:
        token = headers["Authorization"].removeprefix("Bearer ")
        async with read_only_session(
            get_session_factory(),
            household_id=household_id,
            user_id=uuid.UUID(_user_id_from_token(token)),
            timeout_ms=5000,
        ) as session:
            listing = await queries.list_documents(session, household_id)
            found = {str(item.id) for item in listing.items}
            for document_id in (adopted, suggested, general):
                if document_id in found:
                    await queries.get_document_text(session, household_id, uuid.UUID(document_id))
                else:
                    with pytest.raises(Exception):  # noqa: B017 - 404 aus not_found()
                        await queries.get_document_text(
                            session, household_id, uuid.UUID(document_id)
                        )
            return found

    # Owner: alles. Hochladender: eigener offener Vorschlag, kein fremder
    # Gesundheitsbeleg. Mitglied ohne Freigabe: nur Allgemeines.
    assert await visible(owner) == {adopted, suggested, general}
    assert await visible(editor) == {suggested, general}
    assert await visible(other) == {general}


def test_backlog_adopts_documents_read_before_detection() -> None:
    owner = _household()
    person = _person(owner)
    document_id = _upload_processed(owner, BENEFIT_LINES, "Altbestand.pdf")
    # Zustand vor dem Update: gelesen, aber nie geprueft.
    _sql("delete from reimbursement_documents where household_document_id = %s", document_id)
    _sql(
        "update household_documents set health_person_id = null, health_detection = null, "
        "filed_at = null where id = %s",
        document_id,
    )
    _sql("delete from ai_tasks where household_id = %s", owner["X-Household-Id"])

    from worker.household_documents.orchestrator import detect_health_backlog

    woken = asyncio.run(detect_health_backlog())
    assert uuid.UUID(owner["X-Household-Id"]) in woken
    state = _state(document_id)
    assert state["person"] == person and state["detection"]["outcome"] == "adopted"
    assert len(_facets(document_id)) == 1


def _akte(headers: Headers, name: str, **extra: Any) -> str:
    response = client.post(
        "/v1/documents/collections",
        json={"name": name, "kind": "manual", **extra},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def _stored_files(root: Path) -> list[Path]:
    return [path for path in root.rglob("*") if path.is_file()] if root.exists() else []


def test_reimbursement_upload_files_into_akte_or_stores_nothing(storage_root: Path) -> None:  # noqa: F811
    owner = _household()
    person = _person(owner)
    other = _person(owner, "Zweite Person Beispiel")
    private = _akte(owner, "Belege Testperson", health_person_id=person)
    foreign = _akte(owner, "Belege Zweite Person", health_person_id=other)
    general = _akte(owner, "Erstattungen")
    smart = client.post(
        "/v1/documents/collections",
        json={"name": "Alles Musterkasse", "kind": "smart", "query": "Musterkasse"},
        headers=owner,
    ).json()["id"]

    def upload(collection_id: str, lines: list[str]) -> Any:
        return client.post(
            "/v1/reimbursements/documents",
            data={"person_id": person, "collection_id": collection_id},
            files={"file": ("Rechnung.pdf", _pdf(lines), "application/pdf")},
            headers=owner,
        )

    def members(collection_id: str) -> list[tuple[Any, ...]]:
        return _sql(
            "select document_id::text, origin from household_document_collection_members "
            "where collection_id = %s",
            collection_id,
        )

    first = upload(private, BENEFIT_LINES)
    assert first.status_code == 201, first.text
    first_id = first.json()["document"]["household_document_id"]
    assert members(private) == [(first_id, "user")]
    second = upload(general, [*BENEFIT_LINES, "Rechnungsnummer 2"])
    assert second.status_code == 201, second.text
    assert members(general) == [(second.json()["document"]["household_document_id"], "user")]

    # Fremde private, intelligente und unbekannte Akten lehnen vor dem Ablegen ab.
    files_before = _stored_files(storage_root)
    count_sql = "select count(*) from household_documents where household_id = %s"
    documents_before = _sql(count_sql, owner["X-Household-Id"])
    rejected = {
        foreign: (409, "collection_scope_mismatch"),
        smart: (422, "household_document_collection_smart_membership"),
        str(uuid.uuid4()): (404, None),
    }
    for collection_id, (code, detail) in rejected.items():
        response = upload(collection_id, [*BENEFIT_LINES, f"Abgelehnt {collection_id}"])
        assert response.status_code == code, response.text
        if detail is not None:
            assert response.json()["detail"] == detail
    assert _sql(count_sql, owner["X-Household-Id"]) == documents_before
    assert _stored_files(storage_root) == files_before
    assert members(foreign) == []
