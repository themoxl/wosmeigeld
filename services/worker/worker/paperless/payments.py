"""Abgleich offener Zahlungen mit Buchungen im Worker.

Die Regeln stehen in app/services/open_payment_matching.py; hier nur der Lauf
je Haushalt und der naechtliche Lauf ueber alle Haushalte.
"""

from __future__ import annotations

import logging
from uuid import UUID

from app.services import open_payment_matching
from sqlalchemy import text

from worker.db import get_session_factory

logger = logging.getLogger(__name__)


async def run_open_payment_reconcile(household_id: str | UUID) -> dict[str, int]:
    session_factory = get_session_factory()
    async with session_factory() as session:
        counts = await open_payment_matching.run(session, UUID(str(household_id)))
        await session.commit()
    logger.info("open_payment_reconcile_done", extra={"household_id": str(household_id), **counts})
    return counts


async def run_open_payment_reconcile_all() -> None:
    session_factory = get_session_factory()
    async with session_factory() as session:
        household_ids = [
            UUID(str(row))
            for row in (
                await session.execute(
                    text(
                        "select distinct household_id from open_payments "
                        "where status = 'open' and amount_minor is not null"
                    )
                )
            ).scalars()
        ]
    for household_id in household_ids:
        try:
            await run_open_payment_reconcile(household_id)
        except Exception:
            # Bewusst kein erneutes Werfen: die anderen Haushalte laufen weiter.
            logger.exception(
                "open_payment_reconcile_failed", extra={"household_id": str(household_id)}
            )
