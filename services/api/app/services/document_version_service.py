"""Conservative version proposals and page-level text difference.

No model calls, writes or automatic replacement: metadata and existing OCR text
are read under the ordinary household session. A page comparison is bounded and
is neither a visual PDF comparison nor legal interpretation.
"""

from __future__ import annotations

from collections.abc import Mapping
from difflib import SequenceMatcher
from typing import Any, Literal
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.document_versions import (
    DocumentComparisonSide,
    DocumentTextChange,
    DocumentVersionComparison,
    DocumentVersionMeta,
    DocumentVersionSuggestion,
    DocumentVersionSuggestions,
)
from app.schemas.household_document import HouseholdDocument
from app.services import household_document_queries as queries
from app.services.household_document_filing_service import reliable_field

MAX_CANDIDATES = 5
MAX_CANDIDATE_SCAN = 50
MAX_PAGE_CHARS = 20_000
MAX_PAGE_LINES = 250
MAX_LINE_CHARS = 500


def _identity(extraction: Mapping[str, Any] | None) -> tuple[str, str] | None:
    provider = reliable_field(extraction, "provider")
    number = reliable_field(extraction, "contract_number")
    if not provider or not number or len(number) < 4:
        return None
    # Keine unscharfe Zuordnung ueber Teilstrings, geraetete Nummern oder
    # Modell-Plausibilitaet. Exakt bis auf Leerraum und Gross-/Kleinschreibung.
    return provider.casefold(), number.casefold()


def _conflicting_fields(
    current: Mapping[str, Any] | None, candidate: Mapping[str, Any] | None
) -> bool:
    for key in ("provider", "contract_number"):
        left, right = reliable_field(current, key), reliable_field(candidate, key)
        if left and right and left.casefold() != right.casefold():
            return True
    return False


def _custom_title(doc: HouseholdDocument) -> bool:
    # Eine gesonderte title_source-Spalte gibt es nicht. Ein abweichender
    # Titel mit ausdruecklich gesetztem Typ ist ein vorsichtigerer Nachweis
    # als der unveraenderte Dateiname. Kein Versionsvorschlag fuer "Dokument".
    basename = doc.original_filename.rsplit(".", 1)[0].strip()
    return (
        doc.doc_type_source == "user"
        and len(doc.title.strip()) >= 5
        and doc.title.strip().casefold() != basename.casefold()
        and doc.title.strip().casefold() not in {"dokument", "rechnung", "vertrag", "scan"}
    )


def _meta(doc: HouseholdDocument) -> DocumentVersionMeta:
    return DocumentVersionMeta(
        id=doc.id,
        title=doc.title,
        doc_type=doc.doc_type,
        document_date=doc.document_date,
        page_count=doc.page_count,
    )


async def _extraction(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> Mapping[str, Any] | None:
    row = (
        (
            await session.execute(
                text(
                    "select status, fields, field_evidence, warnings, confirmed_fields "
                    "from household_document_extractions where household_id = :household_id "
                    "and document_id = :document_id order by created_at desc, id desc limit 1"
                ),
                {"household_id": str(household_id), "document_id": str(document_id)},
            )
        )
        .mappings()
        .first()
    )
    return {str(key): value for key, value in row.items()} if row is not None else None


# Vorfilter auf moegliche Identitaet, anschliessend zwingend reliable_field()
# auf BEIDEN Extraktionen. Modellfelder ohne Fundstellen sind nur ein
# SQL-Vorfilter und niemals ein Grund fuer einen Vorschlag.
_CANDIDATES = text(
    "select " + queries.DOCUMENT_COLUMNS + ", "
    "e.status as extraction_status, e.fields, e.field_evidence, e.warnings, e.confirmed_fields "
    "from household_documents d left join lateral ("
    "select status, fields, field_evidence, warnings, confirmed_fields "
    "from household_document_extractions e where e.household_id = d.household_id "
    "and e.document_id = d.id order by e.created_at desc, e.id desc limit 1"
    ") e on true where d.household_id = :household_id and d.id <> :document_id "
    "and d.status = 'ready' and d.doc_type = :doc_type and d.document_date < :document_date "
    "and d.sha256 <> :sha256 "
    "and not exists (select 1 from household_documents newer where newer.household_id = "
    "d.household_id and newer.supersedes_id = d.id) "
    "and ((:custom_title and d.doc_type_source = 'user' and d.title = :title) or "
    "(:provider <> '' and lower(regexp_replace(btrim(case when e.status = 'confirmed' then "
    "e.confirmed_fields->>'provider' else e.fields->>'provider' end), '[[:space:]]+', ' ', 'g')) "
    "= :provider and lower(regexp_replace(btrim(case when e.status = 'confirmed' then "
    "e.confirmed_fields->>'contract_number' else e.fields->>'contract_number' end), "
    "'[[:space:]]+', ' ', 'g')) = :number)) "
    "order by d.document_date desc, d.id limit :max_candidates"
)


async def suggest_versions(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> DocumentVersionSuggestions:
    current = await queries.get_document(session, household_id, document_id)
    # Keine bestehende Versionskette durch Vorschlaege veraendern. Eine
    # streng fruehere Dokumentdatierung ist zwingend; Uploadzeit zaehlt nicht.
    if (
        current.status != "ready"
        or current.doc_type is None
        or current.document_date is None
        or current.supersedes_id is not None
        or current.is_superseded
    ):
        return DocumentVersionSuggestions()

    current_extraction = None
    if current.doc_type in ("contract", "policy"):
        current_extraction = await _extraction(session, household_id, document_id)
    identity = _identity(current_extraction)
    custom_title = _custom_title(current)
    if not identity and not custom_title:
        return DocumentVersionSuggestions()
    rows = (
        (
            await session.execute(
                _CANDIDATES,
                {
                    "household_id": str(household_id),
                    "document_id": str(document_id),
                    "doc_type": current.doc_type,
                    "document_date": current.document_date,
                    "sha256": current.sha256,
                    "custom_title": custom_title,
                    "title": current.title,
                    "provider": identity[0] if identity else "",
                    "number": identity[1] if identity else "",
                    "max_candidates": MAX_CANDIDATE_SCAN,
                },
            )
        )
        .mappings()
        .all()
    )
    candidates: list[DocumentVersionSuggestion] = []
    for row in rows:
        candidate = HouseholdDocument.model_validate(dict(row))
        if (
            candidate.id == current.id
            or candidate.status != "ready"
            or candidate.doc_type != current.doc_type
            or candidate.document_date is None
            or candidate.document_date >= current.document_date
            or candidate.sha256 == current.sha256
            or candidate.is_superseded
        ):
            continue
        extraction = {
            "status": row["extraction_status"],
            "fields": row["fields"],
            "field_evidence": row["field_evidence"],
            "warnings": row["warnings"],
            "confirmed_fields": row["confirmed_fields"],
        }
        candidate_identity = (
            _identity(extraction) if candidate.doc_type in ("contract", "policy") else None
        )
        reason: Literal["verified_identity", "same_title_type"]
        if identity and candidate_identity == identity:
            reason = "verified_identity"
        elif custom_title and _custom_title(candidate) and candidate.title == current.title:
            # Unterschiedliche belegte Vertragsnummern/Anbieter duerfen
            # keinesfalls durch zufaellig gleiche Titel ueberstimmt werden.
            if _conflicting_fields(current_extraction, extraction):
                continue
            reason = "same_title_type"
        else:
            continue
        candidates.append(DocumentVersionSuggestion(**_meta(candidate).model_dump(), reason=reason))
        if len(candidates) >= MAX_CANDIDATES:
            break
    return DocumentVersionSuggestions(candidates=candidates)


def bounded_lines(value: str, *, already_truncated: bool = False) -> tuple[list[str], bool]:
    # Zeilen sind originale OCR-Zeilen. Nicht strippen/whitespace-normalisieren,
    # um einen Textunterschied niemals stillschweigend wegzuoptimieren.
    lines = value[:MAX_PAGE_CHARS].splitlines()
    truncated = already_truncated or len(value) > MAX_PAGE_CHARS or len(lines) > MAX_PAGE_LINES
    limited = lines[:MAX_PAGE_LINES]
    if any(len(line) > MAX_LINE_CHARS for line in limited):
        truncated = True
    return [line[:MAX_LINE_CHARS] for line in limited], truncated


def compare_lines(
    older_lines: list[str], newer_lines: list[str]
) -> tuple[list[DocumentTextChange], int]:
    matcher = SequenceMatcher(None, older_lines, newer_lines, autojunk=False)
    changes: list[DocumentTextChange] = []
    unchanged = 0
    for kind, i1, i2, j1, j2 in matcher.get_opcodes():
        if kind == "equal":
            unchanged += i2 - i1
            continue
        change_kind: Literal["changed", "removed", "added"] = (
            "changed" if kind == "replace" else "removed" if kind == "delete" else "added"
        )
        changes.append(
            DocumentTextChange(
                kind=change_kind,
                older_start_line=i1 + 1,
                newer_start_line=j1 + 1,
                older_lines=older_lines[i1:i2],
                newer_lines=newer_lines[j1:j2],
            )
        )
    return changes, unchanged


async def _read_page(
    session: AsyncSession, household_id: UUID, doc: HouseholdDocument, page_number: int
) -> tuple[DocumentComparisonSide, list[str]]:
    row = (
        (
            await session.execute(
                text(
                    "select left(coalesce(text,''), :max_chars) as page_text, "
                    "length(coalesce(text,'')) > :max_chars as clipped "
                    "from household_document_pages where household_id = :household_id "
                    "and document_id = :document_id and page_number = :page"
                ),
                {
                    "household_id": str(household_id),
                    "document_id": str(doc.id),
                    "page": page_number,
                    "max_chars": MAX_PAGE_CHARS,
                },
            )
        )
        .mappings()
        .first()
    )
    lines, truncated = (
        bounded_lines(row["page_text"], already_truncated=row["clipped"]) if row else ([], False)
    )
    return DocumentComparisonSide(
        document=_meta(doc),
        page_number=page_number,
        page_available=row is not None,
        truncated=truncated,
    ), lines


async def compare_versions(
    session: AsyncSession,
    household_id: UUID,
    older_id: UUID,
    newer_id: UUID,
    older_page: int,
    newer_page: int,
) -> DocumentVersionComparison:
    if older_id == newer_id:
        raise HTTPException(422, "household_document_version_compare_self")
    older_doc = await queries.get_document(session, household_id, older_id)
    newer_doc = await queries.get_document(session, household_id, newer_id)
    if older_doc.status != "ready" or newer_doc.status != "ready":
        raise HTTPException(409, "household_document_version_not_ready")
    older, older_lines = await _read_page(session, household_id, older_doc, older_page)
    newer, newer_lines = await _read_page(session, household_id, newer_doc, newer_page)
    changes, unchanged = compare_lines(older_lines, newer_lines)
    return DocumentVersionComparison(
        older=older,
        newer=newer,
        same_file_content=older_doc.sha256 == newer_doc.sha256,
        compared_text_identical=older.page_available and newer.page_available and not changes,
        unchanged_lines=unchanged,
        changes=changes,
    )
