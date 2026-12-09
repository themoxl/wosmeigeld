"""Session- und Transaktionsklammer um die automatische Erstattungskette.

Die Kette selbst (app/services/reimbursement_autochain.py) committet nie. Hier
laeuft je Haushalt eine eigene Session mit einem Commit: ein Haushalt mit
unerwarteten Daten darf weder die Ergebnisse der anderen zurueckrollen noch den
naechtlichen Lauf abbrechen.
"""

import logging
from uuid import UUID

from app.services import reimbursement_autochain
from sqlalchemy import text

from worker.db import get_session_factory

logger = logging.getLogger(__name__)


async def run_reimbursement_chain(household_id: str | UUID) -> dict[str, int]:
    """Ein Lauf fuer einen Haushalt - nach einer Auslese, einem Import, dem Knopf."""
    session_factory = get_session_factory()
    async with session_factory() as session:
        result = await reimbursement_autochain.run(session, UUID(str(household_id)))
        await session.commit()
    counts = result.as_dict()
    logger.info("reimbursement_chain_done", extra={"household_id": str(household_id), **counts})
    return counts


async def run_reimbursement_chain_all() -> None:
    """Naechtlich ueber alle Haushalte mit bestaetigten Gesundheitsbelegen.

    Fängt ein, was kein Anlass angestossen hat: eine Gutschrift, die ueber den
    Bankabruf kam, oder ein Lauf, der wegen eines Fehlers ausgefallen ist.
    """
    session_factory = get_session_factory()
    async with session_factory() as session:
        household_ids = [
            UUID(str(row.household_id))
            for row in (await session.execute(text(
                "select distinct household_id from reimbursement_documents "
                "where processing_status = 'confirmed'"
            ))).all()
        ]
    for household_id in household_ids:
        try:
            await run_reimbursement_chain(household_id)
        except Exception:
            # Bewusst kein erneutes Werfen: die anderen Haushalte laufen weiter.
            logger.exception("reimbursement_chain_failed", extra={
                "household_id": str(household_id)})


async def household_of_bank_run(fetch_run_id: str) -> UUID | None:
    session_factory = get_session_factory()
    async with session_factory() as session:
        row = (await session.execute(text(
            "select household_id from bank_fetch_runs where id = :id"
        ), {"id": fetch_run_id})).first()
    return UUID(str(row.household_id)) if row else None
