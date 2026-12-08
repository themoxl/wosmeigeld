"""Angehaengte Dokumente einer Frage im Lauf (docs/THEA.md 4.10).

Eine Frage kann Haushaltsdokumente tragen (assistant_messages.document_ids).
Die Datei kam ueber den normalen Upload des Haushalts-DMS und wird vom Worker
gelesen wie jedes andere Dokument; es gibt keine eigene Ablage.

Das Modell bekommt nur einen kurzen Hinweis an der Frage: Kennung, Titel
(entschaerft und maskiert wie in den Dokumentwerkzeugen), Seitenzahl und Stand
der Texterkennung. Den Inhalt liest es selbst mit document_read bzw.
document_passages_search - also ueber dieselben Werkzeuge, dieselbe RLS und
denselben eingestellten Anbieter wie jede andere Dokumentfrage. Ein zweiter
Weg, auf dem Dokumenttext ans Modell geht, entsteht hier nicht.

Ist ein Dokument der aktuellen Frage noch nicht gelesen (pending/processing),
wartet der Lauf begrenzt darauf und meldet das im Laufprotokoll
(attachments_wait); danach steht im Hinweis ehrlich "wird noch gelesen".

Den Stand liest der Lauf in READ-ONLY-Sitzungen des Verfassers: ein Dokument,
das er nicht (mehr) sehen darf, erscheint als "nicht mehr verfuegbar".
Gesundheitsbelege liest Thea genau so weit, wie die Gesundheitsfreigabe des
Verfassers reicht (RLS, docs/THEA.md).
"""

import asyncio
import math
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Any, Final

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app import llm
from app.assistant import prompts, store
from app.assistant.loop import LoopCancelled
from app.assistant.tools.base import read_only_session
from app.assistant.tools.documents import clean

Message = dict[str, Any]
Report = Callable[[str, str, dict[str, Any]], Awaitable[None]]

# Werkzeuggruppe, die eine Frage mit Anhang im kompakten Modus sicher braucht.
DOCUMENT_GROUP: Final = "dokumente"
# fest: hoechstens so lange wartet ein Lauf auf die Texterkennung angehaengter
# Dokumente - eine Textebene ist in Sekunden gelesen, danach antwortet Thea
# ehrlich mit "wird noch gelesen", statt die Warteschlange zu blockieren
WAIT_SECONDS: Final = 45.0
# fest: und nie laenger als dieser Anteil der eingestellten Laufzeit
WAIT_SHARE: Final = 0.25
# fest: Abstand der Nachfragen beim Warten (wie oft der Stand gelesen wird)
POLL_SECONDS: Final = 2.0

_WAITING: Final = frozenset({"pending", "processing"})


@dataclass(frozen=True)
class AttachmentState:
    """Stand eines angehaengten Dokuments, wie der Verfasser es sieht."""

    document_id: str
    available: bool
    title: str = ""
    status: str | None = None
    page_count: int | None = None
    error: str | None = None

    @property
    def waiting(self) -> bool:
        return self.available and self.status in _WAITING

    def prompt_item(self) -> dict[str, Any]:
        """Form fuer die Texte in prompts.py."""
        if not self.available:
            state = "missing"
        elif self.status == "ready":
            state = "ready"
        elif self.waiting:
            state = "pending"
        elif self.error == "ocr_failed":
            state = "no_text"
        else:
            state = "failed"
        return {
            "id": self.document_id,
            "title": self.title,
            "pages": self.page_count,
            "state": state,
        }


def _state(document_id: str, row: Any | None) -> AttachmentState:
    if row is None:
        return AttachmentState(document_id=document_id, available=False)
    return AttachmentState(
        document_id=document_id,
        available=True,
        title=clean(str(row.title)),
        status=str(row.status),
        page_count=int(row.page_count) if row.page_count is not None else None,
        error=str(row.error) if row.error else None,
    )


async def load_states(
    session_factory: async_sessionmaker[AsyncSession],
    run: store.RunRow,
    document_ids: Sequence[str],
    *,
    deadline: float,
) -> dict[str, AttachmentState]:
    """Stand der Dokumente in einer READ-ONLY-Sitzung des Verfassers."""
    if not document_ids:
        return {}
    timeout_ms = max(1, math.floor((deadline - time.monotonic()) * 1000))
    async with read_only_session(
        session_factory,
        household_id=run.household_id,
        user_id=run.created_by,
        timeout_ms=timeout_ms,
    ) as session:
        # Gesundheitsbelege genau so weit, wie die Freigabe des Verfassers
        # reicht (RLS); ein unsichtbares Dokument gilt als nicht verfuegbar.
        rows = await store.attachment_documents(session, run.household_id, document_ids)
    return {item: _state(item, rows.get(item)) for item in document_ids}


async def await_text(
    session_factory: async_sessionmaker[AsyncSession],
    run: store.RunRow,
    document_ids: Sequence[str],
    *,
    cancel: llm.CancelToken,
    deadline: float,
    runtime_seconds: float,
    report: Report,
) -> dict[str, AttachmentState]:
    """Stand der Dokumente der aktuellen Frage - liegt ein Text noch nicht
    vor, wird begrenzt gewartet (WAIT_SECONDS, hoechstens WAIT_SHARE der
    Laufzeit und nie ueber das Laufende hinaus). Ein Abbruch beendet das
    Warten sofort (LoopCancelled)."""
    states = await load_states(session_factory, run, document_ids, deadline=deadline)
    waiting = [state for state in states.values() if state.waiting]
    if not waiting:
        return states
    limit = max(0.0, min(WAIT_SECONDS, runtime_seconds * WAIT_SHARE, deadline - time.monotonic()))
    count = len(waiting)
    await report(
        "attachments_wait",
        (
            f"Wartet bis zu {math.ceil(limit)} s, bis {count} angehängte"
            f"{'s Dokument' if count == 1 else ' Dokumente'} gelesen "
            f"{'ist' if count == 1 else 'sind'}."
        ),
        {"documents": [state.document_id for state in waiting], "limit_seconds": limit},
    )
    end = time.monotonic() + limit
    while waiting and not cancel.cancelled:
        remaining = end - time.monotonic()
        if remaining <= 0:
            break
        await asyncio.sleep(min(POLL_SECONDS, remaining))
        if cancel.cancelled:
            break
        states = await load_states(session_factory, run, document_ids, deadline=deadline)
        waiting = [state for state in states.values() if state.waiting]
    if cancel.cancelled:
        raise LoopCancelled()
    if waiting:
        await report(
            "attachments_pending",
            (
                f"{len(waiting)} angehängte"
                f"{'s Dokument wird' if len(waiting) == 1 else ' Dokumente werden'} noch "
                "gelesen; Thea antwortet ohne ihren Text."
            ),
            {"documents": [state.document_id for state in waiting]},
        )
    else:
        await report(
            "attachments_ready",
            "Die angehängten Dokumente sind gelesen.",
            {"documents": list(document_ids)},
        )
    return states


async def annotate(
    entries: Sequence[tuple[Message, list[str]]],
    current: Message | None,
    *,
    session_factory: async_sessionmaker[AsyncSession],
    run: store.RunRow,
    cancel: llm.CancelToken,
    deadline: float,
    runtime_seconds: float,
    report: Report,
) -> list[AttachmentState]:
    """Haengt an jede Frage mit Anhang den Hinweis fuer das Modell: an die
    aktuelle Frage (`current`) den vollen Stand - notfalls nach begrenztem
    Warten -, an fruehere Fragen nur die Kurzform. Liefert den Stand der
    Dokumente der aktuellen Frage."""
    current_ids = next((ids for message, ids in entries if message is current), [])
    earlier = [item for message, ids in entries if message is not current for item in ids]
    states = await load_states(
        session_factory, run, list(dict.fromkeys(earlier)), deadline=deadline
    )
    if current_ids:
        states.update(
            await await_text(
                session_factory,
                run,
                current_ids,
                cancel=cancel,
                deadline=deadline,
                runtime_seconds=runtime_seconds,
                report=report,
            )
        )
    for message, ids in entries:
        items = [
            (states.get(item) or AttachmentState(document_id=item, available=False)).prompt_item()
            for item in ids
        ]
        question = str(message.get("content") or "")
        if message is current:
            note = prompts.attachment_note(items, question_empty=not question.strip())
        else:
            note = prompts.attachment_history_note(items)
        message["content"] = prompts.with_attachments(question, note)
    return [states[item] for item in current_ids if item in states]
