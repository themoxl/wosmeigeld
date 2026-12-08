"""Originaldatei eines Erstattungsbelegs lesen, egal in welcher Ablage sie liegt.

Erstattungsbelege liegen im DMS (household_documents): die Facette in
reimbursement_documents verweist ueber household_document_id auf das
DMS-Dokument, und die Datei liegt im DMS-Speicher. Aeltere Installationen
haben noch Belege aus der Zeit vor dem gemeinsamen DMS; deren Dateien liegen
weiter in der eigenen Gesundheitsablage und bleiben so lesbar.
"""

from __future__ import annotations

from uuid import UUID

from app.core.config import Settings
from app.services.health_document_storage import HealthDocumentStorage
from app.services.household_document_storage import HouseholdDocumentStorage


async def read_original(
    settings: Settings,
    *,
    household_document_id: UUID | str | None,
    storage_key: str | None,
    object_key: str,
) -> bytes:
    """Liest die Datei. FileNotFoundError, wenn sie in der Ablage fehlt."""
    if household_document_id is not None:
        if not storage_key:
            # Die Facette zeigt auf ein DMS-Dokument, das der Aufrufer nicht
            # mitgeladen hat - ein Programmfehler, kein fehlendes Objekt.
            raise ValueError("health_document_storage_key_missing")
        return await HouseholdDocumentStorage(settings).get(storage_key)
    return await HealthDocumentStorage(settings).get(object_key)
