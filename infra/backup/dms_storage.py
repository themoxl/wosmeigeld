"""Storage companion for a whole-instance encrypted database backup.

Operates on an explicitly supplied local household-DMS root and a manifest of
database rows. Health documents stored in the DMS are included like any other
document; legacy files in the old health storage are not. No credentials,
network, existing-directory merge or service-specific export. The output
becomes part of the age archive.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import stat
import sys
import zipfile
from pathlib import Path
from typing import Any, BinaryIO
from uuid import UUID

FORMAT = "wosmeigeld-local-dms-storage"
VERSION = 1
MAX_MANIFEST_BYTES = 64 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024
EXTENSIONS = {"application/pdf": ".pdf", "image/jpeg": ".jpg", "image/png": ".png"}


class BackupError(ValueError):
    pass


def normalize_rows(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        raise BackupError("Dokumentenmanifest muss eine Liste sein")
    normalized: list[dict[str, Any]] = []
    keys: set[str] = set()
    ids: set[str] = set()
    for row in value:
        if not isinstance(row, dict):
            raise BackupError("Ungueltiger Eintrag im Dokumentenmanifest")
        try:
            doc_id = str(UUID(row["id"]))
            household_id = str(UUID(row["household_id"]))
            mime = row["mime_type"]
            size = row["size_bytes"]
            digest = row["sha256"]
            key = row["storage_key"]
            expected_key = f"households/{household_id}/{doc_id}{EXTENSIONS[mime]}"
        except (KeyError, ValueError, TypeError, AttributeError) as exc:
            raise BackupError("Ungueltiger Eintrag im Dokumentenmanifest") from exc
        if (
            not isinstance(size, int)
            or isinstance(size, bool)
            or size <= 0
            or not isinstance(digest, str)
            or not re.fullmatch(r"[0-9a-f]{64}", digest)
            or key != expected_key
            or key in keys
            or doc_id in ids
        ):
            raise BackupError("Nicht kanonischer oder mehrfacher DMS-Speicherschluessel")
        keys.add(key)
        ids.add(doc_id)
        normalized.append(
            {
                "id": doc_id,
                "household_id": household_id,
                "mime_type": mime,
                "size_bytes": size,
                "sha256": digest,
                "storage_key": key,
            }
        )
    return sorted(normalized, key=lambda item: item["storage_key"])


def load_rows(path: Path) -> list[dict[str, Any]]:
    with path.open("rb") as file:
        data = file.read(MAX_MANIFEST_BYTES + 1)
    if len(data) > MAX_MANIFEST_BYTES:
        raise BackupError("Dokumentenmanifest ist zu gross")
    return normalize_rows(json.loads(data))


def manifest_bytes(rows: list[dict[str, Any]]) -> bytes:
    data = json.dumps(
        {"format": FORMAT, "version": VERSION, "documents": rows},
        ensure_ascii=False,
        sort_keys=True,
    ).encode("utf-8")
    if len(data) > MAX_MANIFEST_BYTES:
        raise BackupError("Dokumentenmanifest ist zu gross")
    return data


def copy_and_check(
    row: dict[str, Any], source: BinaryIO, destination: BinaryIO | None = None
) -> None:
    checksum = hashlib.sha256()
    total = 0
    while chunk := source.read(CHUNK_BYTES):
        total += len(chunk)
        if total > row["size_bytes"]:
            raise BackupError(f"Dateigroesse stimmt nicht: {row['id']}")
        checksum.update(chunk)
        if destination is not None:
            destination.write(chunk)
    if total != row["size_bytes"] or checksum.hexdigest() != row["sha256"]:
        raise BackupError(f"SHA-256 oder Dateigroesse stimmt nicht: {row['id']}")


def safe_local_path(root: Path, key: str) -> Path:
    # Der Schluessel stammt aus normalize_rows(), nicht aus einem frei
    # gewaehlten Dateinamen. Zusaetzlich keine Symlinks im Speicher akzeptieren.
    target = root
    for element in key.split("/"):
        target = target / element
        if target.is_symlink():
            raise BackupError("Symlink im Dokumentenspeicher ist nicht erlaubt")
    if not target.resolve().is_relative_to(root):
        raise BackupError("Datei liegt ausserhalb des DMS-Speichers")
    return target


def pack(root: Path, rows: list[dict[str, Any]], output: Path) -> None:
    if not root.is_dir() or root.is_symlink():
        raise BackupError("Ein reales lokales DMS-Wurzelverzeichnis ist erforderlich")
    root = root.resolve()
    rows = normalize_rows(rows)
    data = manifest_bytes(rows)
    created = False
    try:
        # 'x' erstellt nur eine neue Datei, ein vorhandenes Archiv bleibt intakt.
        with output.open("xb") as stream:
            created = True
            with zipfile.ZipFile(stream, "w", zipfile.ZIP_STORED) as archive:
                archive.writestr("manifest.json", data, compress_type=zipfile.ZIP_DEFLATED)
                for row in rows:
                    path = safe_local_path(root, row["storage_key"])
                    if not path.is_file():
                        raise BackupError(f"Original fehlt: {row['id']}")
                    with (
                        path.open("rb") as source,
                        archive.open(
                            f"files/{row['storage_key']}", "w", force_zip64=True
                        ) as destination,
                    ):
                        copy_and_check(row, source, destination)
    except BaseException:
        if created:
            output.unlink(missing_ok=True)
        raise


def verified_rows(
    archive: zipfile.ZipFile, expected: list[dict[str, Any]] | None
) -> list[dict[str, Any]]:
    entries = archive.infolist()
    names = [entry.filename for entry in entries]
    if len(names) != len(set(names)) or "manifest.json" not in names:
        raise BackupError("Dokumentenarchiv hat doppelte oder fehlende Eintraege")
    if archive.getinfo("manifest.json").file_size > MAX_MANIFEST_BYTES:
        raise BackupError("Dokumentenmanifest ist zu gross")
    with archive.open("manifest.json") as source:
        raw = source.read(MAX_MANIFEST_BYTES + 1)
    if len(raw) > MAX_MANIFEST_BYTES:
        raise BackupError("Dokumentenmanifest ist zu gross")
    data = json.loads(raw)
    if not isinstance(data, dict) or data.get("format") != FORMAT or data.get("version") != VERSION:
        raise BackupError("Unbekanntes Format des Speicherarchivs")
    rows = normalize_rows(data.get("documents"))
    if expected is not None and rows != normalize_rows(expected):
        raise BackupError(
            "Datenbank und Dokumentenarchiv enthalten unterschiedliche Originalreferenzen"
        )
    expected_names = {"manifest.json", *(f"files/{row['storage_key']}" for row in rows)}
    if set(names) != expected_names:
        raise BackupError("Unbekannte Dateien oder fehlende Originale im Speicherarchiv")
    for row in rows:
        entry = archive.getinfo(f"files/{row['storage_key']}")
        file_type = stat.S_IFMT(entry.external_attr >> 16)
        if (
            entry.is_dir()
            or file_type not in (0, stat.S_IFREG)
            or entry.file_size != row["size_bytes"]
        ):
            raise BackupError(f"Ungueltiger Archiveintrag: {row['id']}")
        with archive.open(entry) as source:
            copy_and_check(row, source)
    return rows


def verify(path: Path, expected: list[dict[str, Any]] | None = None) -> int:
    with zipfile.ZipFile(path) as archive:
        return len(verified_rows(archive, expected))


def verify_portable(path: Path) -> int:
    """Auch ein aus der Web-App heruntergeladenes Lesearchiv offline pruefen."""
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)) or "manifest.json" not in names:
            raise BackupError("Portables Archiv hat doppelte oder fehlende Eintraege")
        if archive.getinfo("manifest.json").file_size > MAX_MANIFEST_BYTES:
            raise BackupError("Portables Manifest ist zu gross")
        with archive.open("manifest.json") as source:
            raw = source.read(MAX_MANIFEST_BYTES + 1)
        if len(raw) > MAX_MANIFEST_BYTES:
            raise BackupError("Portables Manifest ist zu gross")
        data = json.loads(raw)
        if (
            not isinstance(data, dict)
            or data.get("format") != "wosmeigeld-dms-export"
            or data.get("version") != 1
        ):
            raise BackupError("Unbekanntes Format des portablen Archivs")
        documents = data.get("documents")
        if not isinstance(documents, list):
            raise BackupError("Portables Manifest enthaelt keine Dokumentliste")
        entries: list[dict[str, Any]] = []
        expected_paths = {"manifest.json"}
        try:
            household_id = str(UUID(data["scope"]["household_id"]))
            for item in documents:
                row = item["metadata"]
                doc_id = str(UUID(row["id"]))
                suffix = EXTENSIONS[row["mime_type"]]
                archive_path = f"originals/{doc_id}{suffix}"
                if item["archive_path"] != archive_path or archive_path in expected_paths:
                    raise BackupError("Nicht kanonischer oder mehrfacher ZIP-Eintrag")
                expected_paths.add(archive_path)
                entries.append(
                    {
                        **row,
                        "id": doc_id,
                        "household_id": household_id,
                        "storage_key": f"households/{household_id}/{doc_id}{suffix}",
                    }
                )
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            raise BackupError("Ungueltiges portables Dokumentenmanifest") from exc
        documents_rows = normalize_rows(entries)
        if set(names) != expected_paths:
            raise BackupError("Unbekannte Dateien oder fehlende Originale im portablen Archiv")
        document_ids = {row["id"] for row in documents_rows}
        try:
            if any(link["document_id"] not in document_ids for link in data.get("links", [])):
                raise BackupError("Link verweist auf ein fehlendes Dokument im Archiv")
            if any(
                doc not in document_ids
                for collection in data.get("collections", [])
                for doc in collection["document_ids"]
            ):
                raise BackupError("Akte verweist auf ein fehlendes Dokument im Archiv")
        except (KeyError, TypeError) as exc:
            raise BackupError("Ungueltige Verknuepfungsdaten im Archiv") from exc
        for row in documents_rows:
            archive_path = f"originals/{row['id']}{EXTENSIONS[row['mime_type']]}"
            info = archive.getinfo(archive_path)
            if info.file_size != row["size_bytes"] or stat.S_IFMT(info.external_attr >> 16) not in (
                0,
                stat.S_IFREG,
            ):
                raise BackupError(f"Ungueltiger Archiveintrag: {row['id']}")
            with archive.open(info) as source:
                copy_and_check(row, source)
        return len(documents_rows)


def stage(path: Path, destination: Path, expected: list[dict[str, Any]] | None = None) -> int:
    """Nur in ein leeres, explizit gewaehltes Staging-Verzeichnis schreiben."""
    if not destination.is_dir() or destination.is_symlink() or any(destination.iterdir()):
        raise BackupError("Staging-Ordner muss leer sein und darf kein Symlink sein")
    root = destination.resolve()
    with zipfile.ZipFile(path) as archive:
        # Erst ALLE Dateien pruefen, bevor wir auch nur eine schreiben. Keine
        # generische ZIP-Extraktion, keine Ueberschreibung vorhandener Daten.
        rows = verified_rows(archive, expected)
        for row in rows:
            target = safe_local_path(root, row["storage_key"])
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(f"files/{row['storage_key']}") as source, target.open("xb") as output:
                copy_and_check(row, source, output)
    return len(rows)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    pack_command = commands.add_parser("pack")
    pack_command.add_argument("--root", type=Path, required=True)
    pack_command.add_argument("--rows", type=Path, required=True)
    pack_command.add_argument("--output", type=Path, required=True)
    portable_command = commands.add_parser("verify-portable")
    portable_command.add_argument("--archive", type=Path, required=True)
    for name in ("verify", "stage"):
        command = commands.add_parser(name)
        command.add_argument("--archive", type=Path, required=True)
        command.add_argument("--expected-rows", type=Path)
        if name == "stage":
            command.add_argument("--destination", type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == "pack":
            rows = load_rows(args.rows)
            pack(args.root, rows, args.output)
            count = len(rows)
        elif args.command == "verify-portable":
            count = verify_portable(args.archive)
        else:
            expected_rows = load_rows(args.expected_rows) if args.expected_rows else None
            count = (
                verify(args.archive, expected_rows)
                if args.command == "verify"
                else stage(args.archive, args.destination, expected_rows)
            )
    except (OSError, BackupError, json.JSONDecodeError, zipfile.BadZipFile) as exc:
        print(f"DMS-Speicherarchiv fehlgeschlagen: {exc}", file=sys.stderr)
        return 1
    print(f"DMS-Speicherarchiv: {count} Originale erfolgreich geprueft")
    return 0


if __name__ == "__main__":
    sys.exit(main())
