"""Alte Belegordner: nur noch das Lese-Schema, keine Live-DB noetig."""

from datetime import UTC, datetime
from uuid import uuid4

from app.schemas.reimbursement_folders import ReimbursementFolder


def test_folder_count_is_derived_from_visible_matches() -> None:
    folder = ReimbursementFolder(
        id=uuid4(),
        insured_person_id=uuid4(),
        name="PKV",
        kind="smart",
        payer_name="Musterkasse",
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
        document_ids=[uuid4(), uuid4()],
    )
    assert folder.model_dump()["document_count"] == 2
