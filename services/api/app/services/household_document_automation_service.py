"""Regelvorschläge und bewusst bestätigte, atomare DMS-Stapeländerungen."""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.household_document import DOCUMENT_TAG_LIMIT, normalize_document_tags
from app.schemas.household_document_automation import (
    AUTOMATION_BATCH_LIMIT,
    AUTOMATION_RULE_LIMIT,
    AutomationApply,
    AutomationApplyResult,
    AutomationPreview,
    AutomationPreviewItem,
    AutomationRule,
    AutomationRuleInput,
    AutomationRuleUpdate,
)
from app.services import household_document_collection_service as collections
from app.services.household_document_queries import GENERAL_ONLY

_RULES = "household_document_automation_rules"
_COLUMNS = (
    "r.id, r.name, r.active, r.match_doc_type, r.match_tag, r.match_text, "
    "r.collection_id, r.add_tags, r.created_at, r.updated_at, c.name as collection_name"
)
_RULE_SELECT = (
    f"select {_COLUMNS} from {_RULES} r "
    "left join household_document_collections c "
    "on c.household_id = r.household_id and c.id = r.collection_id "
    "where r.household_id = :household_id"
)


def rule_match_sql(document_alias: str = "d", rule_alias: str = "r") -> str:
    """Dieselbe UND-Bedingung für Vorschläge, Vorschau und Ausführung.

    Die Aliase kommen ausschließlich aus dem Quellcode; der Vergleich mit
    Nutzereingaben ist literal (kein LIKE/Regex aus einer Regel).
    """
    d, r = document_alias, rule_alias
    return (
        f"({r}.match_doc_type is null or {d}.doc_type = {r}.match_doc_type) "
        f"and ({r}.match_tag is null or exists (select 1 from unnest({d}.tags) t(value) "
        f"where lower(t.value) = lower({r}.match_tag))) "
        f"and ({r}.match_text is null "
        f"or strpos(lower({d}.title), lower({r}.match_text)) > 0 "
        f"or strpos(lower({d}.original_filename), lower({r}.match_text)) > 0 "
        f"or exists (select 1 from household_document_pages p "
        f"where p.household_id = {d}.household_id and p.document_id = {d}.id "
        f"and strpos(lower(p.text), lower({r}.match_text)) > 0))"
    )


_ADD_COLLECTION = (
    "(r.collection_id is not null and not exists (select 1 "
    "from household_document_collection_members m "
    "where m.household_id = d.household_id and m.document_id = d.id "
    "and m.collection_id = r.collection_id))"
)
_NEW_TAGS = (
    "(select count(*) from unnest(r.add_tags) a(value) where not exists "
    "(select 1 from unnest(d.tags) t(value) where lower(t.value) = lower(a.value)))"
)
_PREVIEW_SELECT = (
    f"select d.id, d.title, d.updated_at, d.tags, {_ADD_COLLECTION} as add_to_collection "
    f"from household_documents d join {_RULES} r on r.household_id = d.household_id "
    "and r.id = :rule_id where d.household_id = :household_id "
    # Regeln ordnen allgemeine Akten und Schlagworte zu; Gesundheitsbelege und
    # offene Vorschlaege bleiben aussen vor (auch kein Textabgleich ueber sie).
    f"and d.status = 'ready' and r.active and {GENERAL_ONLY} "
    f"and {rule_match_sql()} and ({_ADD_COLLECTION} or {_NEW_TAGS} > 0)"
)


def _params(household_id: UUID, rule_id: UUID) -> dict[str, str]:
    return {"household_id": str(household_id), "rule_id": str(rule_id)}


def _rule(row: Any) -> AutomationRule:
    return AutomationRule.model_validate(dict(row._mapping))


def _conflict() -> HTTPException:
    return HTTPException(409, "document_automation_preview_stale")


async def _get_rule(
    session: AsyncSession, household_id: UUID, rule_id: UUID, *, lock: bool = False
) -> AutomationRule:
    row = (
        await session.execute(
            text(_RULE_SELECT + " and r.id = :rule_id" + (" for update of r" if lock else "")),
            _params(household_id, rule_id),
        )
    ).first()
    if row is None:
        raise HTTPException(404, "document_automation_rule_not_found")
    return _rule(row)


async def list_rules(session: AsyncSession, household_id: UUID) -> list[AutomationRule]:
    result = await session.execute(
        text(_RULE_SELECT + " order by lower(r.name), r.id limit :limit"),
        {"household_id": str(household_id), "limit": AUTOMATION_RULE_LIMIT},
    )
    return [_rule(row) for row in result.all()]


async def _lock_collection(
    session: AsyncSession, household_id: UUID, collection_id: UUID | None
) -> None:
    if collection_id is not None:
        collection = await collections.require_collection(
            session, household_id, collection_id, lock=True
        )
        if collection.kind != "manual":
            raise HTTPException(422, "household_document_collection_smart_membership")


def _input_params(payload: AutomationRuleInput) -> dict[str, Any]:
    params = payload.model_dump(exclude={"expected_updated_at"})
    if payload.collection_id is not None:
        params["collection_id"] = str(payload.collection_id)
    return params


async def create_rule(
    session: AsyncSession, household_id: UUID, payload: AutomationRuleInput
) -> AutomationRule:
    await _lock_collection(session, household_id, payload.collection_id)
    count = (
        await session.execute(
            text(f"select count(*) from {_RULES} where household_id = :household_id"),
            {"household_id": str(household_id)},
        )
    ).scalar_one()
    if count >= AUTOMATION_RULE_LIMIT:
        raise HTTPException(422, "document_automation_rule_limit")
    row = (
        await session.execute(
            text(
                f"insert into {_RULES} (household_id, name, active, match_doc_type, "
                "match_tag, match_text, collection_id, add_tags) values "
                "(:household_id, :name, :active, :match_doc_type, :match_tag, "
                ":match_text, :collection_id, cast(:add_tags as varchar(48)[])) "
                "on conflict do nothing returning id"
            ),
            {"household_id": str(household_id), **_input_params(payload)},
        )
    ).first()
    if row is None:
        raise HTTPException(409, "document_automation_name_taken")
    return await _get_rule(session, household_id, UUID(str(row.id)))


async def update_rule(
    session: AsyncSession, household_id: UUID, rule_id: UUID, payload: AutomationRuleUpdate
) -> AutomationRule:
    # Reihenfolge bleibt Sammlung -> Regel -> Dokument, auch bei Löschung
    # einer Sammlung, deren abhängige Regeln kaskadierend entfernt werden.
    await _lock_collection(session, household_id, payload.collection_id)
    current = await _get_rule(session, household_id, rule_id, lock=True)
    if current.updated_at != payload.expected_updated_at:
        raise _conflict()
    try:
        await session.execute(
            text(
                f"update {_RULES} set name = :name, active = :active, "
                "match_doc_type = :match_doc_type, match_tag = :match_tag, "
                "match_text = :match_text, collection_id = :collection_id, "
                "add_tags = cast(:add_tags as varchar(48)[]), updated_at = now() "
                "where household_id = :household_id and id = :rule_id"
            ),
            {**_params(household_id, rule_id), **_input_params(payload)},
        )
    except IntegrityError:
        raise HTTPException(409, "document_automation_name_taken") from None
    return await _get_rule(session, household_id, rule_id)


async def delete_rule(session: AsyncSession, household_id: UUID, rule_id: UUID) -> None:
    result = await session.execute(
        text(
            f"delete from {_RULES} where household_id = :household_id "
            "and id = :rule_id returning id"
        ),
        _params(household_id, rule_id),
    )
    if result.scalar_one_or_none() is None:
        raise HTTPException(404, "document_automation_rule_not_found")


def preview_item(row: Any, rule: AutomationRule) -> AutomationPreviewItem:
    current = normalize_document_tags(row.tags)
    existing = {tag.lower() for tag in current}
    additions = [tag for tag in rule.add_tags if tag.lower() not in existing]
    return AutomationPreviewItem(
        id=row.id,
        title=row.title,
        updated_at=row.updated_at,
        current_tags=current,
        add_tags=additions,
        add_to_collection=bool(row.add_to_collection),
        tag_limit_reached=len(current) + len(additions) > DOCUMENT_TAG_LIMIT,
    )


async def preview_rule(
    session: AsyncSession, household_id: UUID, rule_id: UUID
) -> AutomationPreview:
    rule = await _get_rule(session, household_id, rule_id)
    if not rule.active:
        raise HTTPException(409, "document_automation_rule_inactive")
    result = await session.execute(
        text(
            _PREVIEW_SELECT
            + f" order by (cardinality(d.tags) + {_NEW_TAGS} > {DOCUMENT_TAG_LIMIT}), "
            "d.created_at desc, d.id limit :limit"
        ),
        {**_params(household_id, rule_id), "limit": AUTOMATION_BATCH_LIMIT + 1},
    )
    rows = result.all()
    return AutomationPreview(
        rule=rule,
        documents=[preview_item(row, rule) for row in rows[:AUTOMATION_BATCH_LIMIT]],
        has_more=len(rows) > AUTOMATION_BATCH_LIMIT,
    )


async def apply_rule(
    session: AsyncSession, household_id: UUID, rule_id: UUID, payload: AutomationApply
) -> AutomationApplyResult:
    """Sperren und erneut lesen, bevor irgendeine fachliche Änderung erfolgt."""
    initial = await _get_rule(session, household_id, rule_id)
    await _lock_collection(session, household_id, initial.collection_id)
    rule = await _get_rule(session, household_id, rule_id, lock=True)
    if (
        not rule.active
        or rule.updated_at != payload.expected_rule_updated_at
        or rule.collection_id != initial.collection_id
    ):
        raise _conflict()
    expected = {doc.id: doc for doc in payload.documents}
    result = await session.execute(
        text(
            _PREVIEW_SELECT + " and d.id = any(cast(:ids as uuid[])) order by d.id for update of d"
        ),
        {**_params(household_id, rule_id), "ids": [str(doc_id) for doc_id in expected]},
    )
    items = [preview_item(row, rule) for row in result.all()]
    if len(items) != len(expected) or any(
        item.updated_at != expected[item.id].updated_at
        or item.add_to_collection != expected[item.id].add_to_collection
        or item.add_tags != expected[item.id].add_tags
        or item.tag_limit_reached
        for item in items
    ):
        raise _conflict()

    collection_ids = [str(item.id) for item in items if item.add_to_collection]
    collection_count = 0
    if collection_ids and rule.collection_id is not None:
        inserted = await session.execute(
            text(
                "insert into household_document_collection_members "
                "(household_id, collection_id, document_id) "
                "select cast(:household_id as uuid), cast(:collection_id as uuid), id "
                "from unnest(cast(:ids as uuid[])) t(id) "
                "on conflict (collection_id, document_id) do nothing returning id"
            ),
            {
                "household_id": str(household_id),
                "collection_id": str(rule.collection_id),
                "ids": collection_ids,
            },
        )
        collection_count = len(inserted.all())
        if collection_count:
            await session.execute(
                text(
                    "update household_document_collections set updated_at = now() "
                    "where household_id = :household_id and id = :collection_id"
                ),
                {"household_id": str(household_id), "collection_id": str(rule.collection_id)},
            )
    tags_count = 0
    for item in items:
        if item.add_tags:
            tags_count += len(item.add_tags)
            await session.execute(
                text(
                    "update household_documents set tags = cast(:tags as varchar(48)[]), "
                    "updated_at = now() where household_id = :household_id and id = :document_id"
                ),
                {
                    "household_id": str(household_id),
                    "document_id": str(item.id),
                    "tags": [*item.current_tags, *item.add_tags],
                },
            )
    return AutomationApplyResult(
        document_count=len(items), collection_count=collection_count, tags_count=tags_count
    )
