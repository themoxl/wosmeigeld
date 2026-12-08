"""Kontext der KI-Ablage - ohne KI, ohne Budget.

Laedt, was das Modell fuer ein Dokument sehen darf, streng nach Bereich:
  * ein allgemeines Dokument sieht nur allgemeine Akten und Schlagwoerter
    allgemeiner Dokumente
  * ein Beleg von Person P sieht zusaetzlich die privaten Akten von P und
    Schlagwoerter seiner Belege - nie die einer anderen Person
Beispieltitel einer Akte stammen nur aus Dokumenten desselben Bereichs.

Der Baum ist fuer einen Lauf eingefroren: Akten und Mitgliedschaften, die
dieser Lauf angelegt hat, kommen nicht in den Baum, sondern in "neu in diesem
Lauf". So bleibt der Baum-Teil des Prompts von Dokument zu Dokument
byte-gleich (Prompt-Caching), solange niemand sonst etwas aendert.

Laeuft im Worker ohne RLS: jede Abfrage nennt Haushalt und Bereich.
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.services import household_document_organize as organize

# Beispieltitel je Akte im Prompt (Datensparsamkeit, keine Budgetgrenze -
# die Kuerzung nach Fensterplatz macht die KI-Aufrufstelle).
EXAMPLES_PER_FOLDER = 3
_WORD = re.compile(r"[^\W\d_]{3,}")


@dataclass(frozen=True)
class FolderEntry:
    id: UUID
    name: str
    parent_id: UUID | None
    path: tuple[str, ...]
    private: bool
    # Liegt die Akte in einem Quellteilbaum fuer Erstattungen?
    reimbursement: bool
    origin: str
    examples: tuple[str, ...]
    created_in_run: bool

    @property
    def depth(self) -> int:
        return len(self.path)

    @property
    def label(self) -> str:
        return " / ".join(self.path)


@dataclass(frozen=True)
class FilingDocument:
    snapshot: organize.Snapshot
    pages: tuple[tuple[int, str], ...]
    # Kurzbeschreibung der Erstattungsfacette (Belegart), falls vorhanden.
    facet: str | None


def _scope(alias: str = "c") -> str:
    return (
        f"({alias}.health_person_id is null or "
        f"{alias}.health_person_id = cast(:person_id as uuid))"
    )


def _params(household_id: UUID, person_id: UUID | None, run_id: UUID | None) -> dict[str, object]:
    return {
        "household_id": str(household_id),
        "person_id": str(person_id) if person_id else None,
        "run_id": str(run_id) if run_id else None,
    }


async def load_scope_tree(
    session: AsyncSession,
    household_id: UUID,
    person_id: UUID | None,
    *,
    run_id: UUID | None = None,
) -> list[FolderEntry]:
    """Manuelle Akten im Bereich des Dokuments, nach Pfad sortiert."""
    params = _params(household_id, person_id, run_id)
    rows = (
        await session.execute(
            text(
                "select c.id, c.name, c.parent_id, c.health_person_id, c.origin, "
                "c.reimbursement_source, "
                "(c.origin = 'ai' and c.ai_run_id is not distinct from cast(:run_id as uuid) "
                " and cast(:run_id as uuid) is not null) as created_in_run "
                "from household_document_collections c "
                f"where c.household_id = :household_id and c.kind = 'manual' and {_scope()}"
            ),
            params,
        )
    ).all()
    by_id = {UUID(str(row.id)): row for row in rows}
    examples = await _examples(session, household_id, person_id, run_id, list(by_id))

    def path_of(node_id: UUID) -> tuple[tuple[str, ...], bool] | None:
        names: list[str] = []
        source = False
        current: UUID | None = node_id
        seen: set[UUID] = set()
        while current is not None:
            row = by_id.get(current)
            if row is None or current in seen:
                # Elternteil ausserhalb des Bereichs: diese Akte bleibt weg.
                return None
            seen.add(current)
            names.append(str(row.name))
            source = source or bool(row.reimbursement_source)
            current = UUID(str(row.parent_id)) if row.parent_id else None
        return tuple(reversed(names)), source

    entries: list[FolderEntry] = []
    for node_id, row in by_id.items():
        found = path_of(node_id)
        if found is None:
            continue
        path, source = found
        entries.append(
            FolderEntry(
                id=node_id,
                name=str(row.name),
                parent_id=UUID(str(row.parent_id)) if row.parent_id else None,
                path=path,
                private=row.health_person_id is not None,
                reimbursement=source,
                origin=str(row.origin),
                examples=examples.get(node_id, ()),
                created_in_run=bool(row.created_in_run),
            )
        )
    entries.sort(
        key=lambda entry: (tuple(organize.normalize_name(n) for n in entry.path), str(entry.id))
    )
    return entries


async def _examples(
    session: AsyncSession,
    household_id: UUID,
    person_id: UUID | None,
    run_id: UUID | None,
    ids: Sequence[UUID],
) -> dict[UUID, tuple[str, ...]]:
    if not ids:
        return {}
    rows = (
        await session.execute(
            text(
                "select collection_id, title from ("
                "  select m.collection_id, d.title, row_number() over ("
                "    partition by m.collection_id order by m.created_at, d.id) as n "
                "  from household_document_collection_members m "
                "  join household_documents d on d.id = m.document_id "
                "   and d.household_id = m.household_id "
                "  where m.household_id = :household_id "
                "  and m.collection_id = any(cast(:ids as uuid[])) "
                "  and d.duplicate_of_id is null "
                f"  and {_scope('d')} "
                # Mitgliedschaften dieses Laufs gehoeren nicht zum eingefrorenen Baum.
                "  and not (m.origin = 'ai' and m.ai_run_id is not distinct from "
                "    cast(:run_id as uuid) and cast(:run_id as uuid) is not null)"
                ") ranked where n <= :limit order by collection_id, n"
            ),
            {
                **_params(household_id, person_id, run_id),
                "ids": [str(item) for item in ids],
                "limit": EXAMPLES_PER_FOLDER,
            },
        )
    ).all()
    found: dict[UUID, list[str]] = {}
    for row in rows:
        found.setdefault(UUID(str(row.collection_id)), []).append(str(row.title))
    return {key: tuple(value) for key, value in found.items()}


async def tag_vocabulary(
    session: AsyncSession, household_id: UUID, person_id: UUID | None
) -> list[str]:
    """Schlagwoerter des Bereichs, haeufigste zuerst (Schreibweise wie im Bestand)."""
    rows = (
        await session.execute(
            text(
                "select t.tag, count(*) as n from household_documents d, unnest(d.tags) as t(tag) "
                "where d.household_id = :household_id and d.duplicate_of_id is null "
                f"and {_scope('d')} group by t.tag order by n desc, t.tag"
            ),
            _params(household_id, person_id, None),
        )
    ).all()
    spelled: dict[str, str] = {}
    for row in rows:
        spelled.setdefault(str(row.tag).casefold(), str(row.tag))
    return list(spelled.values())


async def load_document(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> FilingDocument | None:
    snapshot = await organize.load_snapshot(session, household_id, document_id)
    if snapshot is None:
        return None
    pages = (
        await session.execute(
            text(
                "select page_number, text from household_document_pages "
                "where household_id = :household_id and document_id = :document_id "
                "and text ~ '\\S' order by page_number"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).all()
    facet = (
        await session.execute(
            text(
                "select document_type, processing_status from reimbursement_documents "
                "where household_id = :household_id and household_document_id = :document_id "
                "order by created_at limit 1"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    return FilingDocument(
        snapshot=snapshot,
        pages=tuple((int(row.page_number), str(row.text)) for row in pages),
        facet=(
            f"Erstattungsbeleg ({facet.document_type}, {facet.processing_status})"
            if facet is not None
            else None
        ),
    )


def _words(value: str) -> set[str]:
    return {organize.normalize_name(word) for word in _WORD.findall(value)}


def rank_folders(entries: Sequence[FolderEntry], document: FilingDocument) -> list[FolderEntry]:
    """Akten nach Naehe zum Dokument (gemeinsame Woerter in Pfad und
    Beispieltiteln mit Titel, Dateiname und erster Seite); stabil."""
    first_page = document.pages[0][1] if document.pages else ""
    wanted = _words(
        " ".join((document.snapshot.title, document.snapshot.original_filename, first_page))
    )

    def score(entry: FolderEntry) -> int:
        return len(wanted & _words(" ".join((*entry.path, *entry.examples))))

    counts = Counter({entry.id: score(entry) for entry in entries})
    return sorted(entries, key=lambda entry: (-counts[entry.id], entry.depth, entry.label))
