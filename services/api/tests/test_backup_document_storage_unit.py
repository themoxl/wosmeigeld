"""Storage backup helper exercises with synthetic files, no real restore/DB."""

import hashlib
import json
import runpy
import zipfile
from pathlib import Path
from uuid import uuid4

import pytest

from app.services import backup_service

_TOOL = runpy.run_path(str(Path(__file__).resolve().parents[3] / "infra/backup/dms_storage.py"))
BackupError = _TOOL["BackupError"]


def synthetic_file(root: Path, content: bytes = b"%PDF synthetic fixture") -> dict[str, object]:
    household_id, document_id = str(uuid4()), str(uuid4())
    key = f"households/{household_id}/{document_id}.pdf"
    path = root / key
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return {
        "id": document_id,
        "household_id": household_id,
        "storage_key": key,
        "mime_type": "application/pdf",
        "size_bytes": len(content),
        "sha256": hashlib.sha256(content).hexdigest(),
    }


def test_storage_backup_and_restore_staging_are_exact_and_omit_unreferenced_files(
    tmp_path: Path,
) -> None:
    storage = tmp_path / "storage"
    storage.mkdir()
    first = synthetic_file(storage)
    second = synthetic_file(storage, b"second PDF")
    # A file not listed as an authorized DMS original must not be included.
    (storage / "unreferenced.pdf").write_bytes(b"private/unreferenced")
    archive = tmp_path / "storage.zip"
    _TOOL["pack"](storage, [second, first], archive)
    assert _TOOL["verify"](archive, [first, second]) == 2
    with zipfile.ZipFile(archive) as zipped:
        assert set(zipped.namelist()) == {
            "manifest.json",
            f"files/{first['storage_key']}",
            f"files/{second['storage_key']}",
        }
    staging = tmp_path / "staging"
    staging.mkdir()
    assert _TOOL["stage"](archive, staging, [first, second]) == 2
    for row in (first, second):
        key = str(row["storage_key"])
        assert (staging / key).read_bytes() == (storage / key).read_bytes()
    with pytest.raises(BackupError, match="leer sein"):
        _TOOL["stage"](archive, staging)
    with pytest.raises(BackupError, match="unterschiedliche"):
        _TOOL["verify"](archive, [first])


def test_storage_backup_aborts_if_size_sha_or_path_wrong(tmp_path: Path) -> None:
    root = tmp_path / "storage"
    root.mkdir()
    row = synthetic_file(root)
    for bad in (
        {**row, "size_bytes": 1},
        {**row, "sha256": "a" * 64},
        {**row, "storage_key": "../../escape.pdf"},
    ):
        archive = tmp_path / "bad.zip"
        with pytest.raises(BackupError):
            _TOOL["pack"](root, [bad], archive)
        assert not archive.exists()
    existing = tmp_path / "existing.zip"
    existing.write_bytes(b"do-not-overwrite")
    with pytest.raises(FileExistsError):
        _TOOL["pack"](root, [row], existing)
    assert existing.read_bytes() == b"do-not-overwrite"


def test_invalid_archive_never_extracts_unknown_files(tmp_path: Path) -> None:
    root = tmp_path / "storage"
    root.mkdir()
    row = synthetic_file(root)
    archive = tmp_path / "storage.zip"
    _TOOL["pack"](root, [row], archive)
    with zipfile.ZipFile(archive, "a") as zipped:
        zipped.writestr("../../escape.txt", "must not extract")
    staging = tmp_path / "staging"
    staging.mkdir()
    with pytest.raises(BackupError):
        _TOOL["stage"](archive, staging)
    assert not list(staging.iterdir())
    assert not (tmp_path / "escape.txt").exists()


def test_verify_web_portable_zip_detects_altered_original(tmp_path: Path) -> None:
    root = tmp_path / "storage"
    root.mkdir()
    row = synthetic_file(root)
    archive_path = f"originals/{row['id']}.pdf"
    manifest = {
        "format": "wosmeigeld-dms-export",
        "version": 1,
        "scope": {"household_id": row["household_id"]},
        "documents": [
            {
                "archive_path": archive_path,
                "metadata": {
                    "id": row["id"],
                    "mime_type": row["mime_type"],
                    "size_bytes": row["size_bytes"],
                    "sha256": row["sha256"],
                },
            }
        ],
        "links": [{"document_id": row["id"]}],
        "collections": [{"document_ids": [row["id"]]}],
    }
    archive = tmp_path / "portable.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("manifest.json", json.dumps(manifest))
        zipped.writestr(archive_path, (root / str(row["storage_key"])).read_bytes())
    assert _TOOL["verify_portable"](archive) == 1
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("manifest.json", json.dumps(manifest))
        zipped.writestr(archive_path, b"wrong original")
    with pytest.raises(BackupError):
        _TOOL["verify_portable"](archive)


def test_household_backup_exports_history_but_never_replays_it() -> None:
    assert "household_document_history" in backup_service.ZUSAETZLICH_SICHERN
    assert "household_document_history" in backup_service.NIE_EINSPIELEN
    assert "household_document_history" not in backup_service.NUR_ERGAENZEN


def test_portable_household_backup_skips_regenerable_search_index() -> None:
    name = "household_document_passage_embeddings"
    assert name in backup_service.REGENERIERBAR_NICHT_SICHERN
    assert not backup_service.TabellenPlan(
        name=name,
        primary_key="id",
        spalten=("id",),
        selbstbezuege=(),
        nutzerspalten=(),
        berechnete_spalten=(),
    ).wird_eingespielt
