"""KI-Ablage anwenden und zuruecknehmen - ohne KI.

Ein Baustein fuer API (unter der RLS des Nutzers) und Worker (ohne RLS, darum
nennt jede Abfrage den Haushalt ausdruecklich). Die Bereichsregeln - private
Akten nur fuer Belege derselben Person, Duplikate nur im selben Bereich,
Baumtiefe, Zyklen - erzwingen die Trigger in 0001_schema.sql in beiden Faellen.

Jede tatsaechliche Aenderung wird eine Zeile in household_document_ai_changes
(nur anhaengen). Rueckgaengig ist eine neue Zeile kind=revert, die auf die
zurueckgenommene zeigt; zurueckgenommen wird nur, solange der aktuelle Wert
noch dem Nachher-Wert entspricht. Sonst bleibt die Aenderung stehen
(revert_status conflict), etwa weil der Nutzer den Titel inzwischen selbst
geaendert hat.

Von Hand Gesetztes fasst die Ablage nie an:
  * Titel nur bei title_source file/model; Altbestand (NULL) nur, solange er
    dem Dateinamen entspricht und kein Nutzer ihn je geaendert hat
  * Typ nur bei doc_type_source NULL/rule/model und nie ueber die Grenze der
    Typen mit Vertragsfeldern - deren Auslese laeuft bei der Verarbeitung
  * Datum nur, wenn leer oder von Regel/Modell
  * Tags werden nur ergaenzt
  * Einsortiert wird nur ein Dokument ohne Akte von Nutzer oder Umzug
Verglichen wird feldweise mit dem Schnappschuss von vor dem Modellaufruf:
updated_at taugt dafuer nicht, der Suchtrigger aendert es bei jedem Schreiben.
"""

from __future__ import annotations

import json
import unicodedata
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any, Literal
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.household_document import (
    DOC_TYPES,
    DOCUMENT_TAG_LIMIT,
    FIELD_DOC_TYPES,
    normalize_document_tag,
)
from app.schemas.household_document_collection import (
    COLLECTION_MAX_DEPTH,
    COLLECTION_NAME_MAX_LENGTH,
    clean_collection_name,
)

ChangeOrigin = Literal["ai", "thea", "migration"]
RunOrigin = Literal["auto", "request", "assistant"]
FilingOutcome = Literal["requested", "applied", "no_change", "skipped", "failed", "reverted"]
ApplyOutcome = Literal["applied", "no_change", "skipped"]

# Muss zum Check auf household_documents.title in 0001_schema.sql passen.
TITLE_MAX_LENGTH = 200
_EDITABLE_SOURCES = frozenset({"rule", "model"})
_LOCK_KEY = "dms-collections:{household_id}"


class OrganizeError(Exception):
    """Ein Teil des Plans laesst sich nicht anwenden (Code fuer reason)."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


# ---------------------------------------------------------------- Grundlagen


def _h(household_id: UUID) -> dict[str, str]:
    return {"household_id": str(household_id)}


def _json(value: dict[str, Any] | None) -> str | None:
    if value is None:
        return None
    return json.dumps(value, ensure_ascii=False, default=_default)


def _default(value: Any) -> Any:
    if isinstance(value, date | datetime):
        return value.isoformat()
    if isinstance(value, UUID):
        return str(value)
    raise TypeError(f"nicht serialisierbar: {type(value).__name__}")


def default_title(filename: str) -> str:
    """Wie household_document_service._default_title: Dateiname ohne Endung."""
    stem = filename.rsplit(".", 1)[0].strip() if "." in filename else filename.strip()
    return (stem or "Dokument")[:TITLE_MAX_LENGTH]


_FOLD = str.maketrans({"ä": "ae", "ö": "oe", "ü": "ue"})


def normalize_name(value: str) -> str:
    """Vergleichsschluessel fuer Aktennamen: NFKC, casefold (ß -> ss), Umlaute
    ausgeschrieben, Leerraum zusammengefasst. "Ärzte" == "aerzte"."""
    folded = unicodedata.normalize("NFKC", value).casefold()
    folded = unicodedata.normalize("NFC", folded).translate(_FOLD)
    return " ".join(folded.split())


def clean_title(value: str) -> str | None:
    title = " ".join(unicodedata.normalize("NFC", value).split())
    if not title or not title.isprintable():
        return None
    return title[:TITLE_MAX_LENGTH].rstrip()


def clean_tags(values: Iterable[str]) -> list[str]:
    tags: dict[str, str] = {}
    for value in values:
        try:
            tag = normalize_document_tag(value)
        except ValueError:
            continue
        tags.setdefault(tag.casefold(), tag)
    return list(tags.values())


async def lock_tree(session: AsyncSession, household_id: UUID) -> None:
    """Derselbe Advisory-Schluessel wie household_document_collections_tree_check."""
    await session.execute(
        text("select pg_advisory_xact_lock(hashtextextended(:key, 0))"),
        {"key": _LOCK_KEY.format(household_id=household_id)},
    )


async def mark_change_origin(
    session: AsyncSession, origin: ChangeOrigin, run_id: UUID | None
) -> None:
    """Etikett fuer den Dokumentverlauf, transaktionslokal (siehe
    household_document_history_capture: nur bekannte Werte, nur Laeufe des
    Haushalts)."""
    await session.execute(
        text(
            "select set_config('app.change_origin', :origin, true), "
            "set_config('app.change_run_id', :run_id, true)"
        ),
        {"origin": origin, "run_id": str(run_id) if run_id else ""},
    )


async def begin_run(
    session: AsyncSession,
    household_id: UUID,
    *,
    origin: RunOrigin,
    requested_by: UUID | None = None,
    ai_task_id: UUID | None = None,
    model_name: str | None = None,
    prompt_version: str | None = None,
) -> UUID:
    value = await session.scalar(
        text(
            "insert into household_document_ai_runs (household_id, origin, ai_task_id, "
            "requested_by, model_name, prompt_version) values (:household_id, :origin, "
            ":ai_task_id, :requested_by, :model_name, :prompt_version) returning id"
        ),
        {
            **_h(household_id),
            "origin": origin,
            "ai_task_id": str(ai_task_id) if ai_task_id else None,
            "requested_by": str(requested_by) if requested_by else None,
            "model_name": model_name,
            "prompt_version": prompt_version,
        },
    )
    return UUID(str(value))


async def journal(
    session: AsyncSession,
    household_id: UUID,
    run_id: UUID,
    kind: str,
    *,
    document_id: UUID | None = None,
    collection_id: UUID | None = None,
    before: dict[str, Any] | None = None,
    after: dict[str, Any] | None = None,
    reverts_change_id: UUID | None = None,
    revert_status: str | None = None,
) -> None:
    await session.execute(
        text(
            "insert into household_document_ai_changes (household_id, run_id, document_id, "
            "collection_id, kind, before, after, reverts_change_id, revert_status) values "
            "(:household_id, :run_id, :document_id, :collection_id, :kind, "
            "cast(:before as jsonb), cast(:after as jsonb), :reverts, :revert_status)"
        ),
        {
            **_h(household_id),
            "run_id": str(run_id),
            "document_id": str(document_id) if document_id else None,
            "collection_id": str(collection_id) if collection_id else None,
            "kind": kind,
            "before": _json(before),
            "after": _json(after),
            "reverts": str(reverts_change_id) if reverts_change_id else None,
            "revert_status": revert_status,
        },
    )


async def set_filing_state(
    session: AsyncSession,
    household_id: UUID,
    document_id: UUID,
    outcome: FilingOutcome,
    *,
    run_id: UUID | None = None,
    reason: str | None = None,
    possible_duplicate_of: UUID | None = None,
    model_name: str | None = None,
    prompt_version: str | None = None,
) -> None:
    await session.execute(
        text(
            "insert into household_document_ai_filing (document_id, household_id, outcome, "
            "run_id, reason, possible_duplicate_of, model_name, prompt_version, checked_at) "
            "select d.id, d.household_id, :outcome, :run_id, :reason, :possible, :model, "
            ":prompt_version, now() from household_documents d "
            "where d.household_id = :household_id and d.id = :document_id "
            "on conflict (document_id) do update set outcome = excluded.outcome, "
            "run_id = excluded.run_id, reason = excluded.reason, "
            "possible_duplicate_of = excluded.possible_duplicate_of, "
            "model_name = excluded.model_name, prompt_version = excluded.prompt_version, "
            "checked_at = excluded.checked_at"
        ),
        {
            **_h(household_id),
            "document_id": str(document_id),
            "outcome": outcome,
            "run_id": str(run_id) if run_id else None,
            "reason": reason[:64] if reason else None,
            "possible": str(possible_duplicate_of) if possible_duplicate_of else None,
            "model": model_name,
            "prompt_version": prompt_version,
        },
    )


# ---------------------------------------------------------------- Schnappschuss


@dataclass(frozen=True)
class Snapshot:
    """Felder eines Dokuments, wie die Ablage sie vorfindet."""

    id: UUID
    status: str
    title: str
    title_source: str | None
    original_filename: str
    doc_type: str | None
    doc_type_source: str | None
    document_date: date | None
    document_date_source: str | None
    tags: tuple[str, ...]
    filed_at: datetime | None
    health_person_id: UUID | None
    duplicate_of_id: UUID | None
    suggested: bool
    user_titled: bool
    created_at: datetime

    @property
    def title_editable(self) -> bool:
        if self.title_source in ("file", "model"):
            return True
        # Altbestand: nur der unveraenderte Dateiname, nie ein Nutzertitel.
        return (
            self.title_source is None
            and not self.user_titled
            and self.title == default_title(self.original_filename)
        )

    @property
    def doc_type_editable(self) -> bool:
        return self.doc_type_source is None or self.doc_type_source in _EDITABLE_SOURCES

    @property
    def date_editable(self) -> bool:
        if self.document_date is None:
            return True
        return self.document_date_source in _EDITABLE_SOURCES

    def same_fields(self, other: Snapshot) -> dict[str, bool]:
        return {
            "title": (self.title, self.title_source) == (other.title, other.title_source),
            "doc_type": (self.doc_type, self.doc_type_source)
            == (other.doc_type, other.doc_type_source),
            "document_date": (self.document_date, self.document_date_source)
            == (other.document_date, other.document_date_source),
        }


_SNAPSHOT = (
    "select d.id, d.status, d.title, d.title_source, d.original_filename, d.doc_type, "
    "d.doc_type_source, d.document_date, d.document_date_source, d.tags, d.filed_at, "
    "d.health_person_id, d.duplicate_of_id, d.created_at, "
    "coalesce(d.health_detection->>'outcome', '') = 'suggested' as suggested, "
    # Hat je ein Nutzer (ohne Etikett von Ablage, Thea oder Umzug) den Titel
    # geaendert? Dann ist auch ein Altbestandstitel seiner.
    "exists (select 1 from household_document_history h "
    "  where h.household_id = d.household_id and h.document_id = d.id "
    "  and h.event = 'document_updated' and h.facts->'fields' ? 'title' "
    "  and h.actor_user_id is not null and not (h.facts ? 'origin')) as user_titled "
    "from household_documents d where d.household_id = :household_id and d.id = :document_id"
)


def _snapshot(row: Any) -> Snapshot:
    return Snapshot(
        id=UUID(str(row.id)),
        status=str(row.status),
        title=str(row.title),
        title_source=row.title_source,
        original_filename=str(row.original_filename),
        doc_type=row.doc_type,
        doc_type_source=row.doc_type_source,
        document_date=row.document_date,
        document_date_source=row.document_date_source,
        tags=tuple(row.tags or ()),
        filed_at=row.filed_at,
        health_person_id=UUID(str(row.health_person_id)) if row.health_person_id else None,
        duplicate_of_id=UUID(str(row.duplicate_of_id)) if row.duplicate_of_id else None,
        suggested=bool(row.suggested),
        user_titled=bool(row.user_titled),
        created_at=row.created_at,
    )


async def load_snapshot(
    session: AsyncSession, household_id: UUID, document_id: UUID, *, lock: bool = False
) -> Snapshot | None:
    sql = _SNAPSHOT + (" for update of d" if lock else "")
    row = (
        await session.execute(
            text(sql), {**_h(household_id), "document_id": str(document_id)}
        )
    ).first()
    return _snapshot(row) if row is not None else None


# ---------------------------------------------------------------- Akten


@dataclass(frozen=True)
class Node:
    id: UUID
    name: str
    parent_id: UUID | None
    health_person_id: UUID | None
    kind: str
    origin: str


_NODE_COLUMNS = "id, name, parent_id, health_person_id, kind, origin"


def _node(row: Any) -> Node:
    return Node(
        id=UUID(str(row.id)),
        name=str(row.name),
        parent_id=UUID(str(row.parent_id)) if row.parent_id else None,
        health_person_id=UUID(str(row.health_person_id)) if row.health_person_id else None,
        kind=str(row.kind),
        origin=str(row.origin),
    )


async def get_node(session: AsyncSession, household_id: UUID, collection_id: UUID) -> Node | None:
    row = (
        await session.execute(
            text(
                f"select {_NODE_COLUMNS} from household_document_collections "
                "where household_id = :household_id and id = :collection_id"
            ),
            {**_h(household_id), "collection_id": str(collection_id)},
        )
    ).first()
    return _node(row) if row is not None else None


async def _children(
    session: AsyncSession, household_id: UUID, parent_id: UUID | None
) -> list[Node]:
    rows = (
        await session.execute(
            text(
                f"select {_NODE_COLUMNS} from household_document_collections "
                "where household_id = :household_id and kind = 'manual' "
                "and parent_id is not distinct from cast(:parent_id as uuid) "
                "order by created_at, id"
            ),
            {**_h(household_id), "parent_id": str(parent_id) if parent_id else None},
        )
    ).all()
    return [_node(row) for row in rows]


async def node_depth(session: AsyncSession, household_id: UUID, collection_id: UUID) -> int:
    """Ebene der Akte (oberste Ebene = 1)."""
    value = await session.scalar(
        text(
            "with recursive up(id, parent_id, lvl) as ("
            "  select id, parent_id, 1 from household_document_collections "
            "  where household_id = :household_id and id = :collection_id "
            "  union all select c.id, c.parent_id, up.lvl + 1 "
            "  from household_document_collections c join up on c.id = up.parent_id "
            # fest: Schutz gegen Zyklen in beschaedigten Daten, weit ueber der Tiefe
            "  where c.household_id = :household_id and up.lvl < 16"
            ") select max(lvl) from up"
        ),
        {**_h(household_id), "collection_id": str(collection_id)},
    )
    return int(value or 0)


def fits_scope(node: Node, person_id: UUID | None) -> bool:
    """Ein allgemeines Dokument nur in allgemeine Akten, ein Beleg von P auch
    in Ps private Akten."""
    return node.health_person_id is None or node.health_person_id == person_id


def _pick_sibling(siblings: Sequence[Node], key: str, person_id: UUID | None) -> Node | None:
    matches = [
        node
        for node in siblings
        if normalize_name(node.name) == key and fits_scope(node, person_id)
    ]
    # Fuer einen Beleg zuerst die private Akte derselben Person.
    matches.sort(key=lambda node: node.health_person_id is None)
    return matches[0] if matches else None


async def ensure_path(
    session: AsyncSession,
    household_id: UUID,
    *,
    parent_id: UUID | None,
    names: Sequence[str],
    person_id: UUID | None,
    run_id: UUID,
) -> tuple[UUID, list[UUID]]:
    """Findet oder legt den Pfad parent/names[0]/names[1]/... an.

    Geschwister werden ueber normalize_name gefunden. Neue Akten fuer einen
    Gesundheitsbeleg sind immer privat (Person des Belegs): so verraet kein
    Aktenname etwas an Mitglieder ohne Freigabe."""
    if not names:
        raise OrganizeError("collection_path_empty")
    await lock_tree(session, household_id)
    depth = 0
    if parent_id is not None:
        parent = await get_node(session, household_id, parent_id)
        if parent is None or parent.kind != "manual" or not fits_scope(parent, person_id):
            raise OrganizeError("collection_parent_invalid")
        depth = await node_depth(session, household_id, parent_id)
    if depth + len(names) > COLLECTION_MAX_DEPTH:
        raise OrganizeError("collection_depth")
    cleaned: list[str] = []
    for raw in names:
        try:
            cleaned.append(clean_collection_name(raw)[:COLLECTION_NAME_MAX_LENGTH].rstrip())
        except ValueError:
            raise OrganizeError("collection_name_invalid") from None
    current = parent_id
    created: list[UUID] = []
    for name in cleaned:
        found = _pick_sibling(
            await _children(session, household_id, current), normalize_name(name), person_id
        )
        if found is not None:
            current = found.id
            continue
        new_id = UUID(
            str(
                await session.scalar(
                    text(
                        "insert into household_document_collections (household_id, name, kind, "
                        "parent_id, health_person_id, origin, ai_run_id) values (:household_id, "
                        ":name, 'manual', :parent_id, :person_id, 'ai', :run_id) returning id"
                    ),
                    {
                        **_h(household_id),
                        "name": name,
                        "parent_id": str(current) if current else None,
                        "person_id": str(person_id) if person_id else None,
                        "run_id": str(run_id),
                    },
                )
            )
        )
        await journal(
            session,
            household_id,
            run_id,
            "collection_created",
            collection_id=new_id,
            after={"name": name, "parent_id": current},
        )
        created.append(new_id)
        current = new_id
    assert current is not None
    return current, created


async def _has_manual_filing(session: AsyncSession, household_id: UUID, document_id: UUID) -> bool:
    """Liegt das Dokument schon in einer Akte von Nutzer oder Umzug?"""
    value = await session.scalar(
        text(
            "select exists (select 1 from household_document_collection_members m "
            "where m.household_id = :household_id and m.document_id = :document_id "
            "and m.origin in ('user', 'migration'))"
        ),
        {**_h(household_id), "document_id": str(document_id)},
    )
    return bool(value)


# ---------------------------------------------------------------- Anwenden


@dataclass(frozen=True)
class FolderChoice:
    """Vorhandene Akte (collection_id) oder neuer Pfad unter parent_id
    (None = oberste Ebene)."""

    collection_id: UUID | None = None
    parent_id: UUID | None = None
    new_names: tuple[str, ...] = ()


@dataclass(frozen=True)
class DocumentPlan:
    title: str | None = None
    doc_type: str | None = None
    document_date: date | None = None
    tags: tuple[str, ...] = ()
    folder: FolderChoice | None = None


@dataclass
class ApplyResult:
    outcome: ApplyOutcome
    reason: str | None = None
    changes: int = 0
    filed: bool = False
    created_collections: list[UUID] = field(default_factory=list)


async def apply_document_plan(
    session: AsyncSession,
    household_id: UUID,
    document_id: UUID,
    plan: DocumentPlan,
    snapshot: Snapshot,
    *,
    run_id: UUID,
    origin: ChangeOrigin = "ai",
    model_name: str | None = None,
    prompt_version: str | None = None,
    possible_duplicate_of: UUID | None = None,
) -> ApplyResult:
    """Wendet den Plan in der laufenden Transaktion an und schreibt Journal und
    Ablagestand. Sperrreihenfolge: Aktenbaum (Advisory), dann Dokument."""
    await mark_change_origin(session, origin, run_id)
    if plan.folder is not None and plan.folder.new_names:
        await lock_tree(session, household_id)
    current = await load_snapshot(session, household_id, document_id, lock=True)
    if current is None:
        return ApplyResult("skipped", "document_gone")
    skip = _skip_reason(current)
    if skip is not None:
        await set_filing_state(
            session, household_id, document_id, "skipped", run_id=run_id, reason=skip,
            model_name=model_name, prompt_version=prompt_version,
        )
        return ApplyResult("skipped", skip)

    same = current.same_fields(snapshot)
    result = ApplyResult("no_change")
    assignments: list[str] = []
    params: dict[str, Any] = {**_h(household_id), "document_id": str(document_id)}

    title = clean_title(plan.title) if plan.title else None
    if title and same["title"] and snapshot.title_editable and title != current.title:
        assignments.append("title = :title, title_source = 'model'")
        params["title"] = title
        await journal(
            session, household_id, run_id, "title", document_id=document_id,
            before={"title": current.title, "title_source": current.title_source},
            after={"title": title, "title_source": "model"},
        )
        result.changes += 1

    doc_type = plan.doc_type if plan.doc_type in DOC_TYPES else None
    if (
        doc_type
        and same["doc_type"]
        and snapshot.doc_type_editable
        and doc_type != current.doc_type
        # Die Vertragsfeld-Auslese gehoert zur Verarbeitung: kein Wechsel
        # zwischen Typen mit und ohne Vertragsfelder.
        and (doc_type in FIELD_DOC_TYPES) == (current.doc_type in FIELD_DOC_TYPES)
    ):
        assignments.append("doc_type = :doc_type, doc_type_source = 'model'")
        params["doc_type"] = doc_type
        await journal(
            session, household_id, run_id, "doc_type", document_id=document_id,
            before={"doc_type": current.doc_type, "doc_type_source": current.doc_type_source},
            after={"doc_type": doc_type, "doc_type_source": "model"},
        )
        result.changes += 1

    if (
        plan.document_date is not None
        and same["document_date"]
        and snapshot.date_editable
        and plan.document_date != current.document_date
    ):
        assignments.append("document_date = :document_date, document_date_source = 'model'")
        params["document_date"] = plan.document_date
        await journal(
            session, household_id, run_id, "document_date", document_id=document_id,
            before={
                "document_date": current.document_date,
                "document_date_source": current.document_date_source,
            },
            after={"document_date": plan.document_date, "document_date_source": "model"},
        )
        result.changes += 1

    known = {tag.casefold() for tag in current.tags}
    room = max(0, DOCUMENT_TAG_LIMIT - len(current.tags))
    added = [tag for tag in clean_tags(plan.tags) if tag.casefold() not in known]
    added = added[:room]
    if added:
        assignments.append("tags = cast(:tags as text[])")
        params["tags"] = [*current.tags, *added]
        await journal(
            session, household_id, run_id, "tags_added", document_id=document_id,
            after={"tags": added},
        )
        result.changes += 1

    if assignments:
        await session.execute(
            text(
                f"update household_documents set {', '.join(assignments)} "
                "where household_id = :household_id and id = :document_id"
            ),
            params,
        )

    reason: str | None = None
    if plan.folder is not None:
        try:
            filed = await _file(session, household_id, current, plan.folder, run_id, result)
        except OrganizeError as exc:
            filed, reason = False, exc.code
        result.filed = filed

    if result.changes:
        result.outcome = "applied"
    await set_filing_state(
        session, household_id, document_id, result.outcome, run_id=run_id, reason=reason,
        possible_duplicate_of=possible_duplicate_of, model_name=model_name,
        prompt_version=prompt_version,
    )
    result.reason = reason
    return result


def _skip_reason(current: Snapshot) -> str | None:
    if current.status != "ready":
        return "not_ready"
    if current.suggested:
        return "health_suggestion_open"
    if current.duplicate_of_id is not None:
        return "duplicate"
    return None


async def _file(
    session: AsyncSession,
    household_id: UUID,
    current: Snapshot,
    folder: FolderChoice,
    run_id: UUID,
    result: ApplyResult,
) -> bool:
    if await _has_manual_filing(session, household_id, current.id):
        raise OrganizeError("filed_by_user")
    created: list[UUID] = []
    try:
        async with session.begin_nested():
            if folder.collection_id is not None:
                node = await get_node(session, household_id, folder.collection_id)
                if node is None or node.kind != "manual":
                    raise OrganizeError("collection_missing")
                if not fits_scope(node, current.health_person_id):
                    raise OrganizeError("collection_scope_mismatch")
                target = node.id
            elif folder.new_names:
                target, created = await ensure_path(
                    session,
                    household_id,
                    parent_id=folder.parent_id,
                    names=folder.new_names,
                    person_id=current.health_person_id,
                    run_id=run_id,
                )
            else:
                raise OrganizeError("collection_path_empty")
            inserted = await session.scalar(
                text(
                    "insert into household_document_collection_members "
                    "(household_id, collection_id, document_id, origin, ai_run_id) "
                    "values (:household_id, :collection_id, :document_id, 'ai', :run_id) "
                    "on conflict (collection_id, document_id) do nothing returning id"
                ),
                {
                    **_h(household_id),
                    "collection_id": str(target),
                    "document_id": str(current.id),
                    "run_id": str(run_id),
                },
            )
    except DBAPIError:
        # Bereichs- oder Baumregel der Datenbank: dieses Dokument bleibt, wo es ist.
        raise OrganizeError("collection_rejected") from None
    result.created_collections.extend(created)
    result.changes += len(created)
    if inserted is None:
        return False
    await journal(
        session, household_id, run_id, "membership_added", document_id=current.id,
        collection_id=target, after={"collection_id": target},
    )
    result.changes += 1
    await _mark_filed(session, household_id, current, run_id, result)
    return True


async def _mark_filed(
    session: AsyncSession,
    household_id: UUID,
    current: Snapshot,
    run_id: UUID,
    result: ApplyResult,
) -> None:
    if current.filed_at is not None:
        return
    filed_at = await session.scalar(
        text(
            "update household_documents set filed_at = now() "
            "where household_id = :household_id and id = :document_id and filed_at is null "
            "returning filed_at"
        ),
        {**_h(household_id), "document_id": str(current.id)},
    )
    if filed_at is None:
        return
    await journal(
        session, household_id, run_id, "filed", document_id=current.id,
        before={"filed_at": None}, after={"filed_at": filed_at},
    )
    result.changes += 1


async def mark_duplicate(
    session: AsyncSession,
    household_id: UUID,
    document_id: UUID,
    original_id: UUID,
    *,
    run_id: UUID,
    origin: ChangeOrigin = "ai",
) -> bool:
    """Markiert ein Dokument als Duplikat (blendet es aus und legt es ab)."""
    await mark_change_origin(session, origin, run_id)
    current = await load_snapshot(session, household_id, document_id, lock=True)
    if current is None or current.duplicate_of_id is not None:
        return False
    try:
        async with session.begin_nested():
            await session.execute(
                text(
                    "update household_documents set duplicate_of_id = :original_id "
                    "where household_id = :household_id and id = :document_id"
                ),
                {
                    **_h(household_id),
                    "document_id": str(document_id),
                    "original_id": str(original_id),
                },
            )
    except DBAPIError:
        # Anderer Bereich (Trigger) oder das Original ist verschwunden.
        return False
    await journal(
        session, household_id, run_id, "duplicate_marked", document_id=document_id,
        before={"duplicate_of_id": None}, after={"duplicate_of_id": original_id},
    )
    result = ApplyResult("applied", changes=1)
    await _mark_filed(session, household_id, current, run_id, result)
    await set_filing_state(
        session, household_id, document_id, "applied", run_id=run_id, reason="duplicate",
        possible_duplicate_of=original_id,
    )
    return True


# ---------------------------------------------------------------- Rueckgaengig


@dataclass
class RevertResult:
    applied: int = 0
    conflicts: int = 0
    skipped: int = 0
    documents: set[UUID] = field(default_factory=set)
    runs: set[UUID] = field(default_factory=set)

    def summary(self) -> dict[str, int]:
        return {"applied": self.applied, "conflicts": self.conflicts, "skipped": self.skipped}


# Steht in der Ruecknahme einer Duplikat-Markierung, wenn der Nutzer
# "Kein Duplikat" gesagt hat (household_document_duplicates liest es).
NOT_DUPLICATE_KEY = "not_duplicate"

_CHANGE_COLUMNS = "c.id, c.run_id, c.seq, c.document_id, c.collection_id, c.kind, c.before, c.after"
_OPEN_CHANGE = (
    "c.household_id = :household_id and c.kind <> 'revert' "
    "and not exists (select 1 from household_document_ai_changes r "
    "  where r.household_id = c.household_id and r.reverts_change_id = c.id)"
)


# Zuruecknehmen laeuft nur in der API (RLS): nur, was der Nutzer verwalten darf.
_MANAGEABLE = (
    "(c.document_id is null or household_document_visible(c.document_id, true)) "
    "and (c.collection_id is null or household_document_collection_visible(c.collection_id, true))"
)


async def _open_changes(
    session: AsyncSession, household_id: UUID, condition: str, params: dict[str, Any]
) -> list[Any]:
    return list(
        (
            await session.execute(
                text(
                    f"select {_CHANGE_COLUMNS} from household_document_ai_changes c "
                    f"where {_OPEN_CHANGE} and {_MANAGEABLE} and {condition} order by c.seq desc"
                ),
                {**_h(household_id), **params},
            )
        ).all()
    )


async def revert(
    session: AsyncSession,
    household_id: UUID,
    *,
    run_id: UUID | None = None,
    document_id: UUID | None = None,
    kinds: Sequence[str] | None = None,
    user_id: UUID | None = None,
    not_duplicate: bool = False,
) -> RevertResult:
    """Nimmt die offenen Aenderungen eines Laufs und/oder eines Dokuments
    zurueck (optional nur bestimmte Arten), rueckwaerts in seq-Reihenfolge.
    Von der KI angelegte Akten kommen zuletzt und nur weg, wenn sie leer und
    unveraendert sind.

    not_duplicate: das Urteil "Kein Duplikat" - die Ruecknahme einer
    Duplikat-Markierung traegt dann NOT_DUPLICATE_KEY, und das Paar wird nie
    wieder markiert. Ein schlichtes Rueckgaengig ist kein solches Urteil."""
    if run_id is None and document_id is None:
        raise ValueError("ein Lauf oder ein Dokument")
    await lock_tree(session, household_id)
    conditions: list[str] = []
    params: dict[str, Any] = {}
    if run_id is not None:
        conditions.append("c.run_id = :run_id")
        params["run_id"] = str(run_id)
    if document_id is not None:
        conditions.append("c.document_id = :document_id")
        params["document_id"] = str(document_id)
    if kinds is not None:
        conditions.append("c.kind = any(cast(:kinds as text[]))")
        params["kinds"] = list(kinds)
    changes = await _open_changes(session, household_id, " and ".join(conditions), params)
    if document_id is not None and (kinds is None or "collection_created" in kinds):
        # Leer gewordene Akten aus denselben Laeufen gleich mit aufraeumen.
        runs = sorted({str(change.run_id) for change in changes})
        if runs:
            changes += await _open_changes(
                session, household_id,
                "c.kind = 'collection_created' and c.run_id = any(cast(:runs as uuid[]))",
                {"runs": runs},
            )
    documents = sorted({str(change.document_id) for change in changes if change.document_id})
    if documents:
        # Feste Sperrreihenfolge (nach ID) gegen parallele Ruecknahmen.
        await session.execute(
            text(
                "select id from household_documents where household_id = :household_id "
                "and id = any(cast(:ids as uuid[])) order by id for update"
            ),
            {**_h(household_id), "ids": documents},
        )
        # Seit dem Lesen zurueckgenommene Aenderungen (parallele Ruecknahme) fallen weg.
        still_open = {
            str(value)
            for value in (
                await session.scalars(
                    text(
                        f"select c.id from household_document_ai_changes c where {_OPEN_CHANGE} "
                        "and c.id = any(cast(:ids as uuid[]))"
                    ),
                    {**_h(household_id), "ids": [str(change.id) for change in changes]},
                )
            ).all()
        }
        changes = [change for change in changes if str(change.id) in still_open]

    result = RevertResult()
    # Rueckwaerts nach seq; "abgelegt" erst nach den Mitgliedschaften (zurueck
    # in den Eingang nur ohne Akte), von der KI angelegte Akten ganz am Ende.
    last = {"filed": 1, "collection_created": 2}
    ordered = sorted(changes, key=lambda change: (last.get(change.kind, 0), -int(change.seq)))
    for change in ordered:
        state = await _revert_one(session, household_id, change)
        result.runs.add(UUID(str(change.run_id)))
        if change.document_id:
            result.documents.add(UUID(str(change.document_id)))
        if state == "applied":
            result.applied += 1
        elif state == "conflict":
            result.conflicts += 1
        else:
            result.skipped += 1
        if change.kind == "collection_created":
            # Geloescht: mit der Akte verschwinden ihre Journalzeilen (Kaskade).
            # Noch belegt: offen lassen, ein spaeteres Rueckgaengig raeumt auf.
            continue
        await journal(
            session, household_id, UUID(str(change.run_id)), "revert",
            document_id=UUID(str(change.document_id)) if change.document_id else None,
            collection_id=UUID(str(change.collection_id)) if change.collection_id else None,
            before=change.after,
            after=(
                {**(change.before or {}), NOT_DUPLICATE_KEY: True}
                if not_duplicate and change.kind == "duplicate_marked"
                else change.before
            ),
            reverts_change_id=UUID(str(change.id)), revert_status=state,
        )

    if result.documents:
        await session.execute(
            text(
                "update household_document_ai_filing set outcome = 'reverted', checked_at = now() "
                "where household_id = :household_id and document_id = any(cast(:ids as uuid[]))"
            ),
            {**_h(household_id), "ids": sorted(str(item) for item in result.documents)},
        )
    for touched in sorted(result.runs, key=str):
        await session.execute(
            text(
                "update household_document_ai_runs r set status = case when exists ("
                "  select 1 from household_document_ai_changes c "
                f"  where {_OPEN_CHANGE} and c.run_id = r.id) "
                "then 'partially_reverted' else 'reverted' end, "
                "reverted_at = now(), reverted_by = :user_id "
                "where r.household_id = :household_id and r.id = :run_id"
            ),
            {
                **_h(household_id),
                "run_id": str(touched),
                "user_id": str(user_id) if user_id else None,
            },
        )
    return result


async def _revert_one(session: AsyncSession, household_id: UUID, change: Any) -> str:
    before: dict[str, Any] = change.before or {}
    after: dict[str, Any] = change.after or {}
    params: dict[str, Any] = {
        **_h(household_id),
        "document_id": str(change.document_id) if change.document_id else None,
        "collection_id": str(change.collection_id) if change.collection_id else None,
    }
    where = "household_id = :household_id and id = :document_id"
    kind = change.kind
    if kind == "title":
        changed = await session.scalar(
            text(
                "update household_documents set title = :old, title_source = :old_source "
                f"where {where} and title = :new returning id"
            ),
            {**params, "old": before.get("title"), "old_source": before.get("title_source"),
             "new": after.get("title")},
        )
        return "applied" if changed else "conflict"
    if kind == "doc_type":
        changed = await session.scalar(
            text(
                "update household_documents set doc_type = :old, doc_type_source = :old_source "
                f"where {where} and doc_type is not distinct from :new "
                "and doc_type_source = 'model' returning id"
            ),
            {**params, "old": before.get("doc_type"),
             "old_source": before.get("doc_type_source") if before.get("doc_type") else None,
             "new": after.get("doc_type")},
        )
        return "applied" if changed else "conflict"
    if kind == "document_date":
        changed = await session.scalar(
            text(
                "update household_documents set document_date = cast(:old as date), "
                "document_date_source = :old_source "
                f"where {where} and document_date is not distinct from cast(:new as date) "
                "and document_date_source = 'model' returning id"
            ),
            {**params, "old": before.get("document_date"),
             "old_source": before.get("document_date_source") if before.get("document_date")
             else None, "new": after.get("document_date")},
        )
        return "applied" if changed else "conflict"
    if kind == "tags_added":
        added = [str(tag) for tag in after.get("tags", [])]
        changed = await session.scalar(
            text(
                "update household_documents set tags = array(select t from unnest(tags) "
                "with ordinality as u(t, n) where not (t = any(cast(:added as text[]))) "
                f"order by n) where {where} and tags && cast(:added as varchar(48)[]) "
                "returning id"
            ),
            {**params, "added": added},
        )
        return "applied" if changed else "conflict"
    if kind == "membership_added":
        changed = await session.scalar(
            text(
                "delete from household_document_collection_members "
                "where household_id = :household_id and collection_id = :collection_id "
                "and document_id = :document_id and origin = 'ai' returning id"
            ),
            params,
        )
        return "applied" if changed else "skipped"
    if kind == "filed":
        # Nur zurueck in den Eingang, wenn das Dokument in keiner Akte mehr liegt.
        changed = await session.scalar(
            text(
                f"update household_documents d set filed_at = null where {where} "
                "and filed_at = cast(:new as timestamptz) and not exists ("
                "  select 1 from household_document_collection_members m "
                "  where m.household_id = d.household_id and m.document_id = d.id) "
                "returning id"
            ),
            {**params, "new": after.get("filed_at")},
        )
        return "applied" if changed else "skipped"
    if kind == "duplicate_marked":
        changed = await session.scalar(
            text(
                f"update household_documents set duplicate_of_id = null where {where} "
                "and duplicate_of_id = cast(:new as uuid) returning id"
            ),
            {**params, "new": after.get("duplicate_of_id")},
        )
        return "applied" if changed else "conflict"
    if kind == "collection_created":
        changed = await session.scalar(
            text(
                "delete from household_document_collections c "
                "where c.household_id = :household_id and c.id = :collection_id "
                "and c.origin = 'ai' and c.name = :name "
                "and not exists (select 1 from household_document_collection_members m "
                "  where m.household_id = c.household_id and m.collection_id = c.id) "
                "and not exists (select 1 from household_document_collections k "
                "  where k.household_id = c.household_id and k.parent_id = c.id) "
                "returning c.id"
            ),
            {**params, "name": after.get("name")},
        )
        return "applied" if changed else "skipped"
    return "skipped"
