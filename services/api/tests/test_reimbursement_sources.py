"""Quellakten fuer Erstattungen und Umzug des Erstattungs-Altbestands.

Synthetische PDFs und Personen, keine echten Belege. Erkennung und Umzug
laufen wie im Worker ohne RLS.
"""

from __future__ import annotations

import asyncio
import hashlib
import uuid
from pathlib import Path
from typing import Any

import pytest
from worker.household_documents.health_bridge import detect_backlog
from worker.household_documents.health_detection import PersonRef, detect_health_document
from worker.household_documents.legacy_migration import ROOT_NAME, migrate

from app.core.config import get_settings
from app.core.db import get_session_factory
from tests.test_health_dms_bridge import CONTRACT_LETTER_LINES, _person, _state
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

NEUTRAL = [
    "Praxis am Markt",
    "Termin am 14.03.2026 um 10:30 Uhr",
    "Bitte bringen Sie Ihre Unterlagen mit.",
]


def test_designation_makes_a_health_document_unless_contract_post() -> None:
    person = PersonRef(uuid.uuid4(), "Testperson Beispiel", None)
    page = ["\n".join(NEUTRAL)]
    letter_page = ["\n".join(CONTRACT_LETTER_LINES)]
    plain = detect_health_document(page, persons=[person])
    assert not plain.is_health
    designated = detect_health_document(page, persons=[person], designated=True)
    assert designated.is_health and designated.certain
    assert designated.person_id == person.id and "designated" in designated.signals
    letter = detect_health_document(letter_page, persons=[person], designated=True)
    assert not letter.is_health and letter.reason == "contract_letter"
    typed = detect_health_document(
        page, persons=[person], designated=True, user_doc_type="utility_bill"
    )
    assert not typed.is_health
    other = PersonRef(uuid.uuid4(), "Zweite Person", None)
    ambiguous = detect_health_document(page, persons=[person, other], designated=True)
    assert ambiguous.is_health and not ambiguous.certain
    assert ambiguous.reason == "person_ambiguous"


def _source(headers: Headers, name: str = "Belege") -> str:
    created = client.post(
        "/v1/documents/collections", json={"name": name, "kind": "manual"}, headers=headers
    )
    assert created.status_code == 201, created.text
    collection_id = str(created.json()["id"])
    marked = client.put(
        "/v1/documents/collections/reimbursement-sources",
        json={"collection_ids": [collection_id]},
        headers=headers,
    )
    assert marked.status_code == 200, marked.text
    return collection_id


def _backlog() -> set[uuid.UUID]:
    async def run() -> set[uuid.UUID]:
        async with get_session_factory()() as session:
            return await detect_backlog(session)

    return asyncio.run(run())


def _facet(document_id: str) -> str:
    rows = _sql(
        "select id from reimbursement_documents where household_document_id = %s", document_id
    )
    assert len(rows) == 1, rows
    return str(rows[0][0])


def test_upload_into_source_folder_is_adopted() -> None:
    owner = _household()
    person = _person(owner)
    source = _source(owner)
    response = _upload(owner, _pdf(NEUTRAL), filename="praxis.pdf", collection_id=source)
    assert response.status_code == 201, response.text
    document_id = str(response.json()["document"]["id"])
    letter = _upload(
        owner, _pdf(CONTRACT_LETTER_LINES), filename="beitrag.pdf", collection_id=source
    )
    letter_id = str(letter.json()["document"]["id"])
    _process()

    state = _state(document_id)
    assert state["person"] == person
    assert state["detection"]["outcome"] == "adopted"
    assert state["detection"]["designated"] is True
    _facet(document_id)
    assert _state(letter_id)["detection"]["outcome"] == "not_health"


def test_moving_into_source_rechecks_once_and_release_takes_it_out() -> None:
    owner = _household()
    person = _person(owner)
    source = _source(owner)
    response = _upload(owner, _pdf(NEUTRAL), filename="praxis.pdf")
    document_id = str(response.json()["document"]["id"])
    _process()
    assert _state(document_id)["detection"]["outcome"] == "not_health"

    added = client.put(
        f"/v1/documents/collections/{source}/documents/{document_id}", headers=owner
    )
    assert added.status_code == 204, added.text
    _backlog()
    state = _state(document_id)
    assert state["person"] == person and state["detection"]["outcome"] == "adopted"
    assert state["detection"]["designated"] is True

    released = client.delete(f"/v1/reimbursements/documents/{_facet(document_id)}", headers=owner)
    assert released.status_code == 204, released.text
    assert _state(document_id)["detection"]["outcome"] == "released"
    members = _sql(
        "select count(*) from household_document_collection_members where document_id = %s",
        document_id,
    )
    assert members == [(0,)], "aus Erstattungen genommen heisst auch: raus aus der Quellakte"
    _backlog()
    assert _state(document_id)["detection"]["outcome"] == "released"


def test_ai_filing_into_source_does_not_designate() -> None:
    owner = _household()
    _person(owner)
    source = _source(owner)
    response = _upload(owner, _pdf(NEUTRAL), filename="praxis.pdf")
    document_id = str(response.json()["document"]["id"])
    _process()
    _sql(
        "insert into household_document_collection_members "
        "(household_id, collection_id, document_id, origin) values (%s, %s, %s, 'ai')",
        owner["X-Household-Id"],
        source,
        document_id,
    )
    _backlog()
    assert _state(document_id)["detection"]["outcome"] == "not_health"


# ---------------------------------------------------------------- Altbestand


@pytest.fixture
def health_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "health-documents"
    monkeypatch.setattr(get_settings(), "health_documents_local_path", str(root))
    return root


def _legacy_facet(
    household: str, person: str, content: bytes, root: Path, filename: str = "beleg.pdf"
) -> str:
    facet_id = str(uuid.uuid4())
    object_key = f"households/{household}/{facet_id}.pdf"
    target = root / object_key
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    _sql(
        "insert into reimbursement_documents (id, household_id, insured_person_id, "
        "document_type, original_filename, object_key, sha256, mime_type, size_bytes, "
        "page_count, processing_status) values (%s, %s, %s, 'invoice', %s, %s, %s, "
        "'application/pdf', %s, 1, 'confirmed')",
        facet_id,
        household,
        person,
        filename,
        object_key,
        hashlib.sha256(content).hexdigest(),
        len(content),
    )
    return facet_id


def _migrate() -> Any:
    async def run() -> Any:
        async with get_session_factory()() as session:
            return await migrate(session)

    return asyncio.run(run())


def test_legacy_files_and_folders_move_into_akten_with_same_ids(health_root: Path) -> None:
    owner = _household()
    household = owner["X-Household-Id"]
    person = _person(owner)
    content = _pdf(["Zahnarztpraxis Beispiel", "Rechnung vom 02.01.2026", "Betrag 120,00"])
    facet = _legacy_facet(household, person, content, health_root)
    manual_id, smart_id = str(uuid.uuid4()), str(uuid.uuid4())
    _sql(
        "insert into reimbursement_document_folders (id, household_id, insured_person_id, "
        "name, kind, payer_name) values (%s, %s, %s, 'Zahnarzt', 'manual', null), "
        "(%s, %s, %s, 'Musterkasse', 'smart', 'Musterkasse')",
        manual_id, household, person, smart_id, household, person,
    )
    _sql(
        "insert into reimbursement_document_folder_members (household_id, insured_person_id, "
        "folder_id, document_id) values (%s, %s, %s, %s)",
        household, person, manual_id, facet,
    )

    result = _migrate()
    assert result.files >= 1 and result.folders >= 2
    [(document_id, object_key, marker)] = _sql(
        "select household_document_id::text, object_key, dms_migration "
        "from reimbursement_documents where id = %s",
        facet,
    )
    assert document_id and marker["legacy_key"].endswith(f"{facet}.pdf")
    assert (health_root / marker["legacy_key"]).exists(), "die Altdatei bleibt"
    state = _state(document_id)
    assert state["person"] == person and state["filed"]
    assert state["detection"]["outcome"] == "adopted" and state["detection"]["by"] == "migration"
    assert object_key == _sql(
        "select storage_key from household_documents where id = %s", document_id
    )[0][0]

    tree = {
        str(row[0]): row[1:]
        for row in _sql(
            "select c.id, c.name, c.kind, c.parent_id::text, c.health_person_id::text, "
            "c.reimbursement_source, c.payer_name, c.origin "
            "from household_document_collections c where c.household_id = %s",
            household,
        )
    }
    assert tree[manual_id][:2] == ("Zahnarzt", "manual")
    assert tree[smart_id][:2] == ("Musterkasse", "smart") and tree[smart_id][5] == "Musterkasse"
    person_folder = tree[manual_id][2]
    assert tree[smart_id][2] == person_folder
    assert tree[person_folder][3] == person and tree[person_folder][0] == "Testperson Beispiel"
    root = tree[person_folder][2]
    assert tree[root][0] == ROOT_NAME and tree[root][4] is True and tree[root][3] is None
    assert {row[6] for row in tree.values()} == {"migration"}
    assert _sql(
        "select document_id::text, origin from household_document_collection_members "
        "where collection_id = %s",
        manual_id,
    ) == [(document_id, "migration")]
    assert _sql(
        "select count(*) from reimbursement_document_folders "
        "where household_id = %s and migrated_collection_id = id",
        household,
    ) == [(2,)]

    # Ein zweiter Lauf aendert nichts.
    _migrate()
    assert len(_sql("select id from household_document_collections where household_id = %s",
                    household)) == len(tree)

    # Alte Links mit folder_id fuehren in dieselbe Akte.
    listed = client.get(
        "/v1/reimbursements/documents", params={"collection_id": manual_id}, headers=owner
    )
    assert listed.status_code == 200, listed.text
    assert [item["id"] for item in listed.json()] == [facet]


def test_legacy_file_reuses_the_dms_duplicate(health_root: Path) -> None:
    owner = _household()
    household = owner["X-Household-Id"]
    person = _person(owner)
    content = _pdf(["Apotheke am Platz", "Quittung", "Summe 12,40"])
    uploaded = _upload(owner, content, filename="quittung.pdf")
    dms_id = str(uploaded.json()["document"]["id"])
    _process()
    _sql(
        "update household_documents set health_person_id = %s, health_detection = "
        "jsonb_build_object('v', 1, 'outcome', 'duplicate', 'by', 'worker') where id = %s",
        person,
        dms_id,
    )
    facet = _legacy_facet(household, person, content, health_root)

    result = _migrate()
    assert result.reused >= 1
    assert _sql(
        "select household_document_id::text from reimbursement_documents where id = %s", facet
    ) == [(dms_id,)]
    assert _state(dms_id)["detection"]["outcome"] == "adopted"
    assert _sql(
        "select count(*) from household_documents where household_id = %s", household
    ) == [(1,)]


def test_missing_legacy_file_is_recorded_not_retried(health_root: Path) -> None:
    owner = _household()
    household = owner["X-Household-Id"]
    person = _person(owner)
    facet = _legacy_facet(household, person, b"%PDF-1.4 kaputt", health_root)
    for path in health_root.rglob(f"{facet}.pdf"):
        path.unlink()
    _migrate()
    [(document_id, marker)] = _sql(
        "select household_document_id, dms_migration from reimbursement_documents where id = %s",
        facet,
    )
    assert document_id is None and marker["error"] == "file_missing"
