"""Paperless-Anbindung: einrichten, pruefen, Vorschau, gepruefte Dokumente.

Einrichten darf nur der Owner (sein Paperless-Zugang); lesen und einen Abruf
anstossen duerfen alle mit Schreibrecht. Neue Dokumente holt und prueft der
Worker (worker/paperless/sync.py), nicht der Request.

Gespeichert wird eine Verbindung erst, wenn Paperless den Schluessel
angenommen hat - eine Verbindung, die von Anfang an nicht geht, fiele sonst
erst Minuten spaeter als roter Hinweis auf.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any, cast
from uuid import UUID

import httpx
from sqlalchemy import CursorResult, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.bank.sealing import Pin
from app.paperless.client import (
    Download,
    PaperlessAuthError,
    PaperlessClient,
    PaperlessError,
    PaperlessNotFound,
    document_url,
    normalize_base_url,
)
from app.paperless.secrets import (
    PaperlessSecretError,
    check_token,
    seal_token,
    token_hint,
    unseal_token,
)
from app.schemas.paperless import (
    PaperlessConnection,
    PaperlessConnectionSave,
    PaperlessDocumentItem,
    PaperlessDocumentList,
    PaperlessOverview,
    PaperlessTestRequest,
    PaperlessTestResult,
)

# Nur fuer Tests: ein Transport, der Paperless nachbildet.
_transport: httpx.AsyncBaseTransport | None = None


def use_transport(transport: httpx.AsyncBaseTransport | None) -> None:
    global _transport
    _transport = transport


class PaperlessServiceError(Exception):
    def __init__(self, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


def _client(base_url: str, token: Pin) -> PaperlessClient:
    return PaperlessClient(base_url, token, transport=_transport)


async def _connection_row(session: AsyncSession, household_id: UUID) -> Any:
    return (
        await session.execute(
            text(
                "select c.*, "
                "  (select count(*) from paperless_documents d "
                "    where d.household_id = c.household_id) as documents_total, "
                "  (select count(*) from paperless_documents d "
                "    where d.household_id = c.household_id and d.check_status = 'pending') "
                "    as documents_pending, "
                "  (select count(*) from paperless_documents d "
                "    where d.household_id = c.household_id and d.check_status = 'failed') "
                "    as documents_failed "
                "from paperless_connections c where c.household_id = :household_id"
            ),
            {"household_id": str(household_id)},
        )
    ).one_or_none()


def _view(row: Any) -> PaperlessConnection:
    return PaperlessConnection(
        base_url=row.base_url,
        public_url=row.public_url,
        token_hint=row.token_hint,
        status=row.status,
        status_message=row.status_message,
        sync_enabled=bool(row.sync_enabled),
        check_scope=row.check_scope,
        import_since=row.import_since,
        write_tags=bool(row.write_tags),
        tag_open_name=row.tag_open_name,
        tag_paid_name=row.tag_paid_name,
        last_sync_at=row.last_sync_at,
        last_success_at=row.last_success_at,
        created_at=row.created_at,
        documents_total=int(row.documents_total),
        documents_pending=int(row.documents_pending),
        documents_failed=int(row.documents_failed),
    )


async def overview(session: AsyncSession, household_id: UUID, role: str) -> PaperlessOverview:
    row = await _connection_row(session, household_id)
    return PaperlessOverview(
        connection=_view(row) if row is not None else None,
        can_manage=role == "owner",
    )


async def _probe(base_url: str, token: Pin) -> int:
    async with _client(base_url, token) as client:
        return await client.check()


def _stored_token(row: Any, household_id: UUID) -> Pin:
    try:
        return unseal_token(household_id, UUID(str(row.id)), row.token_ciphertext)
    except PaperlessSecretError as exc:
        raise PaperlessServiceError(str(exc), 409) from exc


async def test_connection(
    session: AsyncSession, household_id: UUID, payload: PaperlessTestRequest
) -> PaperlessTestResult:
    """Nie ein Fehler: das Ergebnis sagt, ob und warum nicht."""
    try:
        base_url = normalize_base_url(payload.base_url)
        if payload.token:
            token = Pin(check_token(payload.token))
        else:
            row = await _connection_row(session, household_id)
            if row is None:
                return PaperlessTestResult(
                    ok=False, document_count=None, message="Bitte einen Schlüssel eingeben."
                )
            token = _stored_token(row, household_id)
        count = await _probe(base_url, token)
    except (PaperlessError, PaperlessSecretError, PaperlessServiceError) as exc:
        return PaperlessTestResult(ok=False, document_count=None, message=str(exc))
    return PaperlessTestResult(
        ok=True,
        document_count=count,
        message=f"Verbunden – {count} Dokumente sichtbar.",
    )


async def save_connection(
    session: AsyncSession, household_id: UUID, payload: PaperlessConnectionSave
) -> PaperlessConnection:
    try:
        base_url = normalize_base_url(payload.base_url)
        public_url = (
            normalize_base_url(payload.public_url)
            if payload.public_url and payload.public_url.strip()
            else None
        )
        new_token = check_token(payload.token) if payload.token else None
    except (PaperlessError, PaperlessSecretError) as exc:
        raise PaperlessServiceError(str(exc), 422) from exc
    if public_url == base_url:
        public_url = None
    if payload.tag_open_name.strip().lower() == payload.tag_paid_name.strip().lower():
        raise PaperlessServiceError("Die beiden Tags brauchen verschiedene Namen.", 422)
    row = await _connection_row(session, household_id)
    if row is None and new_token is None:
        raise PaperlessServiceError("Bitte den Paperless-Schlüssel eingeben.", 422)

    token = Pin(new_token) if new_token else _stored_token(row, household_id)
    if row is None or new_token or base_url != row.base_url:
        try:
            await _probe(base_url, token)
        except PaperlessAuthError as exc:
            raise PaperlessServiceError(
                "Paperless hat den Schlüssel abgelehnt – bitte prüfen (Profil › API-Schlüssel) "
                "und ob der Benutzer Dokumente sehen darf.",
                422,
            ) from exc
        except PaperlessError as exc:
            raise PaperlessServiceError(str(exc), 422) from exc

    params: dict[str, Any] = {
        "household_id": str(household_id),
        "base_url": base_url,
        "public_url": public_url,
        "sync_enabled": payload.sync_enabled,
        "check_scope": payload.check_scope,
        "write_tags": payload.write_tags,
        "tag_open_name": payload.tag_open_name.strip(),
        "tag_paid_name": payload.tag_paid_name.strip(),
    }
    if row is None:
        connection_id = (
            await session.execute(text("select gen_random_uuid()"))
        ).scalar_one()
        import_since = payload.import_since
        if import_since is None:
            today = (
                await session.execute(
                    text(
                        "select (now() at time zone timezone)::date from households "
                        "where id = :household_id"
                    ),
                    {"household_id": str(household_id)},
                )
            ).scalar_one()
            import_since = today - timedelta(days=30)
        try:
            sealed = seal_token(household_id, UUID(str(connection_id)), token.reveal())
        except PaperlessSecretError as exc:
            raise PaperlessServiceError(str(exc), 409) from exc
        await session.execute(
            text(
                "insert into paperless_connections (id, household_id, base_url, public_url, "
                "  token_ciphertext, token_hint, sync_enabled, check_scope, import_since, "
                "  write_tags, tag_open_name, tag_paid_name) "
                "values (:id, :household_id, :base_url, :public_url, :token_ciphertext, "
                "  :token_hint, "
                "  :sync_enabled, :check_scope, :import_since, :write_tags, :tag_open_name, "
                "  :tag_paid_name)"
            ),
            {
                **params,
                "id": str(connection_id),
                "token_ciphertext": sealed,
                "token_hint": token_hint(token.reveal()),
                "import_since": import_since,
            },
        )
    else:
        connection_id = row.id
        updates = [
            "base_url = :base_url", "public_url = :public_url",
            "sync_enabled = :sync_enabled",
            "check_scope = :check_scope", "write_tags = :write_tags",
            "tag_open_name = :tag_open_name", "tag_paid_name = :tag_paid_name",
            "updated_at = now()",
        ]
        if payload.import_since is not None and payload.import_since != row.import_since:
            # Ein frueherer Starttag holt aeltere Dokumente nach: der Lauf
            # beginnt dann wieder am Starttag (bereits gesehene bleiben, wie sie sind).
            updates += ["import_since = :import_since", "sync_cursor = null"]
            params["import_since"] = payload.import_since
        if new_token or base_url != row.base_url:
            updates += ["status = 'active'", "status_message = null"]
        if base_url != row.base_url:
            # Andere Paperless-Instanz: Tag-IDs gelten dort nicht.
            updates += ["tag_open_id = null", "tag_paid_id = null"]
        if (
            payload.tag_open_name.strip() != row.tag_open_name
            or payload.tag_paid_name.strip() != row.tag_paid_name
        ):
            updates += ["tag_open_id = null", "tag_paid_id = null"]
        if new_token:
            try:
                params["token_ciphertext"] = seal_token(
                    household_id, UUID(str(connection_id)), new_token
                )
            except PaperlessSecretError as exc:
                raise PaperlessServiceError(str(exc), 409) from exc
            params["token_hint"] = token_hint(new_token)
            updates += ["token_ciphertext = :token_ciphertext", "token_hint = :token_hint"]
        await session.execute(
            text(
                f"update paperless_connections set {', '.join(dict.fromkeys(updates))} "
                "where household_id = :household_id"
            ),
            params,
        )
    saved = await _connection_row(session, household_id)
    return _view(saved)


async def delete_connection(session: AsyncSession, household_id: UUID) -> None:
    """Entfernt nur den Zugang. Gepruefte Dokumente und Zahlungen bleiben -
    sie sind Haushaltsdaten, keine Paperless-Daten."""
    result = await session.execute(
        text("delete from paperless_connections where household_id = :household_id"),
        {"household_id": str(household_id)},
    )
    if not cast(CursorResult[Any], result).rowcount:
        raise PaperlessServiceError("Es ist keine Paperless-Verbindung eingerichtet.", 404)


async def has_connection(session: AsyncSession, household_id: UUID) -> bool:
    return (await _connection_row(session, household_id)) is not None


async def download(
    session: AsyncSession, household_id: UUID, document_id: UUID, kind: str
) -> Download:
    """Vorschau eines geprueften Dokuments aus Paperless holen."""
    doc = (
        await session.execute(
            text(
                "select paperless_id from paperless_documents "
                "where household_id = :household_id and id = :id"
            ),
            {"household_id": str(household_id), "id": str(document_id)},
        )
    ).one_or_none()
    if doc is None:
        raise PaperlessServiceError("Dieses Dokument gibt es nicht (mehr).", 404)
    row = await _connection_row(session, household_id)
    if row is None:
        raise PaperlessServiceError(
            "Ohne Paperless-Verbindung lässt sich das Dokument nicht anzeigen.", 409
        )
    token = _stored_token(row, household_id)
    try:
        async with _client(row.base_url, token) as client:
            return await client.download(int(doc.paperless_id), kind)
    except PaperlessNotFound as exc:
        raise PaperlessServiceError(
            "Paperless kennt dieses Dokument nicht mehr (gelöscht?).", 404
        ) from exc
    except PaperlessError as exc:
        raise PaperlessServiceError(str(exc), 502) from exc


async def list_documents(
    session: AsyncSession,
    household_id: UUID,
    *,
    limit: int,
    offset: int,
    only_without_payment: bool = False,
) -> PaperlessDocumentList:
    params: dict[str, Any] = {
        "household_id": str(household_id),
        "limit": limit,
        "offset": offset,
    }
    condition = "d.household_id = :household_id"
    if only_without_payment:
        condition += " and p.id is null"
    rows = (
        await session.execute(
            text(
                "select d.*, p.id as payment_id, p.status as payment_status, "
                "  coalesce(c.public_url, c.base_url) as base_url "
                "from paperless_documents d "
                "left join open_payments p on p.paperless_document_id = d.id "
                "left join paperless_connections c on c.household_id = d.household_id "
                f"where {condition} "
                "order by d.added_at desc nulls last, d.paperless_id desc "
                "limit :limit offset :offset"
            ),
            params,
        )
    ).all()
    total = (
        await session.execute(
            text(
                "select count(*) from paperless_documents d "
                "left join open_payments p on p.paperless_document_id = d.id "
                f"where {condition}"
            ),
            params,
        )
    ).scalar_one()
    return PaperlessDocumentList(
        items=[
            PaperlessDocumentItem(
                id=row.id,
                paperless_id=int(row.paperless_id),
                title=row.title,
                correspondent=row.correspondent,
                document_type=row.document_type,
                created_date=row.created_date,
                added_at=row.added_at,
                check_status=row.check_status,
                verdict=row.verdict,
                verdict_reason=row.verdict_reason,
                check_message=row.check_message,
                checked_at=row.checked_at,
                url=document_url(row.base_url, int(row.paperless_id)) if row.base_url else None,
                open_payment_id=row.payment_id,
                open_payment_status=row.payment_status,
            )
            for row in rows
        ],
        total=int(total),
    )


async def recheck_document(session: AsyncSession, household_id: UUID, document_id: UUID) -> None:
    """Dokument erneut pruefen lassen. Eine daraus entstandene Zahlung geht nur
    mit, solange niemand sie angefasst hat (offen, ohne Haken, ohne Buchung)."""
    doc = (
        await session.execute(
            text(
                "select d.id, p.id as payment_id, p.status as payment_status, p.reviewed_at, "
                "  exists (select 1 from open_payment_matches m where m.open_payment_id = p.id "
                "          and m.status = 'confirmed') as has_confirmed "
                "from paperless_documents d "
                "left join open_payments p on p.paperless_document_id = d.id "
                "where d.household_id = :household_id and d.id = :id for update of d"
            ),
            {"household_id": str(household_id), "id": str(document_id)},
        )
    ).one_or_none()
    if doc is None:
        raise PaperlessServiceError("Dieses Dokument gibt es nicht (mehr).", 404)
    if doc.payment_id is not None:
        if doc.payment_status != "open" or doc.reviewed_at is not None or doc.has_confirmed:
            raise PaperlessServiceError(
                "Zu diesem Dokument gibt es schon eine bearbeitete Zahlung – bitte dort ändern.",
                409,
            )
        await session.execute(
            text("delete from open_payments where id = :id"), {"id": str(doc.payment_id)}
        )
    await session.execute(
        text(
            "update paperless_documents set check_status = 'pending', verdict = null, "
            "  verdict_reason = null, check_message = null, check_attempts = 0, "
            "  check_warnings = '{}', checked_at = null, updated_at = now() "
            "where id = :id"
        ),
        {"id": str(document_id)},
    )


async def payment_from_document(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> UUID:
    """"Doch bezahlen": aus einem Dokument, fuer das die KI keine Zahlung sah,
    eine offene Zahlung machen. Betrag und Frist traegt der Mensch nach."""
    doc = (
        await session.execute(
            text(
                "select d.id, d.title, d.correspondent, d.created_date, "
                "  (select p.id from open_payments p where p.paperless_document_id = d.id) "
                "    as payment_id "
                "from paperless_documents d "
                "where d.household_id = :household_id and d.id = :id for update of d"
            ),
            {"household_id": str(household_id), "id": str(document_id)},
        )
    ).one_or_none()
    if doc is None:
        raise PaperlessServiceError("Dieses Dokument gibt es nicht (mehr).", 404)
    if doc.payment_id is not None:
        raise PaperlessServiceError("Zu diesem Dokument gibt es schon eine Zahlung.", 409)
    title = (doc.title or doc.correspondent or "Zahlung aus Paperless").strip()
    created = (
        await session.execute(
            text(
                "insert into open_payments (household_id, source, paperless_document_id, kind, "
                "  status, title, creditor_name, invoice_date, warnings, tags_sync_pending) "
                "values (:household_id, 'paperless', :document_id, 'transfer', 'open', :title, "
                "  :creditor, :invoice_date, array['manual_override'], true) "
                "returning id"
            ),
            {
                "household_id": str(household_id),
                "document_id": str(document_id),
                "title": title[:200],
                "creditor": doc.correspondent,
                "invoice_date": doc.created_date,
            },
        )
    ).scalar_one()
    return UUID(str(created))
