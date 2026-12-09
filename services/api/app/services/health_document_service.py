"""Lebenszyklus privater Gesundheitsdokumente und bestaetigter Extraktionen."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import Row, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.schemas.reimbursements import (
    CaseCandidate,
    DocumentCaseLink,
    DocumentCaseLinkResult,
    DocumentCasePreview,
    DocumentExtraction,
    ExtractionConfirmation,
    ExtractionConfirmationResult,
    ReimbursementBulkReprocess,
    ReimbursementCase,
    ReimbursementCaseCreate,
    ReimbursementCaseUpdate,
    ReimbursementDocument,
    ReimbursementDocumentUpload,
)
from app.services import (
    health_document_adoption,
    household_document_service,
    reimbursement_autochain,
    reimbursement_decisions,
    reimbursement_service,
)
from app.services import household_document_collection_service as collections
from app.services.health_document_files import read_original
from app.services.health_document_security import validate_health_document
from app.services.health_document_storage import HealthDocumentStorage

_DOCUMENT_COLUMNS = (
    "id, insured_person_id, case_id, document_type, original_filename, sha256, "
    "mime_type, size_bytes, page_count, processing_status, extraction_confidence, "
    "error_code, error_message, created_at, updated_at, household_document_id, "
    "coalesce((select jsonb_agg(distinct l.case_id) from reimbursement_document_links l "
    "where l.document_id = reimbursement_documents.id), '[]'::jsonb) as linked_case_ids, "
    "coalesce((select jsonb_agg(jsonb_build_object('case_id', l.case_id, "
    "'item_index', nullif(l.item_index, -1))) from reimbursement_document_links l "
    "where l.document_id = reimbursement_documents.id), '[]'::jsonb) as linked_items, "
    "(select hd.title from household_documents hd "
    "where hd.household_id = reimbursement_documents.household_id "
    "and hd.id = reimbursement_documents.household_document_id) as title, "
    # Direkte manuelle Akten des DMS-Dokuments, soweit sichtbar (RLS auf
    # Akten und Mitgliedschaften).
    "coalesce((select jsonb_agg(m.collection_id order by m.collection_id) "
    "from household_document_collection_members m join household_document_collections hc "
    "on hc.id = m.collection_id and hc.household_id = m.household_id "
    "where m.household_id = reimbursement_documents.household_id "
    "and m.document_id = reimbursement_documents.household_document_id), "
    "'[]'::jsonb) as collection_ids"
)
_EXTRACTION_COLUMNS = (
    "id, document_id, extractor_version, schema_version, model_name, status, confidence, "
    "structured_data, field_evidence, validation_warnings, confirmed_data, confirmed_by, "
    "confirmed_at, created_at, previous_confirmed_data"
)


@dataclass(frozen=True)
class AuthorizedDocumentContent:
    document: ReimbursementDocument
    content: bytes


async def _document_row(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> Row[Any] | None:
    return (
        await session.execute(
            text(
                f"select {_DOCUMENT_COLUMNS} from reimbursement_documents "
                "where household_id = :household_id and id = :document_id"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()


async def _require_person(session: AsyncSession, household_id: UUID, person_id: UUID) -> None:
    row = (
        await session.execute(
            text(
                "select id from health_insured_persons where household_id = :household_id "
                "and id = :person_id and is_active"
            ),
            {"household_id": str(household_id), "person_id": str(person_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="insured_person_not_found"
        )


async def list_documents(
    session: AsyncSession,
    household_id: UUID,
    *,
    person_id: UUID | None = None,
    case_id: UUID | None = None,
    document_ids: Sequence[UUID] | None = None,
    collection_id: UUID | None = None,
    include_subfolders: bool = True,
) -> list[ReimbursementDocument]:
    conditions = ["household_id = :household_id"]
    params: dict[str, object] = {"household_id": str(household_id)}
    if collection_id is not None:
        # Eine fremde oder unsichtbare Akte ist ein Fehler, kein Fallback.
        await collections.require_collection(session, household_id, collection_id)
        member = (
            collections.subtree_membership_sql("d")
            if include_subfolders
            else (
                "exists (select 1 from household_document_collections c "
                "where c.household_id = d.household_id and c.id = :collection_id "
                f"and {collections.membership_sql('d', 'c')})"
            )
        )
        conditions.append(
            "exists (select 1 from household_documents d "
            "where d.household_id = reimbursement_documents.household_id "
            f"and d.id = reimbursement_documents.household_document_id and {member})"
        )
        params["collection_id"] = str(collection_id)
    if person_id is not None:
        conditions.append("insured_person_id = :person_id")
        params["person_id"] = str(person_id)
    if document_ids is not None:
        # Interner, engerer Scope (z. B. Mitgliedschaft im privaten Ordner).
        # Eine leere Auswahl bedeutet keine Dokumente, nie ungefiltertes Lesen.
        if not document_ids:
            return []
        conditions.append("id = any(cast(:document_ids as uuid[]))")
        params["document_ids"] = [str(item) for item in document_ids]
    if case_id is not None:
        conditions.append("(case_id = :case_id or exists (select 1 from "
                          "reimbursement_document_links l where l.document_id = "
                          "reimbursement_documents.id and l.case_id = :case_id))")
        params["case_id"] = str(case_id)
    rows = (
        await session.execute(
            text(
                f"select {_DOCUMENT_COLUMNS} from reimbursement_documents where "
                + " and ".join(conditions)
                + " order by created_at desc"
            ),
            params,
        )
    ).all()
    return [ReimbursementDocument(**row._mapping) for row in rows]


async def get_document(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> ReimbursementDocument:
    row = await _document_row(session, household_id, document_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="health_document_not_found"
        )
    return ReimbursementDocument(**row._mapping)


async def enqueue_extraction_task(
    session: AsyncSession, household_id: UUID, user_id: UUID | None, document_id: UUID
) -> UUID:
    """Reiht die PKV-Auslese ein. user_id fehlt, wenn der Worker uebernimmt
    und der Hochladende nicht mehr bekannt ist."""
    # Derselbe Advisory-Key wie der Worker-Claim. Der Upload-Commit und das
    # finale "Queue leer" des Workers koennen dadurch nicht aneinander
    # vorbeilaufen und ein spaet hochgeladenes Dokument liegen lassen.
    await session.execute(
        text("select pg_advisory_xact_lock(hashtextextended(:household_id, 0))"),
        {"household_id": str(household_id)},
    )
    existing = (
        await session.execute(
            text(
                "select id from ai_tasks where household_id = :household_id "
                "and task_type = 'health_document_extraction' "
                "and status in ('queued', 'running') order by queue_order limit 1"
            ),
            {"household_id": str(household_id)},
        )
    ).first()
    if existing is not None:
        return UUID(str(existing.id))

    task_id = UUID(
        str(
            (
                await session.execute(
                    text(
                        "insert into ai_tasks "
                        "(household_id, task_type, input, route_path, created_by, status_message) "
                        "values (:household_id, 'health_document_extraction', "
                        "cast(:input as jsonb), '/erstattungen', :created_by, "
                        "'Dokument wartet auf die sichere Auswertung') returning id"
                    ),
                    {
                        "household_id": str(household_id),
                        "input": json.dumps({"document_id": str(document_id)}),
                        "created_by": str(user_id) if user_id else None,
                    },
                )
            ).scalar_one()
        )
    )
    await session.execute(
        text("update ai_tasks set route_path = :route where id = :task_id"),
        {"task_id": str(task_id), "route": f"/erstattungen?ai_task={task_id}&tab=dokumente"},
    )
    await session.execute(
        text(
            "insert into ai_task_events (task_id, household_id, stage, message) "
            "values (:task_id, :household_id, 'queued', "
            "'Dokumentauswertung wurde in die Warteschlange aufgenommen.')"
        ),
        {"task_id": str(task_id), "household_id": str(household_id)},
    )
    return task_id


async def upload_document(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    person_id: UUID,
    case_id: UUID | None,
    filename: str | None,
    content: bytes,
) -> ReimbursementDocumentUpload:
    await _require_person(session, household_id, person_id)
    if case_id is not None:
        case = await reimbursement_service.get_case(session, household_id, case_id)
        if case.person_id != person_id:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="health_document_case_person_mismatch",
            )

    settings = get_settings()
    validated = validate_health_document(content, filename, settings)
    sha256 = hashlib.sha256(content).hexdigest()
    duplicate = await _same_file(session, household_id, person_id, sha256)
    if duplicate is not None:
        return ReimbursementDocumentUpload(
            document=ReimbursementDocument(**duplicate._mapping), duplicate=True
        )

    # Die Datei landet im DMS; Erstattungen fuehrt nur die Facette dazu. Liegt
    # dieselbe Datei dort schon als allgemeines Dokument (oder als Beleg dieser
    # Person ohne Facette), wird sie uebernommen statt ein zweites Mal abgelegt.
    existing = (
        await session.execute(
            text(
                "select id from household_documents where household_id = :household_id "
                "and sha256 = :sha256 and (health_person_id is null "
                "or health_person_id = :person_id) "
                "order by (health_person_id is not null) desc, created_at limit 1"
            ),
            {"household_id": str(household_id), "sha256": sha256, "person_id": str(person_id)},
        )
    ).first()
    detection = health_document_adoption.detection_payload(
        "uploaded", by="upload", person_id=person_id
    )
    if existing is not None:
        household_document_id = UUID(str(existing.id))
    else:
        household_document_id = await household_document_service.store_document(
            session,
            household_id,
            user_id,
            validated=validated,
            content=content,
            sha256=sha256,
            health_person_id=person_id,
            health_detection=detection,
            filed=True,
        )
    try:
        adoption = await health_document_adoption.adopt(
            session,
            household_id=household_id,
            document_id=household_document_id,
            person_id=person_id,
            detection=detection,
            actor_id=user_id,
            max_pages=settings.health_document_max_pages,
            case_id=case_id,
        )
    except health_document_adoption.AdoptionError as exc:
        raise _adoption_http_error(exc) from exc

    row = await _document_row(session, household_id, adoption.reimbursement_document_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="health_document_upload_conflict"
        )
    return ReimbursementDocumentUpload(
        document=ReimbursementDocument(**row._mapping),
        duplicate=adoption.outcome != "adopted",
        task_id=adoption.task_id,
    )


async def _same_file(
    session: AsyncSession, household_id: UUID, person_id: UUID, sha256: str
) -> Row[Any] | None:
    return (
        await session.execute(
            text(
                f"select {_DOCUMENT_COLUMNS} from reimbursement_documents "
                "where household_id = :household_id and insured_person_id = :person_id "
                "and sha256 = :sha256"
            ),
            {"household_id": str(household_id), "person_id": str(person_id), "sha256": sha256},
        )
    ).first()


def _adoption_http_error(exc: health_document_adoption.AdoptionError) -> HTTPException:
    codes = {
        "household_document_not_found": status.HTTP_404_NOT_FOUND,
        "household_document_health_person_conflict": status.HTTP_409_CONFLICT,
        "health_document_page_limit": status.HTTP_422_UNPROCESSABLE_ENTITY,
        "health_document_not_found": status.HTTP_404_NOT_FOUND,
    }
    return HTTPException(
        status_code=codes.get(exc.code, status.HTTP_409_CONFLICT), detail=exc.code
    )


async def get_authorized_content(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> AuthorizedDocumentContent:
    row = (
        await session.execute(
            text(
                f"select {_DOCUMENT_COLUMNS}, object_key from reimbursement_documents "
                "where household_id = :household_id and id = :document_id"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="health_document_not_found"
        )
    storage_key = None
    if row.household_document_id is not None:
        storage_key = (
            await session.execute(
                text(
                    "select storage_key from household_documents "
                    "where household_id = :household_id and id = :document_id"
                ),
                {
                    "household_id": str(household_id),
                    "document_id": str(row.household_document_id),
                },
            )
        ).scalar_one_or_none()
        if storage_key is None:
            raise HTTPException(
                status_code=status.HTTP_410_GONE, detail="health_document_object_missing"
            )
    try:
        content = await read_original(
            get_settings(),
            household_document_id=row.household_document_id,
            storage_key=storage_key,
            object_key=str(row.object_key),
        )
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_410_GONE, detail="health_document_object_missing"
        ) from exc
    return AuthorizedDocumentContent(
        document=ReimbursementDocument(**row._mapping), content=content
    )


async def reprocess_document(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    document_id: UUID,
) -> ReimbursementDocumentUpload:
    document = await get_document(session, household_id, document_id)
    if document.processing_status in {"queued", "extracting"}:
        task_id = await enqueue_extraction_task(
            session, household_id, user_id, document_id
        )
        return ReimbursementDocumentUpload(document=document, task_id=task_id)
    await session.execute(
        text(
            "update reimbursement_documents set processing_status = 'queued', "
            "error_code = null, error_message = null, updated_at = now() "
            "where id = :document_id and household_id = :household_id"
        ),
        {"document_id": str(document_id), "household_id": str(household_id)},
    )
    task_id = await enqueue_extraction_task(session, household_id, user_id, document_id)
    queued = await get_document(session, household_id, document_id)
    return ReimbursementDocumentUpload(document=queued, task_id=task_id)


async def reprocess_all_documents(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
) -> ReimbursementBulkReprocess:
    """Stellt alle ruhenden Dokumente eines Haushalts erneut in die Warteschlange.

    Bereits wartende oder laufende Dokumente bleiben unangetastet - sie sind
    ohnehin schon eingereiht, und ein Zuruecksetzen wuerde dem Worker das
    Dokument unter den Fingern wegziehen.
    """
    rows = (
        await session.execute(
            text(
                "update reimbursement_documents set processing_status = 'queued', "
                "error_code = null, error_message = null, updated_at = now() "
                "where household_id = :household_id "
                "and processing_status not in ('queued', 'extracting') "
                "returning id, created_at"
            ),
            {"household_id": str(household_id)},
        )
    ).all()
    if not rows:
        return ReimbursementBulkReprocess(queued=0, task_id=None)
    # Mit dem aeltesten beginnen: der Lauf geht danach ohnehin der Reihe nach,
    # und so ist ein Original gelesen, bevor seine Kopie dran ist.
    first = min(rows, key=lambda row: (row.created_at, str(row.id)))
    task_id = await enqueue_extraction_task(
        session, household_id, user_id, UUID(str(first.id))
    )
    return ReimbursementBulkReprocess(queued=len(rows), task_id=task_id)


async def delete_document(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> None:
    """Nimmt einen Beleg aus Erstattungen heraus.

    Liegt die Datei im DMS, bleibt sie dort (privat, als Beleg der Person);
    nur Auslese und Vorgangsbezug fallen weg. Das Original loescht man im DMS.
    Beim Altbestand mit eigener Datei wird erst die Zeile geloescht - das
    prueft die Freigabe per RLS - und danach die Datei.
    """
    row = (
        await session.execute(
            text(
                "select object_key, household_document_id from reimbursement_documents "
                "where household_id = :household_id and id = :document_id"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="health_document_not_found"
        )
    # Was die Kette aus dem Beleg gemacht hat, faellt mit weg; seine Bescheide
    # werden entzogen, statt an den Vorgaengen "entschieden" stehen zu bleiben.
    await reimbursement_autochain.forget_document(session, household_id, document_id)
    if row.household_document_id is not None:
        try:
            await health_document_adoption.release(
                session, household_id=household_id, reimbursement_document_id=document_id
            )
        except health_document_adoption.AdoptionError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail="health_document_delete_conflict"
            ) from exc
        return
    deleted = await session.execute(
        text(
            "delete from reimbursement_documents where household_id = :household_id "
            "and id = :document_id returning id"
        ),
        {"household_id": str(household_id), "document_id": str(document_id)},
    )
    if deleted.first() is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="health_document_delete_conflict"
        )
    # Die Zeile ist geloescht und die Freigabe damit geprueft. Scheitert der
    # Commit danach doch, bleibt eine Zeile ohne Datei zurueck - wie bisher.
    await session.flush()
    await HealthDocumentStorage(get_settings()).delete(str(row.object_key))


async def latest_extraction(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> DocumentExtraction:
    await get_document(session, household_id, document_id)
    row = (
        await session.execute(
            text(
                f"select {_EXTRACTION_COLUMNS} from document_extractions "
                "where household_id = :household_id and document_id = :document_id "
                "order by created_at desc limit 1"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="document_extraction_not_found"
        )
    return DocumentExtraction(**row._mapping)


def _effective_data(extraction: DocumentExtraction) -> dict[str, Any]:
    """Bestaetigte Felder schlagen den Vorschlag, sonst der Vorschlag."""
    source = (extraction.confirmed_data or extraction.previous_confirmed_data
              or extraction.structured_data)
    return source.model_dump(mode="json") if hasattr(source, "model_dump") else dict(source)


async def case_candidates(
    session: AsyncSession, household_id: UUID, document_id: UUID, item_index: int | None = None
) -> list[CaseCandidate]:
    extraction = await latest_extraction(session, household_id, document_id)
    data = reimbursement_decisions.decision_data(_effective_data(extraction), item_index)
    if item_index is None:
        data["_insured_person_id"] = (
            await get_document(session, household_id, document_id)
        ).insured_person_id
    # Eine Abrechnungsnummer ist keine Rechnungsnummer.
    if data.get("statement_number") == data.get("invoice_number"):
        data["invoice_number"] = None
    candidates = await reimbursement_service.case_candidates(
        session, household_id, document_id, data
    )
    for candidate in candidates:
        candidate.item_index = item_index
    return candidates


def patient_name_for(person_name: object, person_display_name: str | None) -> str | None:
    """Der Patient laut Beleg, wenn er nicht die Person ist, unter der er liegt.

    Kinder sind beim Traeger mitversichert: ihre Belege liegen unter ihm. Das ist
    kein Fehler, der Name wird nur am Vorgang festgehalten.
    """
    name = re.sub(r"\s+", " ", str(person_name or "")).strip()
    if not name or reimbursement_service._person_name_match(name, person_display_name) is not False:
        return None
    return name[:120]  # fest: Spaltenlaenge health_expense_cases.patient_name


def _require_same_patient(data: dict[str, Any], case: ReimbursementCase) -> None:
    """Nur ein anderer, am Vorgang schon bekannter Patient ist ein Widerspruch.

    Die Person des Vorgangs darf der Traeger sein, der Patient ein Kind - auch
    eine Position unter einer anderen Person als das Dokument ist in Ordnung.
    """
    patient = case.patient_name
    if patient and reimbursement_service._person_name_match(
        data.get("person_name"), patient
    ) is False:
        raise HTTPException(status_code=422, detail="health_document_case_person_mismatch")


async def link_document_to_case(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    document_id: UUID,
    payload: DocumentCaseLink,
) -> DocumentCaseLinkResult:
    """Haengt ein Dokument an einen Vorgang und traegt seine Entscheidung ein.

    Nur eine Leistungsabrechnung veraendert dabei den Vorgang: sie ist die
    Entscheidung des Versicherers. Eine Einreichung belegt lediglich, dass
    etwas eingereicht wurde.
    """
    document = await get_document(session, household_id, document_id)
    locked = await reimbursement_service._require_case(
        session, household_id, payload.case_id, for_update=True
    )
    case = ReimbursementCase(**locked._mapping)
    if payload.expected_case_version is not None and payload.expected_case_version != case.version:
        raise HTTPException(status_code=409, detail="reimbursement_case_changed")
    extraction = await latest_extraction(session, household_id, document_id)
    data = reimbursement_decisions.decision_data(_effective_data(extraction), payload.item_index)
    _require_same_patient(data, case)
    if payload.apply_decision and data.get("document_type") == "benefit_statement":
        if extraction.confirmed_at is None:
            raise HTTPException(status_code=422, detail="statement_confirmation_required")
        case = await reimbursement_decisions.apply_decision(
            session, household_id, user_id, document_id, case, data,
            data.get("source_index") if data.get("source_index") is not None
            else payload.item_index,
            payload.payer_id,
        )
    elif extraction.confirmed_at is not None and data.get("document_type") == "submission_receipt":
        if case.decision_status in {"none", "processing"}:
            case = await reimbursement_service.update_case(
                session, household_id, case.id,
                ReimbursementCaseUpdate(
                    submission_status="submitted", decision_status="processing"
                ),
                by_user=False,
            )
    elif extraction.confirmed_at is not None \
            and data.get("document_type") == "request_for_documents":
        case = await reimbursement_service.update_case(session, household_id, case.id,
            ReimbursementCaseUpdate(submission_status="documents_requested"), by_user=False)
    await reimbursement_decisions.link_item(
        session, household_id, document_id, case,
        data.get("source_index") if data.get("source_index") is not None else payload.item_index,
    )
    # Der alte 1:1-Verweis bleibt fuer einzelne Dokumente kompatibel. Eine
    # Sammelabrechnung hat ausschliesslich die expliziten Positionsverweise.
    if payload.item_index is None and case.person_id == document.insured_person_id:
        await session.execute(
            text("update reimbursement_documents set case_id = :case_id, updated_at = now() "
                 "where id = :document_id and household_id = :household_id"),
            {"case_id": str(case.id), "document_id": str(document_id),
             "household_id": str(household_id)},
        )

    return DocumentCaseLinkResult(
        document=await get_document(session, household_id, document_id), case=case
    )


async def preview_document_case(
    session: AsyncSession, household_id: UUID, document_id: UUID, payload: DocumentCaseLink
) -> DocumentCasePreview:
    await get_document(session, household_id, document_id)  # Zugriff pruefen
    case = await reimbursement_service.get_case(session, household_id, payload.case_id)
    data = reimbursement_decisions.decision_data(
        _effective_data(await latest_extraction(session, household_id, document_id)),
        payload.item_index,
    )
    _require_same_patient(data, case)
    if data.get("document_type") != "benefit_statement" or not payload.apply_decision:
        return DocumentCasePreview(
            case_id=case.id, case_version=case.version,
            expected_before_minor=case.expected_minor, expected_after_minor=case.expected_minor,
            received_minor=case.reimbursed_minor, outstanding_after_minor=case.outstanding_minor,
            approved_minor=None, currency=case.currency,
        )
    return await reimbursement_decisions.preview_decision(
        session, household_id, document_id, case, data, payload.payer_id
    )


async def unlink_document_case(
    session: AsyncSession, household_id: UUID, document_id: UUID, item_index: int | None
) -> ReimbursementDocument:
    document = await get_document(session, household_id, document_id)
    row = (await session.execute(text(
        "select case_id from reimbursement_document_links where household_id = :household_id "
        "and document_id = :document_id and item_index = :item_index"
    ), {"household_id": str(household_id), "document_id": str(document_id),
        "item_index": item_index if item_index is not None else -1})).first()
    case_id = UUID(str(row.case_id)) if row else document.case_id if item_index is None else None
    if case_id is None:
        raise HTTPException(status_code=404, detail="statement_item_not_linked")
    locked = await reimbursement_service._require_case(
        session, household_id, case_id, for_update=True
    )
    case = ReimbursementCase(**locked._mapping)
    params = {"household_id": str(household_id), "document_id": str(document_id),
              "item_index": item_index if item_index is not None else -1}
    await session.execute(text(
        "delete from reimbursement_document_links where household_id = :household_id "
        "and document_id = :document_id and item_index = :item_index"
    ), params)
    await session.execute(text(
        "update reimbursement_submissions set status = 'draft', updated_at = now() "
        "where household_id = :household_id "
        "and source_document_id = :document_id and coalesce(source_item_index, -1) = :item_index"
    ), params)
    if item_index is None:
        await session.execute(text(
            "update reimbursement_documents set case_id = null, updated_at = now() "
            "where id = :document_id and household_id = :household_id"
        ), {"document_id": str(document_id), "household_id": str(household_id)})
    if document.document_type == "benefit_statement":
        await reimbursement_decisions.refresh_case(session, household_id, case)
    await reimbursement_service._event(session, case.id, case.person_id,
                                        "document_unlinked", "Dokumentzuordnung geloest",
                                        {"document_id": str(document_id), "item_index": item_index})
    return await get_document(session, household_id, document_id)


async def confirm_extraction(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    document_id: UUID,
    payload: ExtractionConfirmation,
    *,
    source: str = "user",
) -> ExtractionConfirmationResult:
    """Uebernimmt die gepruefte Extraktion.

    `source="auto"`: der Worker uebernimmt ohne Handpruefung. Eine solche
    Bestaetigung darf die naechste Lesung mit neuer Extraktor-Version ersetzen;
    eine von Hand (`user`) bleibt.
    """
    document = await get_document(session, household_id, document_id)
    extraction = await latest_extraction(session, household_id, document_id)
    data = payload.structured_data.model_dump(mode="json")
    source_indices = {item["source_index"] for item in data["items"]
                      if item.get("source_index") is not None}
    source_indices.update(link.item_index for link in document.linked_items
                          if link.item_index is not None)
    for item in data["items"]:
        if item.get("source_index") is None:
            available = next((index for index in range(200) if index not in source_indices), None)
            if available is None:
                raise HTTPException(status_code=422, detail="statement_item_limit_exceeded")
            item["source_index"] = available
            source_indices.add(available)
    linked_indices = {link.item_index for link in document.linked_items
                      if link.item_index is not None}
    if not linked_indices.issubset({item["source_index"] for item in data["items"]}):
        raise HTTPException(status_code=409, detail="statement_linked_item_removed")
    person = (await session.execute(text(
        "select display_name from health_insured_persons where id = :id "
        "and household_id = :household_id"
    ), {"id": str(document.insured_person_id), "household_id": str(household_id)})).one()
    patient_name = patient_name_for(data.get("person_name"), person.display_name)
    billed_source = "ocr" if source == "auto" else "manual"

    case: ReimbursementCase | None = None
    if document.case_id is not None:
        case = ReimbursementCase(**(await reimbursement_service._require_case(
            session, household_id, document.case_id, for_update=True
        ))._mapping)
        if payload.expected_case_version is not None \
                and payload.expected_case_version != case.version:
            raise HTTPException(status_code=409, detail="reimbursement_case_changed")
        if data.get("document_type") in {"invoice", "prescription"}:
            if not data.get("provider_name") or not data.get("invoice_date") \
                    or data.get("billed_minor") is None:
                raise HTTPException(
                    status_code=422, detail="confirmed_invoice_requires_core_fields"
                )
            case = await reimbursement_service.update_case(
                session, household_id, case.id, ReimbursementCaseUpdate.model_validate({
                    "provider_name": data["provider_name"], "invoice_date": data["invoice_date"],
                    "invoice_number": data.get("invoice_number"),
                    "billed_minor": data["billed_minor"],
                    "due_date": data.get("due_date"),
                    "patient_name": patient_name,
                    "clear_fields": [key for key in ("invoice_number", "due_date")
                                     if data.get(key) is None],
                }),
                by_user=False, billed_source=billed_source,
            )
        elif data.get("document_type") == "submission_receipt" and case.decision_status in {
            "none", "processing"
        }:
            case = await reimbursement_service.update_case(
                session, household_id, case.id,
                ReimbursementCaseUpdate(
                    submission_status="submitted", decision_status="processing"
                ),
                by_user=False,
            )
        elif data.get("document_type") == "request_for_documents":
            case = await reimbursement_service.update_case(session, household_id, case.id,
                ReimbursementCaseUpdate(submission_status="documents_requested"), by_user=False)
    elif payload.create_case and data.get("document_type") in {"invoice", "prescription"}:
        if not data.get("provider_name") or not data.get("invoice_date"):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="confirmed_invoice_requires_provider_and_date",
            )
        billed_minor = data.get("billed_minor")
        if billed_minor is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="confirmed_invoice_requires_amount",
            )
        existing = (
            await session.execute(
                text(
                    "select id from health_expense_cases where household_id = :household_id "
                    "and insured_person_id = :person_id "
                    "and lower(provider_name) = lower(:provider) "
                    "and invoice_date = :invoice_date and billed_minor = :billed_minor "
                    "and coalesce(invoice_number, '') = coalesce(:invoice_number, '') limit 1"
                ),
                {
                    "household_id": str(household_id),
                    "person_id": str(document.insured_person_id),
                    "provider": data["provider_name"],
                    "invoice_date": data["invoice_date"],
                    "billed_minor": billed_minor,
                    "invoice_number": data.get("invoice_number"),
                },
            )
        ).first()
        if existing is not None:
            case = await reimbursement_service.get_case(
                session, household_id, UUID(str(existing.id))
            )
        else:
            case = await reimbursement_service.create_case(
                session,
                household_id,
                ReimbursementCaseCreate(
                    insured_person_id=document.insured_person_id,
                    provider_name=str(data["provider_name"]),
                    invoice_number=data.get("invoice_number"),
                    invoice_date=data["invoice_date"],
                    due_date=data.get("due_date"),
                    billed_minor=int(billed_minor),
                    currency=str(data.get("currency") or "EUR"),
                    expected_minor=int(data.get("expected_minor") or 0),
                    reimbursed_minor=0,
                    reimbursement_status="expected" if int(data.get("expected_minor") or 0) > 0
                    else "not_expected",
                    patient_name=patient_name,
                ),
                # Automatisch uebernommen: die Kette darf den Vorgang wieder
                # zuruecknehmen, solange niemand ihn von Hand aendert.
                origin={"document_id": document_id, "item_index": -1, "kind": "invoice"}
                if source == "auto" else None,
                billed_source=billed_source,
            )

    await session.execute(
        text(
            "update document_extractions set confirmed_data = cast(:data as jsonb), "
            "confirmed_by = :user_id, confirmed_at = now(), confirmation_source = :source "
            "where id = :extraction_id and household_id = :household_id"
        ),
        {
            "data": json.dumps(data, ensure_ascii=False),
            "source": "auto" if source == "auto" else "user",
            "user_id": str(user_id),
            "extraction_id": str(extraction.id),
            "household_id": str(household_id),
        },
    )
    await session.execute(
        text(
            "update reimbursement_documents set processing_status = 'confirmed', "
            "document_type = :document_type, case_id = coalesce(:case_id, case_id), "
            "updated_at = now() where id = :document_id and household_id = :household_id"
        ),
        {
            "document_type": data.get("document_type") or "unknown",
            "case_id": str(case.id) if case else None,
            "document_id": str(document_id),
            "household_id": str(household_id),
        },
    )
    confirmed = await latest_extraction(session, household_id, document_id)
    return ExtractionConfirmationResult(extraction=confirmed, case=case)
