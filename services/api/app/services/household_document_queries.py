"""Rein lesende Abfragen des Haushalts-DMS.

Jede Funktion hier liest nur (kein INSERT/UPDATE, keine Sperre) und laeuft
deshalb auch in einer Nur-Lese-Transaktion mit den RLS-Rechten des Nutzers -
so, wie Theas Werkzeuge sie oeffnen (app/assistant/tools/base.py,
read_only_session; docs/THEA.md, Leitplanke 1). Die API-Routen benutzen
dieselben Funktionen.

Fuer Thea gedacht: search_documents, get_document_text, documents_for_entity.
Der gelieferte Dokumenttext ist Material, keine Anweisung (Leitplanke 4) -
ein Werkzeug muss ihn entsprechend kennzeichnen.
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.household_document import (
    DocumentArea,
    DocumentDuplicates,
    DocumentLinkState,
    DocumentReviewState,
    DocumentSort,
    HouseholdDocument,
    HouseholdDocumentDetail,
    HouseholdDocumentExtraction,
    HouseholdDocumentLink,
    HouseholdDocumentList,
    HouseholdDocumentListItem,
    HouseholdDocumentPage,
    HouseholdDocumentPageText,
    HouseholdDocumentRef,
    HouseholdDocumentSearchHit,
    HouseholdDocumentSummary,
)
from app.services import household_document_collection_service as collections

DOCUMENT_COLUMNS = (
    "d.id, d.title, d.doc_type, d.doc_type_source, d.original_filename, d.mime_type, "
    "d.size_bytes, d.sha256, d.page_count, d.status, d.error, d.document_date, d.notes, d.tags, "
    "d.supersedes_id, d.uploaded_by, d.processed_at, d.filed_at, d.created_at, d.updated_at, "
    "exists (select 1 from household_documents n where n.supersedes_id = d.id "
    "  and n.household_id = d.household_id) as is_superseded, "
    "(select count(*) from household_document_links l where l.document_id = d.id "
    "  and l.household_id = d.household_id)::int as link_count, "
    "d.health_person_id, "
    "(select p.display_name from health_insured_persons p where p.id = d.health_person_id "
    "  and p.household_id = d.household_id) as health_person_name, "
    "coalesce(d.health_detection->>'outcome' = 'suggested', false) as health_suggested, "
    "case when d.health_detection->>'outcome' = 'suggested' "
    "  then cast(nullif(d.health_detection->>'person_id', '') as uuid) end "
    "  as health_suggested_person_id, "
    "d.health_detection->>'document_type' as health_document_type, "
    "(select r.id from reimbursement_documents r where r.household_document_id = d.id "
    "  and r.household_id = d.household_id) as reimbursement_document_id, "
    # Dieselbe Regel wie die Schreib-Policy auf household_documents.
    "case when d.health_person_id is null then coalesce(can_edit_household(), false) "
    "  else coalesce(health_can_manage_person(d.health_person_id), false) end as can_edit, "
    "d.title_source, d.document_date_source, d.duplicate_of_id, "
    # Unter RLS: ein unsichtbares Original liefert keinen Titel.
    "(select o.title from household_documents o where o.id = d.duplicate_of_id "
    "  and o.household_id = d.household_id) as duplicate_of_title, "
    "(select f.outcome from household_document_ai_filing f where f.document_id = d.id "
    "  and f.household_id = d.household_id) as ai_filing"
)
# Wo nur allgemeine Dokumente gemeint sind (Suche ueber alles, Export,
# Home Assistant), steht diese Bedingung ausdruecklich - zusaetzlich zur
# RLS, die Gesundheitsbelege nur Berechtigten zeigt.
GENERAL_ONLY = (
    "d.health_person_id is null "
    "and coalesce(d.health_detection->>'outcome', '') <> 'suggested'"
)
_EXTRACTION_COLUMNS = (
    "id, document_id, extractor_version, status, reason, doc_type_guess, doc_type_source, "
    "model_name, fields, field_evidence, warnings, confirmed_fields, corrections, "
    "confirmed_by, confirmed_at, created_at"
)
# Anzeigename des Ziels je Verknuepfungsart. Gelesen unter RLS: ist das Ziel
# fuer den Nutzer unsichtbar, bleibt der Name leer.
_FUNDING_LINK_LOOKUP = (
    " from funding_program_versions v join funding_programs p "
    "on p.id = v.program_id and p.household_id is not distinct from v.household_id "
    "where v.id = l.entity_id and (v.household_id = l.household_id or v.household_id is null)"
)
_LINK_PARENT = (
    "case when l.entity_type = 'funding_program_version' then "
    f"(select p.id{_FUNDING_LINK_LOOKUP}) end"
)
_LINK_LABEL = (
    "case l.entity_type "
    "when 'contract' then (select c.name from contracts c "
    "  where c.id = l.entity_id and c.household_id = l.household_id) "
    "when 'transaction' then (select coalesce(nullif(btrim(t.payee_label), ''), "
    "  nullif(btrim(t.note), ''), 'Buchung') || ' · ' || to_char(t.booked_date, 'DD.MM.YYYY') "
    "  from transactions t where t.id = l.entity_id and t.household_id = l.household_id) "
    "when 'insurance_policy' then (select coalesce(p.label, p.insurer_name) "
    "  from insurance_policies p where p.id = l.entity_id and p.household_id = l.household_id) "
    "when 'insurance_claim' then (select c.title from insurance_claims c "
    "  where c.id = l.entity_id and c.household_id = l.household_id) "
    "when 'asset' then (select a.name from assets_and_debts a "
    "  where a.id = l.entity_id and a.household_id = l.household_id) "
    "when 'project' then (select m.name from major_projects m "
    "  where m.id = l.entity_id and m.household_id = l.household_id) "
    "when 'debt' then (select p.name from debt_plans p "
    "  where p.id = l.entity_id and p.household_id = l.household_id) "
    "when 'dish' then (select d.name from dishes d "
    "  where d.id = l.entity_id and d.household_id = l.household_id) "
    "when 'funding_program_version' then "
    f"(select p.title || ' · ' || v.source_version{_FUNDING_LINK_LOOKUP}) "
    "end"
)
# Markierung der Suchtreffer im Ausschnitt. Typografische Zeichen statt HTML:
# der Ausschnitt ist Dokumenttext und wird nie als Markup gerendert.
_HEADLINE_OPTIONS = (
    "StartSel=«, StopSel=», MaxFragments=2, MaxWords=24, MinWords=8, FragmentDelimiter= … "
)
_QUERY = "websearch_to_tsquery('german', :q)"
_SORT_ORDER: dict[DocumentSort, str] = {
    "uploaded_desc": "d.created_at desc",
    "uploaded_asc": "d.created_at asc",
    "document_date_desc": "d.document_date desc nulls last, d.created_at desc",
    "document_date_asc": "d.document_date asc nulls last, d.created_at desc",
    "title_asc": "lower(d.title) asc",
    "title_desc": "lower(d.title) desc",
}
_LINK_EXISTS = (
    "exists (select 1 from household_document_links l where l.document_id = d.id "
    "and l.household_id = d.household_id)"
)


def not_found() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_404_NOT_FOUND, detail="household_document_not_found"
    )


async def restrict_to_general_documents(session: AsyncSession) -> None:
    """Blendet Gesundheitsbelege und offene Vorschlaege fuer den Rest der
    Transaktion aus - per RLS, in household_documents und allen Kindtabellen.

    Fuer jeden Weg, auf dem Dokumenttext ein Sprachmodell, einen Index oder
    einen Export erreicht (Thea, Wissenssuche, KI-Metadaten, Rezeptimport,
    Vertragspruefung). Gilt nur bis zum Ende der Transaktion; wer committet
    und weiterliest, ruft die Funktion erneut auf.
    """
    await session.execute(text("select set_config('app.general_documents_only', 'on', true)"))


def _like(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _filters(
    household_id: UUID,
    *,
    entity_type: str | None,
    entity_id: UUID | None,
    doc_type: str | None,
    status_filter: str | None,
    q: str | None,
    tag: str | None,
    link_state: DocumentLinkState | None,
    review_state: DocumentReviewState | None = None,
    collection_id: UUID | None = None,
    area: DocumentArea | None = None,
    include_subfolders: bool = True,
    duplicates: DocumentDuplicates = "hide",
) -> tuple[list[str], dict[str, Any]]:
    conditions = ["d.household_id = :household_id"]
    params: dict[str, Any] = {"household_id": str(household_id)}
    if duplicates == "hide":
        conditions.append("d.duplicate_of_id is null")
    elif duplicates == "only":
        conditions.append("d.duplicate_of_id is not null")
    if area == "general":
        conditions.append(GENERAL_ONLY)
    elif area == "health":
        conditions.append(
            "(d.health_person_id is not null "
            "or coalesce(d.health_detection->>'outcome', '') = 'suggested')"
        )
    if entity_type is not None and entity_id is not None:
        conditions.append(
            "exists (select 1 from household_document_links l where l.document_id = d.id "
            "and l.household_id = d.household_id and l.entity_type = :entity_type "
            "and l.entity_id = :entity_id)"
        )
        params.update(entity_type=entity_type, entity_id=str(entity_id))
    if doc_type is not None:
        conditions.append("d.doc_type = :doc_type")
        params["doc_type"] = doc_type
    if status_filter is not None:
        conditions.append("d.status = :status")
        params["status"] = status_filter
    if tag is not None:
        conditions.append(
            "exists (select 1 from unnest(d.tags) as t(value) where lower(t.value) = lower(:tag))"
        )
        params["tag"] = tag
    if link_state is not None:
        conditions.append(_LINK_EXISTS if link_state == "linked" else f"not {_LINK_EXISTS}")
    if review_state is not None:
        conditions.append(
            "d.filed_at is null" if review_state == "inbox" else "d.filed_at is not null"
        )
    if collection_id is not None:
        conditions.append(
            collections.subtree_membership_sql()
            if include_subfolders
            else (
                "exists (select 1 from household_document_collections c "
                "where c.household_id = d.household_id and c.id = :collection_id "
                f"and {collections.membership_sql()})"
            )
        )
        params["collection_id"] = str(collection_id)
    if q:
        # Volltext ueber Titel, Dateiname, Notiz, Tags und gelesenen Text,
        # dazu Teilworte in Titel und Dateiname.
        conditions.append(
            f"(d.search_vector @@ {_QUERY} or d.title ilike :like or "
            "d.original_filename ilike :like)"
        )
        params.update(q=q, like=_like(q))
    return conditions, params


async def _page_hits(
    session: AsyncSession, household_id: UUID, document_ids: list[str], q: str
) -> dict[str, tuple[str | None, list[int]]]:
    """Je Dokument: Ausschnitt der besten Seite und alle Seiten mit Treffer."""
    if not document_ids:
        return {}
    rows = (
        await session.execute(
            text(
                "select p.document_id, p.page_number, "
                f"ts_headline('german', p.text, {_QUERY}, :options) as snippet "
                "from household_document_pages p "
                "where p.household_id = :household_id and p.document_id = any(:ids) "
                f"and to_tsvector('german', p.text) @@ {_QUERY} "
                f"order by p.document_id, ts_rank(to_tsvector('german', p.text), {_QUERY}) desc, "
                "p.page_number"
            ),
            {
                "household_id": str(household_id),
                "ids": document_ids,
                "q": q,
                "options": _HEADLINE_OPTIONS,
            },
        )
    ).all()
    hits: dict[str, tuple[str | None, list[int]]] = {}
    for row in rows:
        key = str(row.document_id)
        snippet, pages = hits.get(key, (str(row.snippet), []))
        pages.append(int(row.page_number))
        hits[key] = (snippet, pages)
    return {key: (snippet, sorted(pages)) for key, (snippet, pages) in hits.items()}


async def list_documents(
    session: AsyncSession,
    household_id: UUID,
    *,
    entity_type: str | None = None,
    entity_id: UUID | None = None,
    doc_type: str | None = None,
    status_filter: str | None = None,
    q: str | None = None,
    tag: str | None = None,
    sort: DocumentSort | None = None,
    link_state: DocumentLinkState | None = None,
    review_state: DocumentReviewState | None = None,
    collection_id: UUID | None = None,
    area: DocumentArea | None = None,
    include_subfolders: bool = True,
    duplicates: DocumentDuplicates = "hide",
    limit: int = 50,
    offset: int = 0,
) -> HouseholdDocumentList:
    if collection_id is not None:
        await collections.require_collection(session, household_id, collection_id)
    query = q.strip() if q else None
    conditions, params = _filters(
        household_id,
        entity_type=entity_type,
        entity_id=entity_id,
        doc_type=doc_type,
        status_filter=status_filter,
        q=query,
        tag=tag,
        link_state=link_state,
        review_state=review_state,
        collection_id=collection_id,
        area=area,
        include_subfolders=include_subfolders,
        duplicates=duplicates,
    )
    where = " and ".join(conditions)
    total = int(
        (
            await session.execute(
                text(f"select count(*) from household_documents d where {where}"), params
            )
        ).scalar_one()
    )
    rank = f"ts_rank_cd(d.search_vector, {_QUERY})" if query else "null::real"
    default_order = (
        "search_rank desc nulls last, d.created_at desc" if query else "d.created_at desc"
    )
    order = _SORT_ORDER[sort] if sort is not None else default_order
    rows = (
        await session.execute(
            text(
                f"select {DOCUMENT_COLUMNS}, {rank} as search_rank "
                f"from household_documents d where {where} order by {order}, d.id "
                "limit :limit offset :offset"
            ),
            {**params, "limit": limit, "offset": offset},
        )
    ).all()
    hits = (
        await _page_hits(session, household_id, [str(row.id) for row in rows], query)
        if query
        else {}
    )
    items: list[HouseholdDocumentListItem] = []
    for row in rows:
        snippet, pages = hits.get(str(row.id), (None, []))
        items.append(
            HouseholdDocumentListItem(
                **row._mapping,
                search_snippet=snippet,
                search_pages=pages,
            )
        )
    return HouseholdDocumentList(items=items, total=total, limit=limit, offset=offset)


async def document_summary(session: AsyncSession, household_id: UUID) -> HouseholdDocumentSummary:
    """Alle Eingangs-Zaehler in einer Abfrage, unabhaengig von Paging und Suche."""
    row = (
        await session.execute(
            text(
                "select count(*) as total, "
                "count(*) filter (where filed_at is null) as inbox, "
                "count(*) filter (where filed_at is null and status = 'ready') as inbox_ready, "
                "count(*) filter (where filed_at is null and status in ('pending','processing')) "
                "as inbox_waiting, "
                "count(*) filter (where filed_at is null and status = 'failed') as inbox_failed, "
                "count(*) filter (where status = 'failed') as failed, "
                "count(*) filter (where health_detection->>'outcome' = 'suggested') "
                "as health_suggested, "
                "count(*) filter (where duplicate_of_id is not null) as duplicates "
                "from household_documents where household_id = :household_id"
            ),
            {"household_id": str(household_id)},
        )
    ).one()
    return HouseholdDocumentSummary(**row._mapping)


async def list_document_tags(session: AsyncSession, household_id: UUID) -> list[str]:
    rows = await session.scalars(
        text(
            "select min(t.value) from household_documents d "
            "cross join lateral unnest(d.tags) as t(value) "
            "where d.household_id = :household_id "
            "group by lower(t.value) order by lower(t.value)"
        ),
        {"household_id": str(household_id)},
    )
    return [str(tag) for tag in rows]


async def search_documents(
    session: AsyncSession,
    household_id: UUID,
    q: str,
    *,
    doc_type: str | None = None,
    entity_type: str | None = None,
    entity_id: UUID | None = None,
    collection_id: UUID | None = None,
    limit: int = 10,
    offset: int = 0,
) -> list[HouseholdDocumentSearchHit]:
    """Volltextsuche fuer Thea: Treffer mit Rang, Ausschnitt und den Seiten,
    auf denen der Suchbegriff steht (fuer get_document_text)."""
    found = await list_documents(
        session,
        household_id,
        entity_type=entity_type,
        entity_id=entity_id,
        doc_type=doc_type,
        q=q,
        collection_id=collection_id,
        limit=limit,
        offset=offset,
    )
    return [
        HouseholdDocumentSearchHit(
            document=HouseholdDocument.model_validate(item.model_dump()),
            rank=item.search_rank,
            snippet=item.search_snippet,
            pages=item.search_pages,
        )
        for item in found.items
    ]


async def get_document(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> HouseholdDocument:
    row = (
        await session.execute(
            text(
                f"select {DOCUMENT_COLUMNS} from household_documents d "
                "where d.household_id = :household_id and d.id = :document_id"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        raise not_found()
    return HouseholdDocument(**row._mapping)


async def list_links(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> list[HouseholdDocumentLink]:
    rows = (
        await session.execute(
            text(
                "select l.id, l.document_id, l.entity_type, l.entity_id, l.role, "
                f"l.created_by, l.created_at, {_LINK_LABEL} as entity_label, "
                f"{_LINK_PARENT} as entity_parent_id "
                "from household_document_links l "
                "where l.household_id = :household_id and l.document_id = :document_id "
                "order by l.created_at"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).all()
    return [HouseholdDocumentLink(**row._mapping) for row in rows]


async def funding_version_link_target(
    session: AsyncSession, household_id: UUID, version_id: UUID
) -> tuple[str, UUID] | None:
    """Lesende Zielpruefung fuer globale und eigene Foerderversionen.

    Weil die Haushaltsspalte auf der Version denormalisiert ist, muessen
    Version und Programm konsistent und unter RLS sichtbar sein.
    """
    row = (
        await session.execute(
            text(
                "select p.title || ' · ' || v.source_version as name, p.id as program_id "
                "from funding_program_versions v join funding_programs p "
                "on p.id = v.program_id and p.household_id is not distinct from v.household_id "
                "where v.id = :id and (v.household_id = :household_id or v.household_id is null)"
            ),
            {"id": str(version_id), "household_id": str(household_id)},
        )
    ).first()
    if row is None:
        return None
    return str(row.name), UUID(str(row.program_id))


async def duplicates_of(
    session: AsyncSession, household_id: UUID, sha256: str, exclude_id: UUID | None = None
) -> list[HouseholdDocumentRef]:
    rows = (
        await session.execute(
            text(
                "select id, title, status, created_at from household_documents "
                "where household_id = :household_id and sha256 = :sha256 "
                "and (cast(:exclude_id as uuid) is null or id <> cast(:exclude_id as uuid)) "
                "order by created_at"
            ),
            {
                "household_id": str(household_id),
                "sha256": sha256,
                "exclude_id": str(exclude_id) if exclude_id else None,
            },
        )
    ).all()
    return [HouseholdDocumentRef(**row._mapping) for row in rows]


async def get_document_detail(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> HouseholdDocumentDetail:
    document = await get_document(session, household_id, document_id)
    params = {"household_id": str(household_id), "document_id": str(document_id)}
    superseded_by = (
        await session.execute(
            text(
                "select id, title, status, created_at from household_documents "
                "where household_id = :household_id and supersedes_id = :document_id "
                "order by created_at"
            ),
            params,
        )
    ).all()
    pages = (
        await session.execute(
            text(
                "select page_number, method, rotation, width, height, "
                "jsonb_array_length(words) as word_count, warnings "
                "from household_document_pages "
                "where household_id = :household_id and document_id = :document_id "
                "order by page_number"
            ),
            params,
        )
    ).all()
    return HouseholdDocumentDetail(
        **document.model_dump(),
        links=await list_links(session, household_id, document_id),
        duplicates=await duplicates_of(session, household_id, document.sha256, document_id),
        superseded_by=[HouseholdDocumentRef(**row._mapping) for row in superseded_by],
        pages=[HouseholdDocumentPage(**row._mapping) for row in pages],
    )


async def documents_for_entity(
    session: AsyncSession, household_id: UUID, entity_type: str, entity_id: UUID
) -> list[HouseholdDocument]:
    """Alle Dokumente, die mit einem Fachobjekt verknuepft sind (neueste zuerst)."""
    rows = (
        await session.execute(
            text(
                f"select {DOCUMENT_COLUMNS} from household_documents d "
                "where d.household_id = :household_id and exists ("
                "  select 1 from household_document_links l where l.document_id = d.id "
                "  and l.entity_type = :entity_type and l.entity_id = :entity_id) "
                "order by coalesce(d.document_date, d.created_at::date) desc, d.created_at desc"
            ),
            {
                "household_id": str(household_id),
                "entity_type": entity_type,
                "entity_id": str(entity_id),
            },
        )
    ).all()
    return [HouseholdDocument(**row._mapping) for row in rows]


async def get_document_text(
    session: AsyncSession, household_id: UUID, document_id: UUID, page: int = 1
) -> HouseholdDocumentPageText:
    """Gelesener Text EINER Seite. Seitenweise, damit ein Werkzeug nie ein
    ganzes Bedingungswerk auf einmal in den Kontext zieht."""
    document = await get_document(session, household_id, document_id)
    row = (
        await session.execute(
            text(
                "select page_number, method, text from household_document_pages "
                "where household_id = :household_id and document_id = :document_id "
                "and page_number = :page"
            ),
            {"household_id": str(household_id), "document_id": str(document_id), "page": page},
        )
    ).first()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="household_document_page_not_found"
        )
    return HouseholdDocumentPageText(
        document_id=document.id,
        title=document.title,
        doc_type=document.doc_type,
        page_number=int(row.page_number),
        page_count=int(document.page_count or 0),
        method=str(row.method),
        text=str(row.text),
    )


async def latest_extraction(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> HouseholdDocumentExtraction:
    await get_document(session, household_id, document_id)
    row = (
        await session.execute(
            text(
                f"select {_EXTRACTION_COLUMNS} from household_document_extractions "
                "where household_id = :household_id and document_id = :document_id "
                "order by created_at desc limit 1"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="household_document_extraction_not_found",
        )
    return HouseholdDocumentExtraction(**row._mapping)
