"""Zugang zu den dramatiq-Actors aus services/worker.

Die Actors leben in einer anderen Codebase (services/worker) und werden ueber
eine sys.path-Kopplung erreichbar gemacht. Diese Kopplung steht bewusst nur hier:
sie stand vorher in routes/imports.py mit dem Vermerk "hier der einzige
verbliebene API-seitige Verbraucher" - das stimmt nicht mehr, seit auch das
Archivieren einer Buchung einen Vertragsabgleich ausloesen kann.

Die Einreih-Hilfen schlucken Fehler bewusst: der Abgleich ist Nachbereitung. Ist
Redis nicht erreichbar, darf das nicht die bereits geschriebene fachliche
Aenderung mitreissen - der naechtliche Lauf (worker.actors.reconcile_all_contracts)
holt es nach.
"""

from __future__ import annotations

import logging
import sys
from pathlib import Path
from uuid import UUID

logger = logging.getLogger(__name__)

worker_dir = Path(__file__).resolve().parents[3] / "worker"
if str(worker_dir) not in sys.path:
    sys.path.insert(0, str(worker_dir))

from worker.actors import process_import as process_import_actor  # noqa: E402
from worker.actors import reconcile_contracts as reconcile_contracts_actor  # noqa: E402
from worker.actors import (  # noqa: E402
    reconcile_open_payments as reconcile_open_payments_actor,
)
from worker.actors import (  # noqa: E402
    reconcile_reimbursements as reconcile_reimbursements_actor,
)
from worker.actors import run_bank_fetch as bank_fetch_actor  # noqa: E402
from worker.actors import sync_paperless as sync_paperless_actor  # noqa: E402

__all__ = [
    "bank_fetch_actor",
    "enqueue_contract_reconcile",
    "enqueue_open_payment_reconcile",
    "enqueue_paperless_sync",
    "enqueue_reimbursement_reconcile",
    "process_import_actor",
    "reconcile_contracts_actor",
    "reconcile_open_payments_actor",
    "reconcile_reimbursements_actor",
    "sync_paperless_actor",
]


def enqueue_contract_reconcile(household_id: UUID, *, context: str) -> None:
    """Reiht den Vertragsabgleich ein - AUSSERHALB der Request-Transaktion.

    Als FastAPI-Hintergrundaufgabe aufzurufen, nicht direkt im Handler: FastAPI
    schliesst den Abhaengigkeits-Stack (und damit `session.begin()` in
    get_household_session, wo der Commit stattfindet) VOR den Hintergrundaufgaben.
    Direkt im Handler eingereiht koennte der Worker seine eigene Sitzung oeffnen,
    bevor der Commit geschrieben ist - er saehe den alten Stand und schriebe
    daraus falsche Faelligkeiten fest.
    """
    try:
        reconcile_contracts_actor.send(str(household_id))
    except Exception:
        logger.exception(
            "Vertragsabgleich konnte nicht eingereiht werden (%s, household_id=%s)",
            context,
            household_id,
        )
    # Neue Buchungen koennen Gutschriften einer Krankenversicherung sein.
    enqueue_reimbursement_reconcile(household_id, context=context)
    # ... oder die Zahlung einer offenen Rechnung.
    enqueue_open_payment_reconcile(household_id, context=context)


def enqueue_reimbursement_reconcile(household_id: UUID, *, context: str) -> None:
    """Reiht die Erstattungskette ein - wie oben ausserhalb der Request-Transaktion.

    Die Kette laeuft im Worker, nie im Request: unter RLS saehe sie nur die
    Personen dessen, der klickt, und legte fuer die anderen nichts an.
    """
    try:
        reconcile_reimbursements_actor.send(str(household_id))
    except Exception:
        logger.exception(
            "Erstattungskette konnte nicht eingereiht werden (%s, household_id=%s)",
            context,
            household_id,
        )


def enqueue_open_payment_reconcile(household_id: UUID, *, context: str) -> None:
    """Reiht den Abgleich offener Zahlungen ein - wie oben ausserhalb der
    Request-Transaktion (als Hintergrundaufgabe aufrufen)."""
    try:
        reconcile_open_payments_actor.send(str(household_id))
    except Exception:
        logger.exception(
            "Abgleich offener Zahlungen konnte nicht eingereiht werden (%s, household_id=%s)",
            context,
            household_id,
        )


def enqueue_paperless_sync(household_id: UUID, *, context: str) -> None:
    """Reiht einen Paperless-Lauf ein (neue Dokumente, Tags). Faellt das
    Einreihen aus, holt es der Fuenf-Minuten-Lauf nach."""
    try:
        sync_paperless_actor.send(str(household_id))
    except Exception:
        logger.exception(
            "Paperless-Lauf konnte nicht eingereiht werden (%s, household_id=%s)",
            context,
            household_id,
        )
