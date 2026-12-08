"""Einreihen der Dokumentverarbeitung und Nacharbeiten nach dem Commit.

Beides gehoert in eine FastAPI-Hintergrundaufgabe, nicht direkt in den
Handler: FastAPI schliesst den Abhaengigkeits-Stack (und damit den Commit in
get_household_session) VOR den Hintergrundaufgaben. Direkt im Handler
eingereiht koennte der Worker das Dokument suchen, bevor es sichtbar ist -
und eine Datei, die vor dem Commit geloescht wird, waere bei einem
gescheiterten Commit weg, waehrend die Zeile bleibt.

Fehler werden geschluckt: ein nicht eingereihtes Dokument holt
recover_household_documents nach (Status 'pending'), eine nicht geloeschte
Datei raeumt derselbe Lauf aus household_document_storage_trash.
"""

from __future__ import annotations

import logging
import sys
from pathlib import Path
from uuid import UUID

from app.core.config import get_settings
from app.services.household_document_storage import HouseholdDocumentStorage

logger = logging.getLogger(__name__)

worker_dir = Path(__file__).resolve().parents[3] / "worker"
if str(worker_dir) not in sys.path:
    sys.path.insert(0, str(worker_dir))

from worker.actors import (  # noqa: E402
    detect_health_documents as detect_health_documents_actor,
)
from worker.actors import (  # noqa: E402
    drain_ai_task_queue as drain_ai_task_queue_actor,
)
from worker.actors import (  # noqa: E402
    process_household_document as process_household_document_actor,
)

__all__ = [
    "enqueue_processing",
    "process_household_document_actor",
    "remove_stored_file",
    "wake_ai_queue",
    "wake_health_detection",
    "wake_health_extraction",
]


def enqueue_processing(document_id: UUID) -> None:
    try:
        process_household_document_actor.send(str(document_id))
    except Exception:
        logger.exception(
            "Haushaltsdokument konnte nicht eingereiht werden (document_id=%s)", document_id
        )


def wake_health_extraction(household_id: UUID) -> None:
    """Weckt die KI-Warteschlange fuer eine eben eingereihte PKV-Auslese.
    Klappt das nicht, weckt recover_ai_task_queues sie binnen einer Minute."""
    wake_ai_queue(household_id)


def wake_ai_queue(household_id: UUID) -> None:
    """Weckt die KI-Warteschlange des Haushalts (etwa fuer die KI-Ablage).
    Klappt das nicht, weckt recover_ai_task_queues sie binnen einer Minute."""
    try:
        drain_ai_task_queue_actor.send(str(household_id))
    except Exception:
        logger.exception("KI-Warteschlange konnte nicht geweckt werden")


def wake_health_detection() -> None:
    """Stoesst die Gesundheitserkennung an, etwa nachdem Akten zur Quelle fuer
    Erstattungen wurden. Sonst laeuft sie spaetestens nach fuenf Minuten."""
    try:
        detect_health_documents_actor.send()
    except Exception:
        logger.exception("Gesundheitserkennung konnte nicht angestossen werden")


async def remove_stored_file(storage_key: str) -> None:
    try:
        await HouseholdDocumentStorage(get_settings()).delete(storage_key)
    except Exception:
        logger.exception("Datei eines geloeschten Haushaltsdokuments bleibt vorerst liegen")
