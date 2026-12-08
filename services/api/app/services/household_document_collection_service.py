"""Haushalts-DMS: Akten (als Baum) und ihre Mitgliedschaften.

Alle Abfragen laufen in der Haushaltssitzung des Nutzers (RLS). Akten
enthalten ausschliesslich Verweise bzw. Filter, keine Datei-Kopien. Lesen ist
auch in einer Nur-Lese-Sitzung (Thea) moeglich; die Routen fordern fuer jede
Aenderung Editierrechte an.

Baumregeln (Tiefe, Zyklen, Privatheit) prueft die Datenbank selbst
(household_document_collections_tree_check, household_document_members_scope_check);
hier werden deren Fehler in verstaendliche Antworten uebersetzt.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any
from uuid import UUID

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.household_document_collection import (
    CollectionPathItem,
    HouseholdDocumentCollection,
    HouseholdDocumentCollectionCreate,
    HouseholdDocumentCollectionUpdate,
)

_INPUT_COLUMNS = (
    "name, description, kind, tag, doc_type, query, payer_name, parent_id, "
    "health_person_id, reimbursement_source"
)
# Fehlercodes aus den Triggern und Constraints der Akten -> Antwort.
_CYCLE = "household_document_collection_cycle"
_LOCKED = "household_document_collection_scope_locked"
_PARENT = "household_document_collection_parent_invalid"
_DB_ERRORS: tuple[tuple[str, int, str], ...] = (
    (_CYCLE, 422, _CYCLE),
    ("household_document_collection_depth", 422, "household_document_collection_depth"),
    (_LOCKED, 409, _LOCKED),
    ("household_document_collection_scope", 409, "collection_scope_mismatch"),
    ("household_document_collections_parent_fk", 422, _PARENT),
    ("household_document_collections_not_self_check", 422, _CYCLE),
    ("household_document_collections_person_fk", 422, "insured_person_not_found"),
)


def smart_membership_sql(document_alias: str = "d", collection_alias: str = "c") -> str:
    """Mit denselben Regeln wie die DMS-Suche: Tag, Typ, Volltext und
    Kostentraeger in UND. Eine private intelligente Akte zeigt nur Belege ihrer
    Person, und Duplikate tauchen nie auf.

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
        f"or strpos(lower({d}.original_filename), lower({c}.query)) > 0) "
        f"and ({c}.health_person_id is null or {d}.health_person_id = {c}.health_person_id) "
        f"and {d}.duplicate_of_id is null "
        f"and ({c}.payer_name is null or {payer_match_sql(d, c)})"
    )


def payer_match_sql(document_alias: str = "d", collection_alias: str = "c") -> str:
    """Kostentraeger eines Belegs, verlaesslich bestimmt (wie bisher die
    intelligenten Erstattungsordner): ein entschiedener Bescheid zum Beleg,
    sonst die bestaetigte Auslese."""
    d, c = document_alias, collection_alias
    decided = (
        "select 1 from reimbursement_submissions s "
        "join reimbursement_payers p on p.id = s.payer_id and p.household_id = s.household_id "
        "where s.household_id = r.household_id and s.source_document_id = r.id "
        "and s.decision_source = 'document' and s.status = 'decided'"
    )
    return (
        "exists (select 1 from reimbursement_documents r "
        f"where r.household_document_id = {d}.id and r.household_id = {d}.household_id "
        "and r.processing_status <> 'duplicate' and ("
        f"exists ({decided} and lower(btrim(p.name)) = lower(btrim({c}.payer_name))) "
        # Ohne entschiedenen Bescheid zaehlt die bestaetigte Auslese.
        f"or (not exists ({decided}) and exists (select 1 from document_extractions e "
        "where e.document_id = r.id and e.household_id = r.household_id "
        "and e.confirmed_at is not null "
        f"and lower(btrim(e.confirmed_data->>'payer_name')) = lower(btrim({c}.payer_name))))))"
    )


def membership_sql(document_alias: str = "d", collection_alias: str = "c") -> str:
    d, c = document_alias, collection_alias
    return (
        f"({c}.kind = 'manual' and exists (select 1 from household_document_collection_members m "
        f"where m.household_id = {c}.household_id and m.collection_id = {c}.id "
        f"and m.document_id = {d}.id) "
        f"or ({c}.kind = 'smart' and {smart_membership_sql(d, c)}))"
    )


def subtree_ids_sql(root_param: str = ":collection_id") -> str:
    """IDs einer Akte und aller (fuer den Nutzer sichtbaren) Unterakten."""
    return (
        "with recursive subtree(id, lvl) as ("
        f"select c.id, 1 from household_document_collections c "
        f"where c.household_id = :household_id and c.id = {root_param} "
        "union all "
        "select c.id, s.lvl + 1 from household_document_collections c "
        "join subtree s on c.parent_id = s.id "
        "where c.household_id = :household_id and s.lvl < 16) "
        "select id from subtree"
    )


def subtree_membership_sql(document_alias: str = "d") -> str:
    """Dokument liegt in der Akte :collection_id oder einer ihrer Unterakten."""
    d = document_alias
    return (
        "exists (select 1 from household_document_collections c "
        f"where c.household_id = {d}.household_id and c.id in ({subtree_ids_sql()}) "
        f"and {membership_sql(d, 'c')})"
    )


def source_tree_ids_sql() -> str:
    """IDs aller Quellakten fuer Erstattungen des Haushalts und ihrer Unterakten."""
    return (
        "with recursive source_tree(id, lvl) as ("
        "select c.id, 1 from household_document_collections c "
        "where c.household_id = :household_id and c.kind = 'manual' and c.reimbursement_source "
        "union all "
        "select c.id, s.lvl + 1 from household_document_collections c "
        "join source_tree s on c.parent_id = s.id "
        "where c.household_id = :household_id and s.lvl < 16) "
        "select id from source_tree"
    )


def in_source_tree_sql(document_alias: str = "d") -> str:
    """Liegt das Dokument in einer Quellakte (oder Unterakte) - abgelegt von
    einem Nutzer oder dem Umzug, nicht von der KI-Ablage?"""
    d = document_alias
    return (
        "exists (select 1 from household_document_collection_members m "
        f"where m.household_id = {d}.household_id and m.document_id = {d}.id "
        f"and m.origin <> 'ai' and m.collection_id in ({source_tree_ids_sql()}))"
    )


# Manuelle Zaehler laufen ausschliesslich ueber den Mitgliedschaftsindex.
_CARDINALITY = (
    "case when c.kind = 'manual' then (select count(*) "
    "from household_document_collection_members m where m.household_id = c.household_id "
    "and m.collection_id = c.id) else (select count(*) from household_documents d "
    f"where d.household_id = c.household_id and {smart_membership_sql()}) end as document_count"
)
_COLLECTION_SELECT = (
    "select c.id, c.name, c.description, c.kind, c.tag, c.doc_type, c.query, c.payer_name, "
    "c.parent_id, c.health_person_id, c.reimbursement_source, c.origin, "
    "(select p.display_name from health_insured_persons p where p.id = c.health_person_id "
    "  and p.household_id = c.household_id) as health_person_name, "
    f"c.created_at, c.updated_at, {_CARDINALITY} from household_document_collections c "
    "where c.household_id = :household_id"
)
# Dokumente einer Akte samt Unterakten, ohne Duplikate (nur manuelle Akten).
_TOTALS = (
    "with recursive tree(root_id, id, lvl) as ("
    "select c.id, c.id, 1 from household_document_collections c "
    "where c.household_id = :household_id and c.kind = 'manual' "
    "union all "
    "select t.root_id, c.id, t.lvl + 1 from household_document_collections c "
    "join tree t on c.parent_id = t.id where c.household_id = :household_id and t.lvl < 16) "
    "select t.root_id, count(distinct m.document_id) as total "
    "from tree t join household_document_collection_members m "
    "on m.collection_id = t.id and m.household_id = :household_id "
    "join household_documents d on d.id = m.document_id and d.household_id = m.household_id "
    "and d.duplicate_of_id is null "
    "group by t.root_id"
)


def not_found() -> HTTPException:
    return HTTPException(404, "household_document_collection_not_found")


def _params(household_id: UUID, collection_id: UUID) -> dict[str, str]:
    return {"household_id": str(household_id), "collection_id": str(collection_id)}


def translate_db_error(exc: DBAPIError) -> HTTPException | None:
    message = str(exc.orig) if exc.orig is not None else str(exc)
    for marker, status_code, detail in _DB_ERRORS:
        if marker in message:
            return HTTPException(status_code, detail)
    return None


async def _guarded(session: AsyncSession, statement: str, params: dict[str, Any]) -> Any:
    """Schreibt in einem Savepoint und uebersetzt Baum- und Bereichsfehler."""
    try:
        async with session.begin_nested():
            return await session.execute(text(statement), params)
    except DBAPIError as exc:
        translated = translate_db_error(exc)
        if translated is None:
            raise
        raise translated from None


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
) -> Any:
    found = (
        await session.execute(
            text(
                "select id, health_person_id, "
                "coalesce(health_detection->>'outcome', '') = 'suggested' as suggested "
                "from household_documents "
                "where household_id = :household_id and id = :document_id"
                + (" for key share" if lock else "")
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if found is None:
        raise HTTPException(404, "household_document_not_found")
    return found


def attach_paths(
    items: Iterable[HouseholdDocumentCollection],
) -> list[HouseholdDocumentCollection]:
    """Setzt path (Vorfahren) und child_count aus der sichtbaren Liste."""
    collections = list(items)
    by_id = {item.id: item for item in collections}
    children: dict[UUID, int] = {}
    for item in collections:
        if item.parent_id is not None:
            children[item.parent_id] = children.get(item.parent_id, 0) + 1
    result: list[HouseholdDocumentCollection] = []
    for item in collections:
        path: list[CollectionPathItem] = []
        seen = {item.id}
        parent_id = item.parent_id
        while parent_id is not None and parent_id in by_id and parent_id not in seen:
            seen.add(parent_id)
            parent = by_id[parent_id]
            path.append(CollectionPathItem(id=parent.id, name=parent.name))
            parent_id = parent.parent_id
        path.reverse()
        result.append(
            item.model_copy(update={"path": path, "child_count": children.get(item.id, 0)})
        )
    return result


async def _all_collections(
    session: AsyncSession, household_id: UUID
) -> list[HouseholdDocumentCollection]:
    params = {"household_id": str(household_id)}
    rows = (
        await session.execute(text(_COLLECTION_SELECT + " order by lower(c.name), c.id"), params)
    ).all()
    totals = {
        str(row.root_id): int(row.total)
        for row in (await session.execute(text(_TOTALS), params)).all()
    }
    items = []
    for row in rows:
        data = dict(row._mapping)
        data["total_count"] = (
            totals.get(str(row.id), 0) if row.kind == "manual" else int(row.document_count)
        )
        items.append(HouseholdDocumentCollection.model_validate(data))
    return attach_paths(items)


async def list_collections(
    session: AsyncSession,
    household_id: UUID,
    *,
    document_id: UUID | None = None,
    reimbursement_source: bool | None = None,
) -> list[HouseholdDocumentCollection]:
    """Alle sichtbaren Akten inkl. Zaehler und Pfad; optional nur die Akten
    eines Dokuments oder nur Quellakten fuer Erstattungen."""
    items = await _all_collections(session, household_id)
    if document_id is not None:
        await _require_document(session, household_id, document_id)
        member_ids = {
            str(value)
            for value in (
                await session.scalars(
                    text(
                        "select c.id from household_document_collections c "
                        "where c.household_id = :household_id and exists ("
                        "select 1 from household_documents d where d.household_id = c.household_id "
                        f"and d.id = :document_id and {membership_sql()})"
                    ),
                    {"household_id": str(household_id), "document_id": str(document_id)},
                )
            ).all()
        }
        items = [item for item in items if str(item.id) in member_ids]
    if reimbursement_source is not None:
        items = [item for item in items if item.reimbursement_source == reimbursement_source]
    return items


async def get_collection(
    session: AsyncSession, household_id: UUID, collection_id: UUID
) -> HouseholdDocumentCollection:
    for item in await _all_collections(session, household_id):
        if item.id == collection_id:
            return item
    raise not_found()


async def _require_manageable_person(
    session: AsyncSession, household_id: UUID, person_id: UUID
) -> None:
    allowed = (
        await session.execute(
            text(
                "select exists (select 1 from health_insured_persons p "
                "where p.household_id = :household_id and p.id = :person_id and p.is_active) "
                "and coalesce(health_can_manage_person(:person_id), false)"
            ),
            {"household_id": str(household_id), "person_id": str(person_id)},
        )
    ).scalar_one()
    if not allowed:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "health_person_not_manageable")


async def can_set_reimbursement_source(session: AsyncSession, household_id: UUID) -> bool:
    """Quellakten machen Belege privat - das darf der Owner oder wer alle
    aktiven versicherten Personen verwalten darf."""
    return bool(
        (
            await session.execute(
                text(
                    "select coalesce(current_household_role() = 'owner', false) or not exists ("
                    "select 1 from health_insured_persons p where p.household_id = :household_id "
                    "and p.is_active and not coalesce(health_can_manage_person(p.id), false))"
                ),
                {"household_id": str(household_id)},
            )
        ).scalar_one()
    )


async def _require_source_permission(session: AsyncSession, household_id: UUID) -> None:
    if not await can_set_reimbursement_source(session, household_id):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "reimbursement_source_forbidden")


async def create_collection(
    session: AsyncSession,
    household_id: UUID,
    payload: HouseholdDocumentCollectionCreate,
    *,
    origin: str = "user",
    ai_run_id: UUID | None = None,
) -> HouseholdDocumentCollection:
    if payload.health_person_id is not None:
        await _require_manageable_person(session, household_id, payload.health_person_id)
    if payload.reimbursement_source:
        await _require_source_permission(session, household_id)
    if payload.parent_id is not None:
        await require_collection(session, household_id, payload.parent_id)
    result = await _guarded(
        session,
        "insert into household_document_collections "
        f"(household_id, {_INPUT_COLUMNS}, origin, ai_run_id) "
        "values (:household_id, :name, :description, :kind, :tag, :doc_type, :query, "
        ":payer_name, :parent_id, :health_person_id, :reimbursement_source, :origin, :ai_run_id) "
        "returning id",
        {
            "household_id": str(household_id),
            **payload.model_dump(),
            "parent_id": str(payload.parent_id) if payload.parent_id else None,
            "health_person_id": str(payload.health_person_id) if payload.health_person_id else None,
            "origin": origin,
            "ai_run_id": str(ai_run_id) if ai_run_id else None,
        },
    )
    return await get_collection(session, household_id, result.scalar_one())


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
    if changes.get("reimbursement_source") is None:
        changes.pop("reimbursement_source", None)
    try:
        merged = HouseholdDocumentCollectionCreate.model_validate(
            {**current.model_dump(), **changes}
        )
    except ValidationError:
        raise HTTPException(422, "household_document_collection_invalid_filters") from None
    if merged.reimbursement_source != current.reimbursement_source:
        await _require_source_permission(session, household_id)
    if merged.parent_id is not None and merged.parent_id != current.parent_id:
        await require_collection(session, household_id, merged.parent_id)
    if merged != current:
        await _guarded(
            session,
            "update household_document_collections set "
            "name = :name, description = :description, "
            "tag = :tag, doc_type = :doc_type, query = :query, payer_name = :payer_name, "
            "parent_id = :parent_id, reimbursement_source = :reimbursement_source, "
            "updated_at = now() "
            "where household_id = :household_id and id = :collection_id",
            {
                **_params(household_id, collection_id),
                **merged.model_dump(exclude={"kind", "health_person_id"}),
                "parent_id": str(merged.parent_id) if merged.parent_id else None,
            },
        )
    return await get_collection(session, household_id, collection_id)


async def delete_collection(
    session: AsyncSession, household_id: UUID, collection_id: UUID, *, recursive: bool = False
) -> int:
    """Loescht die Akte; mit recursive auch alle sichtbaren Unterakten. Die
    Dokumente bleiben. Ohne recursive ruecken die sichtbaren direkten
    Unterakten eine Ebene nach oben. Unsichtbare (private) Unterakten landen
    ueber den Fremdschluessel (set null) auf der obersten Ebene."""
    await require_collection(session, household_id, collection_id, lock=True)
    params = _params(household_id, collection_id)
    if recursive:
        ids = [
            str(value)
            for value in (await session.scalars(text(subtree_ids_sql()), params)).all()
        ]
    else:
        # Der Baum-Trigger prueft das Umhaengen wie jedes andere (Bereich, Tiefe).
        await _guarded(
            session,
            "update household_document_collections child "
            "set parent_id = parent.parent_id, updated_at = now() "
            "from household_document_collections parent "
            "where parent.household_id = :household_id and parent.id = :collection_id "
            "and child.household_id = :household_id and child.parent_id = parent.id",
            params,
        )
        ids = [str(collection_id)]
    result = await session.execute(
        text(
            "delete from household_document_collections "
            "where household_id = :household_id and id = any(:ids) returning id"
        ),
        {"household_id": str(household_id), "ids": ids},
    )
    deleted = len(result.all())
    if deleted == 0:
        raise not_found()
    return deleted


async def set_membership(
    session: AsyncSession,
    household_id: UUID,
    collection_id: UUID,
    document_id: UUID,
    *,
    member: bool,
    origin: str = "user",
    ai_run_id: UUID | None = None,
) -> bool:
    collection = await require_collection(session, household_id, collection_id, lock=True)
    if collection.kind != "manual":
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_collection_smart_membership"
        )
    document = await _require_document(session, household_id, document_id, lock=True)
    if member and document.suggested:
        # Erst entscheiden, ob es ein Gesundheitsbeleg ist.
        raise HTTPException(status.HTTP_409_CONFLICT, "household_document_health_suggestion_open")
    params: dict[str, Any] = {
        **_params(household_id, collection_id),
        "document_id": str(document_id),
        "origin": origin,
        "ai_run_id": str(ai_run_id) if ai_run_id else None,
    }
    if member:
        sql = (
            "insert into household_document_collection_members "
            "(household_id, collection_id, document_id, origin, ai_run_id) "
            "values (:household_id, :collection_id, :document_id, :origin, :ai_run_id) "
            "on conflict (collection_id, document_id) do nothing returning id"
        )
    else:
        sql = (
            "delete from household_document_collection_members where household_id = :household_id "
            "and collection_id = :collection_id and document_id = :document_id returning id"
        )
    changed = (await _guarded(session, sql, params)).scalar_one_or_none() is not None
    if changed:
        await session.execute(
            text(
                "update household_document_collections set updated_at = now() "
                "where household_id = :household_id and id = :collection_id"
            ),
            _params(household_id, collection_id),
        )
    return changed


async def collection_person(
    session: AsyncSession, household_id: UUID, collection_id: UUID
) -> UUID | None:
    value = await session.scalar(
        text(
            "select health_person_id from household_document_collections "
            "where household_id = :household_id and id = :collection_id"
        ),
        _params(household_id, collection_id),
    )
    return UUID(str(value)) if value is not None else None


async def set_reimbursement_sources(
    session: AsyncSession, household_id: UUID, collection_ids: list[UUID]
) -> list[HouseholdDocumentCollection]:
    """Setzt alle Quellakten in einem Schritt (nur sichtbare, manuelle Akten)."""
    await _require_source_permission(session, household_id)
    wanted = {str(item) for item in collection_ids}
    if wanted:
        found = {
            str(value)
            for value in (
                await session.scalars(
                    text(
                        "select id from household_document_collections "
                        "where household_id = :household_id and id = any(:ids) and kind = 'manual'"
                    ),
                    {"household_id": str(household_id), "ids": sorted(wanted)},
                )
            ).all()
        }
        if found != wanted:
            raise HTTPException(422, "household_document_collection_parent_invalid")
    await session.execute(
        text(
            "update household_document_collections set reimbursement_source = "
            "(id = any(:ids)), updated_at = now() "
            "where household_id = :household_id and kind = 'manual' "
            "and reimbursement_source is distinct from (id = any(:ids))"
        ),
        {"household_id": str(household_id), "ids": sorted(wanted)},
    )
    return await list_collections(session, household_id, reimbursement_source=True)
