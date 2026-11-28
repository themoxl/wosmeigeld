"""Sitzungsgrenze fuer die Actors des Haushalts-DMS (worker/actors.py).

Der Prozessor wird erst beim Aufruf importiert: worker.actors wird auch vom
API-Prozess geladen (zum Einreihen), und der braucht die Lese-Pipeline samt
PyMuPDF nicht schon beim Start.
"""

from __future__ import annotations

from uuid import UUID

from worker.db import get_session_factory


async def process_document(document_id: str | UUID) -> str:
    from worker.household_documents.processor import process_document as run

    session_factory = get_session_factory()
    async with session_factory() as session:
        return await run(session, UUID(str(document_id)))


async def recover_documents() -> list[UUID]:
    """Haengende Verarbeitungen beenden, verlorene Auftraege nennen und die
    Dateien geloeschter Dokumente aus der Ablage raeumen."""
    from worker.household_documents.processor import empty_storage_trash, recover_stale

    session_factory = get_session_factory()
    async with session_factory() as session:
        resend = await recover_stale(session)
        await session.commit()
        await empty_storage_trash(session)
        await session.commit()
    return resend
