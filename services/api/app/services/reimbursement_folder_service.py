"""Alte virtuelle Ordner fuer private Belege - nur noch lesend.

Die Ordner sind in DMS-Akten umgezogen (gleiche UUIDs, Worker-Job
migrate_reimbursement_legacy); Schreiben antwortet mit 410. Lesen bleibt ein
Release lang fuer aeltere Clients. Sichtbarkeit bleibt an den versicherten
Personen (RLS).
"""

from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.reimbursement_folders import (
    ReimbursementFolder,
    ReimbursementFolderList,
)

# All three sources are restricted to the document's household and person, and
# the ordinary RLS policies still apply. A confirmed document-linked decision
# takes precedence over the last extraction. In particular, never infer the
# payer from a different document in the same case or a mere AI guess.
_SMART_IDS = """
array(select d.id from reimbursement_documents d
  left join lateral (
    select count(distinct lower(btrim(p.name))) as payer_count,
           min(lower(btrim(p.name))) as payer_name
    from reimbursement_submissions s
    join reimbursement_payers p on p.id = s.payer_id and p.household_id = s.household_id
    where s.household_id = d.household_id and s.insured_person_id = d.insured_person_id
      and s.source_document_id = d.id and s.decision_source = 'document' and s.status = 'decided'
  ) decision on true
  left join lateral (
    select confirmed_data, confirmed_at, structured_data, field_evidence, validation_warnings
    from document_extractions e
    where e.document_id = d.id and e.household_id = d.household_id
      and e.insured_person_id = d.insured_person_id
    order by e.created_at desc, e.id desc limit 1
  ) extraction on true
  where d.household_id = f.household_id and d.insured_person_id = f.insured_person_id
    and d.processing_status <> 'duplicate'
    and case
      when decision.payer_count > 0 then decision.payer_count = 1
        and decision.payer_name = lower(btrim(f.payer_name))
      when extraction.confirmed_at is not null then
        lower(btrim(extraction.confirmed_data->>'payer_name')) = lower(btrim(f.payer_name))
      else
        d.processing_status in ('needs_review', 'confirmed')
        and extraction.structured_data->>'document_type' = 'benefit_statement'
        and lower(btrim(extraction.structured_data->>'payer_name')) = lower(btrim(f.payer_name))
        and extraction.field_evidence->'payer_name'->>'source' = 'text_rule'
        and extraction.field_evidence->'payer_name'->>'conflict' = 'false'
        and lower(btrim(extraction.field_evidence->'payer_name'->>'rule_value'))
            = lower(btrim(f.payer_name))
        and jsonb_path_exists(extraction.field_evidence->'payer_name'->'locations',
            '$[*] ? (@.method == "pdf_text")')
        and extraction.validation_warnings = '[]'::jsonb
        and exists (select 1 from reimbursement_payers p
          where p.household_id = d.household_id and p.is_active
            and lower(btrim(p.name)) = lower(btrim(f.payer_name)))
    end
  order by d.created_at, d.id)
"""
_FOLDER_COLUMNS = (
    "f.id, f.insured_person_id, f.name, f.kind, f.payer_name, f.created_at, f.updated_at, "
    f"case when f.kind = 'smart' then {_SMART_IDS} "
    "else array(select m.document_id from reimbursement_document_folder_members m "
    "where m.household_id = f.household_id and m.folder_id = f.id "
    "and m.insured_person_id = f.insured_person_id order by m.created_at, m.document_id) "
    "end as document_ids"
)


async def list_folders(session: AsyncSession, household_id: UUID) -> ReimbursementFolderList:
    params = {"household_id": str(household_id)}
    rows = (
        await session.execute(
            text(
                f"select {_FOLDER_COLUMNS} from reimbursement_document_folders f "
                "where f.household_id = :household_id "
                "order by lower(f.name), f.id"
            ),
            params,
        )
    ).all()
    people = (
        (
            await session.execute(
                text(
                    "select id from health_insured_persons where household_id = :household_id "
                    "and is_active and can_edit_household() and health_can_manage_person(id)"
                ),
                params,
            )
        )
        .scalars()
        .all()
    )
    return ReimbursementFolderList(
        folders=[ReimbursementFolder(**row._mapping) for row in rows],
        manageable_person_ids=[UUID(str(person_id)) for person_id in people],
    )


async def get_folder(
    session: AsyncSession, household_id: UUID, folder_id: UUID
) -> ReimbursementFolder:
    row = (
        await session.execute(
            text(
                f"select {_FOLDER_COLUMNS} from reimbursement_document_folders f "
                "where f.household_id = :household_id and f.id = :folder_id"
            ),
            {"household_id": str(household_id), "folder_id": str(folder_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="health_document_folder_not_found")
    return ReimbursementFolder(**row._mapping)
