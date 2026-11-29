"""Schema constraints for private smart folders, no live DB required."""

from datetime import UTC, datetime
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.schemas.reimbursement_folders import (
    ReimbursementFolder,
    ReimbursementFolderCreate,
    ReimbursementFolderRename,
)


def test_legacy_manual_folder_is_still_valid() -> None:
    folder = ReimbursementFolderCreate(insured_person_id=uuid4(), name="  Privat  ")
    assert folder.kind == "manual"
    assert folder.payer_name is None
    assert folder.name == "Privat"
    assert "payer_name" not in ReimbursementFolderRename(name="Neu").model_fields_set


def test_smart_folder_requires_an_explicit_nonempty_payer_filter() -> None:
    valid = ReimbursementFolderCreate(
        insured_person_id=uuid4(), name="PKV", kind="smart", payer_name=" Barmenia "
    )
    assert valid.payer_name == "Barmenia"
    with pytest.raises(ValidationError):
        ReimbursementFolderCreate(insured_person_id=uuid4(), name="PKV", kind="smart")
    with pytest.raises(ValidationError):
        ReimbursementFolderCreate(
            insured_person_id=uuid4(), name="PKV", kind="smart", payer_name=" "
        )
    with pytest.raises(ValidationError):
        ReimbursementFolderCreate(insured_person_id=uuid4(), name="PKV", payer_name="Barmenia")


def test_folder_count_is_derived_from_visible_matches() -> None:
    folder = ReimbursementFolder(
        id=uuid4(),
        insured_person_id=uuid4(),
        name="PKV",
        kind="smart",
        payer_name="Barmenia",
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
        document_ids=[uuid4(), uuid4()],
    )
    assert folder.model_dump()["document_count"] == 2
