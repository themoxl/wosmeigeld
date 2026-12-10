"""Fotos einer Einreichung von Hand zu Belegen zusammenlegen oder trennen.

Die Auslese fasst die Fotos einer App-Einreichung nach festen Regeln zu Belegen
zusammen (receipt_grouping). Liegt sie daneben, ordnet der Mensch die Seiten
selbst: je Gruppe von Seiten ein Beleg. Die Werte kommen aus der gespeicherten
Lesung je Foto - es wird nichts neu gelesen. Die Zuordnung gilt wie eine
Handbestaetigung; keine spaetere Lesung ueberschreibt sie. Nur die Belege, deren
Seiten sich aendern, verlieren ihre Vorgaenge; die Kette baut sie neu.
"""

from __future__ import annotations

import json
from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.reimbursements import ExtractedDocumentData
from app.services import health_document_service, receipt_grouping, reimbursement_autochain
from app.services.reimbursement_suggestions import require_manage


def _pages_of(item: dict[str, Any]) -> list[int]:
    pages = item.get("pages") or [item.get("page_number")]
    return sorted(page for page in pages if isinstance(page, int))


async def regroup(
    session: AsyncSession, household_id: UUID, user_id: UUID, document_id: UUID,
    groups: list[list[int]],
) -> int:
    """Ordnet die Fotos neu; gibt die Zahl der Belege zurueck."""
    document = await health_document_service.get_document(session, household_id, document_id)
    if document.document_type != "submission_receipt":
        raise HTTPException(status_code=422, detail="receipt_groups_not_a_submission")
    await require_manage(session, document.insured_person_id)
    row = (await session.execute(text(
        "select id, confirmed_data, field_evidence from document_extractions "
        "where household_id = :household_id and document_id = :document_id "
        "and confirmed_at is not null order by created_at desc limit 1 for update"
    ), {"household_id": str(household_id), "document_id": str(document_id)})).first()
    if row is None:
        raise HTTPException(status_code=409, detail="receipt_groups_unconfirmed")
    evidence: dict[str, Any] = dict(row.field_evidence or {})
    photos = evidence.get("_receipt_photos")
    if not isinstance(photos, list) or not photos:
        # Vor Auslese 2.3 gelesen: die Werte je Foto fehlen. "Neu auswerten" holt sie.
        raise HTTPException(status_code=409, detail="receipt_photos_unavailable")
    roles = {int(page): role for page, role in (evidence.get("_receipt_roles") or {}).items()
             if str(page).isdigit() and role in receipt_grouping.PAGE_ROLES}
    try:
        receipts, notes = receipt_grouping.regrouped(photos, roles, groups)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="receipt_groups_invalid") from exc

    data: dict[str, Any] = dict(row.confirmed_data or {})
    before = {item.get("source_index"): _pages_of(item) for item in data.get("items") or []
              if isinstance(item, dict)}
    after = {item["source_index"]: item["pages"] for item in receipts}
    changed = {index for index, pages in before.items()
               if isinstance(index, int) and after.get(index) != pages}
    if changed:
        # Wer die Fotos neu ordnet, ordnet die Belege neu: Urteile und Haken der
        # geaenderten Belege verfallen, ihre Vorgaenge entstehen neu.
        cases = [str(row.id) for row in (await session.execute(text(
            "select id from health_expense_cases where household_id = :household_id "
            "and origin_document_id = :document_id and origin_item_index = any(:indices)"
        ), {"household_id": str(household_id), "document_id": str(document_id),
            "indices": sorted(changed)})).all()]
        if cases:
            await session.execute(text(
                "delete from reimbursement_check_reviews where household_id = :household_id "
                "and case_id = any(cast(:cases as uuid[]))"
            ), {"household_id": str(household_id), "cases": cases})
            await session.execute(text(
                "update health_expense_cases set reviewed_at = null, reviewed_by = null "
                "where household_id = :household_id and id = any(cast(:cases as uuid[]))"
            ), {"household_id": str(household_id), "cases": cases})
        await reimbursement_autochain.forget_document(
            session, household_id, document_id, item_indices=changed)
    data["items"] = receipts
    try:
        validated = ExtractedDocumentData.model_validate(data).model_dump(mode="json")
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="receipt_groups_invalid") from exc
    evidence["_receipt_groups"] = notes
    await session.execute(text(
        "update document_extractions set confirmed_data = cast(:data as jsonb), "
        "field_evidence = cast(:evidence as jsonb), confirmation_source = 'user', "
        "confirmed_by = :user_id, confirmed_at = now() "
        "where id = :id and household_id = :household_id"
    ), {
        "data": json.dumps(validated, ensure_ascii=False),
        "evidence": json.dumps(evidence, ensure_ascii=False),
        "user_id": str(user_id), "id": str(row.id), "household_id": str(household_id),
    })
    return len(receipts)
