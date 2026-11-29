"""Haushalts-DMS: virtuelle Sammlungen und ihre Mitgliedschaften.

Alle Abfragen laufen in der Haushaltssitzung des Nutzers (RLS). Sammlungen
enthalten ausschliesslich Verweise bzw. Filter, keine Datei-Kopien. Lesen ist
auch in einer Nur-Lese-Sitzung (Thea) moeglich; die Routen fordern fuer jede
Aenderung Editierrechte an.
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.household_document_collection import (
    HouseholdDocumentCollection,
    HouseholdDocumentCollectionCreate,
    HouseholdDocumentCollectionUpdate,
)

_INPUT_COLUMNS = "name, description, kind, tag, doc_type, query"


def smart_membership_sql(document_alias: str = "d", collection_alias: str = "c") -> str:
    """Mit denselben Regeln wie die DMS-Suche: Tag, Typ und Volltext in UND.

    Aliase werden ausschliesslich vom Code gesetzt, nie aus Nutzereingaben.
    `strpos` bildet die literale, nicht wildcard-basierte Teilwortsuche in
    Dateiname/Titel auch fuer dynamisch gespeicherte Suchtexte ab.
    """
    d, c = document_alias, collection_alias
    return (
        f"({c}.tag is null or exists (select 1 from unnest({d}.tags) t(value) "
        f"where lower(t.value) = lower({c}.tag))) "
        f"and ({c}.doc_type is null or {d}.doc_type = {c}.doc_type) "
        f"and ({c}.query is null or {d}.search_vector @@ websearch_to_tsquery('german', {c}.query) "
        f"or strpos(lower({d}.title), lower({c}.query)) > 0 "
        f"or strpos(lower({d}.original_filename), lower({c}.query)) > 0)"
    )


def membership_sql(document_alias: str = "d", collection_alias: str = "c") -> str:
    d, c = document_alias, collection_alias
    return (
        f"({c}.kind = 'manual' and exists (select 1 from household_document_collection_members m "
        f"where m.household_id = {c}.household_id and m.collection_id = {c}.id "
        f"and m.document_id = {d}.id) "
        f"or ({c}.kind = 'smart' and {smart_membership_sql(d, c)}))"
    )


# Manuelle Zaehler laufen ausschliesslich ueber den Mitgliedschaftsindex.
_CARDINALITY = (
    "case when c.kind = 'manual' then (select count(*) "
    "from household_document_collection_members m where m.household_id = c.household_id "
    "and m.collection_id = c.id) else (select count(*) from household_documents d "
    f"where d.household_id = c.household_id and {smart_membership_sql()}) end as document_count"
)
_COLLECTION_SELECT = (
    "select c.id, c.name, c.description, c.kind, c.tag, c.doc_type, c.query, "
    f"c.created_at, c.updated_at, {_CARDINALITY} from household_document_collections c "
    "where c.household_id = :household_id"
)


def not_found() -> HTTPException:
    return HTTPException(404, "household_document_collection_not_found")


def _params(household_id: UUID, collection_id: UUID) -> dict[str, str]:
    return {"household_id": str(household_id), "collection_id": str(collection_id)}


async def require_collection(
    session: AsyncSession, household_id: UUID, collection_id: UUID, *, lock: bool = False
) -> HouseholdDocumentCollectionCreate:
    """Sichtbarkeit pruefen, optional gegen paralleles Aendern/Loeschen sperren."""
    row = (
        await session.execute(
            text(
                f"select {_INPUT_COLUMNS} from household_document_collections "
                "where household_id = :household_id and id = :collection_id"
                + (" for update" if lock else "")
            ),
            _params(household_id, collection_id),
        )
    ).first()
    if row is None:
        raise not_found()
    return HouseholdDocumentCollectionCreate.model_validate(dict(row._mapping))


async def _require_document(
    session: AsyncSession, household_id: UUID, document_id: UUID, *, lock: bool = False
) -> None:
    found = (
        await session.execute(
            text(
                "select id from household_documents "
                "where household_id = :household_id and id = :document_id"
                + (" for key share" if lock else "")
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if found is None:
        raise HTTPException(404, "household_document_not_found")


async def list_collections(
    session: AsyncSession, household_id: UUID, *, document_id: UUID | None = None
) -> list[HouseholdDocumentCollection]:
    """Eine Abfrage inkl. Anzahl; optional nur Sammlungen eines Dokuments."""
    params = {"household_id": str(household_id)}
    filter_sql = ""
    if document_id is not None:
        await _require_document(session, household_id, document_id)
        params["document_id"] = str(document_id)
        filter_sql = (
            " and exists (select 1 from household_documents d "
            "where d.household_id = c.household_id "
            f"and d.id = :document_id and {membership_sql()})"
        )
    rows = (
        await session.execute(
            text(_COLLECTION_SELECT + filter_sql + " order by lower(c.name), c.id"), params
        )
    ).all()
    return [HouseholdDocumentCollection.model_validate(dict(row._mapping)) for row in rows]


async def get_collection(
    session: AsyncSession, household_id: UUID, collection_id: UUID
) -> HouseholdDocumentCollection:
    row = (
        await session.execute(
            text(_COLLECTION_SELECT + " and c.id = :collection_id"),
            _params(household_id, collection_id),
        )
    ).first()
    if row is None:
        raise not_found()
    return HouseholdDocumentCollection.model_validate(dict(row._mapping))


async def create_collection(
    session: AsyncSession, household_id: UUID, payload: HouseholdDocumentCollectionCreate
) -> HouseholdDocumentCollection:
    collection_id = (
        await session.execute(
            text(
                "insert into household_document_collections "
                f"(household_id, {_INPUT_COLUMNS}) "
                "values (:household_id, :name, :description, :kind, :tag, :doc_type, :query) "
                "returning id"
            ),
            {"household_id": str(household_id), **payload.model_dump()},
        )
    ).scalar_one()
    return await get_collection(session, household_id, collection_id)


async def update_collection(
    session: AsyncSession,
    household_id: UUID,
    collection_id: UUID,
    payload: HouseholdDocumentCollectionUpdate,
) -> HouseholdDocumentCollection:
    current = await require_collection(session, household_id, collection_id, lock=True)
    changes = payload.model_dump(exclude_unset=True)
    if "kind" in changes and changes["kind"] != current.kind:
        # Verhindert ein stilles Verstecken vorhandener Mitgliedschaften.
        raise HTTPException(422, "household_document_collection_kind_immutable")
    try:
        merged = HouseholdDocumentCollectionCreate.model_validate(
            {**current.model_dump(), **changes}
        )
    except ValidationError:
        raise HTTPException(422, "household_document_collection_invalid_filters") from None
    if merged != current:
        await session.execute(
            text(
                "update household_document_collections set "
                "name = :name, description = :description, "
                "tag = :tag, doc_type = :doc_type, query = :query, updated_at = now() "
                "where household_id = :household_id and id = :collection_id"
            ),
            {**_params(household_id, collection_id), **merged.model_dump(exclude={"kind"})},
        )
    return await get_collection(session, household_id, collection_id)


async def delete_collection(session: AsyncSession, household_id: UUID, collection_id: UUID) -> None:
    result = await session.execute(
        text(
            "delete from household_document_collections "
            "where household_id = :household_id and id = :collection_id returning id"
        ),
        _params(household_id, collection_id),
    )
    if result.scalar_one_or_none() is None:
        raise not_found()


async def set_membership(
    session: AsyncSession,
    household_id: UUID,
    collection_id: UUID,
    document_id: UUID,
    *,
    member: bool,
) -> None:
    collection = await require_collection(session, household_id, collection_id, lock=True)
    if collection.kind != "manual":
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_collection_smart_membership"
        )
    await _require_document(session, household_id, document_id, lock=True)
    params: dict[str, Any] = {
        **_params(household_id, collection_id),
        "document_id": str(document_id),
    }
    if member:
        sql = (
            "insert into household_document_collection_members "
            "(household_id, collection_id, document_id) "
            "values (:household_id, :collection_id, :document_id) "
            "on conflict (collection_id, document_id) do nothing returning id"
        )
    else:
        sql = (
            "delete from household_document_collection_members where household_id = :household_id "
            "and collection_id = :collection_id and document_id = :document_id returning id"
        )
    changed = (await session.execute(text(sql), params)).scalar_one_or_none() is not None
    if changed:
        await session.execute(
            text(
                "update household_document_collections set updated_at = now() "
                "where household_id = :household_id and id = :collection_id"
            ),
            _params(household_id, collection_id),
        )
