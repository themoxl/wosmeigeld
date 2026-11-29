"""Private Ablage fuer Haushaltsdokumente.

Dasselbe Muster wie die Gesundheitsablage (app/services/health_document_storage.py):
Supabase-Bucket, wenn Supabase samt Service-Role-Key konfiguriert ist, sonst
ein lokales Verzeichnis, das nur ueber die autorisierte API erreichbar ist.
Aber eigener Bucket bzw. eigenes Wurzelverzeichnis (`household-documents`):
die beiden Ablagen haben verschiedene Zugriffsregeln und sollen sich nicht
einmal den Namensraum teilen.

Objektschluessel entstehen ausschliesslich serverseitig. Der Browser bekommt
weder Bucket-Pfad noch dauerhafte URL; Downloads laufen durch die API.
"""

from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from pathlib import Path
from uuid import UUID

import httpx

from app.core.config import Settings


class HouseholdDocumentStorageError(RuntimeError):
    pass


def storage_key_for(household_id: UUID, document_id: UUID, extension: str) -> str:
    """Ablageschluessel eines Dokuments. Die Dokument-ID macht ihn eindeutig;
    die Haushalts-ID davor haelt die Ablage nach Haushalten getrennt."""
    return f"households/{household_id}/{document_id}{extension}"


class HouseholdDocumentStorage:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    @property
    def uses_supabase(self) -> bool:
        return bool(
            self.settings.storage_backend == "supabase"
            and self.settings.supabase_url
            and self.settings.supabase_service_role_key
        )

    @property
    def root(self) -> Path:
        return Path(self.settings.household_documents_local_path).resolve()

    def _local_path(self, storage_key: str) -> Path:
        root = self.root
        target = (root / storage_key).resolve()
        if root == target or root not in target.parents:
            raise HouseholdDocumentStorageError("ungueltiger Ablageschluessel")
        return target

    def _supabase_headers(self, mime_type: str | None = None) -> dict[str, str]:
        key = self.settings.supabase_service_role_key
        headers = {"Authorization": f"Bearer {key}", "apikey": key}
        if mime_type:
            headers["Content-Type"] = mime_type
            headers["x-upsert"] = "false"
        return headers

    def _supabase_url(self, storage_key: str) -> str:
        base = self.settings.supabase_url.rstrip("/")
        bucket = self.settings.household_documents_bucket
        return f"{base}/storage/v1/object/{bucket}/{storage_key}"

    async def put(self, storage_key: str, content: bytes, mime_type: str) -> None:
        if self.uses_supabase:
            try:
                async with httpx.AsyncClient(timeout=30.0) as client:
                    response = await client.post(
                        self._supabase_url(storage_key),
                        content=content,
                        headers=self._supabase_headers(mime_type),
                    )
                if response.status_code not in {200, 201}:
                    raise HouseholdDocumentStorageError(
                        f"Supabase Storage antwortet mit HTTP {response.status_code}"
                    )
            except httpx.HTTPError as exc:
                raise HouseholdDocumentStorageError(
                    "Supabase Storage ist nicht erreichbar"
                ) from exc
            return

        target = self._local_path(storage_key)

        def write_local() -> None:
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists():
                raise HouseholdDocumentStorageError("Objekt existiert bereits")
            temporary = target.with_suffix(target.suffix + ".uploading")
            try:
                temporary.write_bytes(content)
                os.replace(temporary, target)
            finally:
                temporary.unlink(missing_ok=True)

        await asyncio.to_thread(write_local)

    async def get(self, storage_key: str) -> bytes:
        if self.uses_supabase:
            try:
                async with httpx.AsyncClient(timeout=30.0) as client:
                    response = await client.get(
                        self._supabase_url(storage_key), headers=self._supabase_headers()
                    )
                if response.status_code in {400, 404}:
                    # Supabase meldet ein fehlendes Objekt je nach Version mit
                    # 400 ("Object not found") oder 404.
                    raise FileNotFoundError(storage_key)
                if response.status_code != 200:
                    raise HouseholdDocumentStorageError(
                        f"Supabase Storage antwortet mit HTTP {response.status_code}"
                    )
                return response.content
            except httpx.HTTPError as exc:
                raise HouseholdDocumentStorageError(
                    "Supabase Storage ist nicht erreichbar"
                ) from exc

        target = self._local_path(storage_key)

        def read_local() -> bytes:
            if not target.is_file():
                raise FileNotFoundError(storage_key)
            return target.read_bytes()

        return await asyncio.to_thread(read_local)

    async def iter_bytes(self, storage_key: str, *, max_bytes: int) -> AsyncIterator[bytes]:
        """Begrenzter Download fuer Archive; nie die ganze Datei im RAM halten.

        Aufrufer legen den erlaubten Umfang anhand des Datenbank-Metadatensatzes
        fest. Auch ein beschaedigter Speicher darf nicht mehr Daten liefern.
        """
        if max_bytes <= 0:
            raise HouseholdDocumentStorageError("ungueltige Download-Grenze")

        chunk_size = 1024 * 1024
        consumed = 0
        if self.uses_supabase:
            try:
                async with httpx.AsyncClient(timeout=30.0) as client:
                    async with client.stream(
                        "GET", self._supabase_url(storage_key), headers=self._supabase_headers()
                    ) as response:
                        if response.status_code in {400, 404}:
                            raise FileNotFoundError(storage_key)
                        if response.status_code != 200:
                            raise HouseholdDocumentStorageError("Speicher-Download fehlgeschlagen")
                        async for chunk in response.aiter_bytes(chunk_size=chunk_size):
                            consumed += len(chunk)
                            if consumed > max_bytes:
                                raise HouseholdDocumentStorageError("Dateigroesse weicht ab")
                            yield chunk
            except httpx.HTTPError as exc:
                raise HouseholdDocumentStorageError(
                    "Supabase Storage ist nicht erreichbar"
                ) from exc
            return

        target = self._local_path(storage_key)
        if not target.is_file():
            raise FileNotFoundError(storage_key)
        # Eine geoeffnete Datei halten, damit ein gleichzeitiger Austausch des
        # Verzeichniseintrags nicht zwei unterschiedliche Inhalte mischt.
        stream = await asyncio.to_thread(target.open, "rb")
        try:
            while chunk := await asyncio.to_thread(stream.read, chunk_size):
                consumed += len(chunk)
                if consumed > max_bytes:
                    raise HouseholdDocumentStorageError("Dateigroesse weicht ab")
                yield chunk
        finally:
            stream.close()

    async def delete(self, storage_key: str) -> None:
        """Loescht ein Objekt. Ein bereits fehlendes Objekt ist kein Fehler."""
        if self.uses_supabase:
            try:
                async with httpx.AsyncClient(timeout=30.0) as client:
                    response = await client.delete(
                        self._supabase_url(storage_key), headers=self._supabase_headers()
                    )
                if response.status_code not in {200, 204, 400, 404}:
                    raise HouseholdDocumentStorageError(
                        f"Supabase Storage antwortet mit HTTP {response.status_code}"
                    )
            except httpx.HTTPError as exc:
                raise HouseholdDocumentStorageError(
                    "Supabase Storage ist nicht erreichbar"
                ) from exc
            return
        await asyncio.to_thread(self._local_path(storage_key).unlink, missing_ok=True)

    async def check(self) -> tuple[str, str]:
        if self.uses_supabase:
            base = self.settings.supabase_url.rstrip("/")
            bucket = self.settings.household_documents_bucket
            try:
                async with httpx.AsyncClient(timeout=5.0) as client:
                    response = await client.get(
                        f"{base}/storage/v1/bucket/{bucket}", headers=self._supabase_headers()
                    )
                if response.status_code == 200:
                    return "ok", "privater Haushaltsdokument-Bucket erreichbar"
                return "degraded", f"Haushaltsdokument-Bucket HTTP {response.status_code}"
            except httpx.HTTPError:
                return "degraded", "Haushaltsdokument-Bucket nicht erreichbar"

        try:
            await asyncio.to_thread(self.root.mkdir, parents=True, exist_ok=True)
            return "ok", "private lokale Haushaltsdokument-Ablage erreichbar"
        except OSError:
            return "down", "lokale Haushaltsdokument-Ablage nicht beschreibbar"
