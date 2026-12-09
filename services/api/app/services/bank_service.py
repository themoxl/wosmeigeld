"""Bankverbindungen (FinTS): anlegen, einrichten, Konten zuordnen, Abruf anstossen.

Die API spricht nie selbst mit der Bank - das tut der Worker
(worker/bank/runner.py), weil ein Abruf Minuten auf eine Freigabe in der
Banking-App warten kann. Die API legt Durchlaeufe an (bank_fetch_runs), die
Oberflaeche verfolgt deren Status.

Die PIN wird hier verschluesselt (app/bank/sealing.py) und nie wieder
gelesen; entschluesseln kann sie nur der Worker.
"""

from __future__ import annotations

import uuid
from typing import Any, Final
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.bank.sealing import PASSWORD_MAX_LENGTH, PIN_MAX_LENGTH, BankSecretError, seal_pin
from app.core.config import get_settings
from app.core.db import get_session_factory
from app.schemas.bank import (
    BankAccountLink,
    BankAccountLinkUpdate,
    BankConnection,
    BankConnectionCreate,
    BankConnectionUpdate,
    BankFetchRun,
    BankFetchRunAccountResult,
    BankOverview,
    BankTanOption,
)

ACTIVE_RUN_STATUSES: Final = ("queued", "running", "awaiting_tan")
RUN_HISTORY_LIMIT: Final = 10

UNAVAILABLE_REASON: Final = (
    "Der direkte Abruf per FinTS ist auf diesem Server nicht eingerichtet: es fehlt die "
    "FinTS-Produkt-ID (FINTS_PRODUCT_ID in der .env). Der Abruf über finanzblick geht "
    "trotzdem."
)


class BankServiceError(ValueError):
    """Fachlicher Fehler mit einer Meldung fuer die Oberflaeche."""

    status_code = 400


class BankNotFoundError(BankServiceError):
    status_code = 404


class BankConflictError(BankServiceError):
    status_code = 409


def availability() -> tuple[bool, str | None]:
    """Ob der direkte FinTS-Abruf geht (Produkt-ID). finanzblick geht immer."""
    if get_settings().fints_product_id.strip():
        return True, None
    return False, UNAVAILABLE_REASON


def _secret_limit(provider: str) -> int:
    return PASSWORD_MAX_LENGTH if provider == "finanzblick" else PIN_MAX_LENGTH


def _clean_url(raw: str) -> str:
    url = "".join(str(raw or "").split())
    if not url.lower().startswith("https://") or len(url) <= len("https://"):
        raise BankServiceError(
            "Die FinTS-Adresse muss mit https:// beginnen (steht auf der Webseite der Bank, "
            "meist unter „FinTS“ oder „HBCI PIN/TAN“)."
        )
    return url


def _clean_optional(raw: str | None) -> str | None:
    cleaned = str(raw or "").strip()
    return cleaned or None


# ---------- Lesen ----------------------------------------------------------------

_CONNECTION_COLUMNS: Final = (
    "id, provider, label, bank_code, server_url, login_name, customer_id, "
    "(pin_ciphertext is not null) as pin_stored, status, status_message, tan_mechanism, "
    "tan_medium, tan_options, tan_media, schedule_enabled, schedule_time, last_success_at, "
    "created_at"
)
_RUN_COLUMNS: Final = (
    "id, connection_id, kind, trigger, status, status_message, tan_challenge, result, "
    "account_link_ids, created_at, started_at, finished_at"
)


def _run_model(row: Any) -> BankFetchRun:
    result = row.result if isinstance(row.result, dict) else {}
    accounts = []
    # Nur ein Abruf traegt hier eine Liste. Einrichtungslaeufe aus 0.6.0
    # speicherten unter demselben Schluessel die Kontenzahl - an der darf die
    # Uebersicht nicht scheitern.
    entries = result.get("accounts")
    for item in entries if isinstance(entries, list) else []:
        if isinstance(item, dict):
            try:
                accounts.append(BankFetchRunAccountResult.model_validate(item))
            except ValueError:
                continue
    return BankFetchRun(
        id=row.id,
        connection_id=row.connection_id,
        kind=row.kind,
        trigger=row.trigger,
        status=row.status,
        status_message=row.status_message,
        tan_challenge=row.tan_challenge,
        to_review=int(result.get("to_review") or 0),
        accounts=accounts,
        account_link_ids=list(row.account_link_ids) if row.account_link_ids else None,
        created_at=row.created_at,
        started_at=row.started_at,
        finished_at=row.finished_at,
        is_active=row.status in ACTIVE_RUN_STATUSES,
    )


def _setup_step(
    row: Any, options: list[BankTanOption], links: list[BankAccountLink]
) -> str:
    if row.status in ("pin_invalid", "locked"):
        return "blocked"
    if row.provider == "finanzblick":
        # Kein TAN-Schritt: finanzblick erledigt den Bankverkehr selbst.
        if row.status != "active" or not links:
            return "loading_accounts"
        if not any(link.account_id and link.fetch_enabled for link in links):
            return "map_accounts"
        return "ready"
    if not options:
        return "discovering"
    current = next((o for o in options if o.code == row.tan_mechanism), None)
    if current is None:
        return "choose_tan"
    if current.needs_medium and row.tan_medium is None:
        # Erst eine Auswahl, wenn die Bank Geraete genannt hat; bis dahin
        # fragt der Einrichtungslauf sie gerade ab (eine leere Liste ersetzt
        # der Lauf selbst durch "ohne Geraetewahl").
        return "choose_medium" if row.tan_media else "discovering"
    if row.status != "active" or not links:
        return "loading_accounts"
    if not any(link.account_id and link.fetch_enabled for link in links):
        return "map_accounts"
    return "ready"


async def list_connections(
    session: AsyncSession, household_id: UUID, connection_id: UUID | None = None
) -> list[BankConnection]:
    params: dict[str, Any] = {"household_id": str(household_id)}
    where = "household_id = :household_id"
    if connection_id is not None:
        where += " and id = :connection_id"
        params["connection_id"] = str(connection_id)
    rows = (
        await session.execute(
            text(f"select {_CONNECTION_COLUMNS} from bank_connections where {where} "
                 "order by created_at"),
            params,
        )
    ).all()
    if not rows:
        return []
    ids = [str(row.id) for row in rows]
    # Erst die Abrufe, dann die Konten: der Abruf schreibt die Konten fort und
    # meldet sich danach fertig. In dieser Reihenfolge gehoert zu einem fertig
    # gelesenen Abruf immer auch sein Kontenstand - andersherum koennte die
    # Antwort einen fertigen Abruf mit dem Stand davor zeigen, und genau bei
    # dieser Antwort hoert die Oberflaeche auf nachzufragen.
    run_rows = (
        await session.execute(
            text(
                f"select distinct on (connection_id) {_RUN_COLUMNS} from bank_fetch_runs "
                "where household_id = :household_id and connection_id = any(cast(:ids as uuid[])) "
                "order by connection_id, created_at desc"
            ),
            {"household_id": str(household_id), "ids": ids},
        )
    ).all()
    link_rows = (
        await session.execute(
            text(
                # open_import_run_id nur, solange der Import noch zur Pruefung
                # steht: die Spalte selbst zeigt auch auf einen laengst
                # uebernommenen, bis der naechste Abruf sie ersetzt.
                "select b.id, b.connection_id, b.label, b.iban_masked, b.account_id, "
                "b.fetch_enabled, b.fetched_until, b.last_fetch_at, "
                "(select r.id from import_runs r where r.id = b.open_import_run_id "
                " and r.status = 'ready') as open_import_run_id, "
                "b.source_updated_at, b.source_warning, b.mapping_profile_id "
                "from bank_connection_accounts b "
                "where b.household_id = :household_id "
                "and b.connection_id = any(cast(:ids as uuid[])) "
                "order by b.created_at"
            ),
            {"household_id": str(household_id), "ids": ids},
        )
    ).all()
    links_by_connection: dict[str, list[BankAccountLink]] = {}
    for link in link_rows:
        links_by_connection.setdefault(str(link.connection_id), []).append(
            BankAccountLink(
                id=link.id,
                label=link.label,
                iban_masked=link.iban_masked,
                account_id=link.account_id,
                fetch_enabled=link.fetch_enabled,
                fetched_until=link.fetched_until,
                last_fetch_at=link.last_fetch_at,
                open_import_run_id=link.open_import_run_id,
                source_updated_at=link.source_updated_at,
                source_warning=link.source_warning,
                mapping_profile_id=link.mapping_profile_id,
            )
        )
    runs = {str(run.connection_id): _run_model(run) for run in run_rows}

    result: list[BankConnection] = []
    for row in rows:
        options = []
        for item in row.tan_options or []:
            if isinstance(item, dict) and item.get("code"):
                options.append(
                    BankTanOption(
                        code=str(item["code"]),
                        name=str(item.get("name") or item["code"]),
                        decoupled=bool(item.get("decoupled")),
                        needs_medium=bool(item.get("needs_medium")),
                    )
                )
        links = links_by_connection.get(str(row.id), [])
        current = next((o for o in options if o.code == row.tan_mechanism), None)
        result.append(
            BankConnection(
                id=row.id,
                provider=row.provider,
                label=row.label,
                bank_code=row.bank_code,
                server_url=row.server_url,
                login_name=row.login_name,
                customer_id=row.customer_id,
                pin_stored=bool(row.pin_stored),
                status=row.status,
                status_message=row.status_message,
                setup_step=_setup_step(row, options, links),  # type: ignore[arg-type]
                tan_mechanism=row.tan_mechanism,
                tan_mechanism_name=current.name if current else None,
                tan_medium=row.tan_medium,
                tan_options=options,
                tan_media=[str(m) for m in (row.tan_media or []) if isinstance(m, str)],
                schedule_enabled=row.schedule_enabled,
                schedule_time=row.schedule_time.strftime("%H:%M"),
                last_success_at=row.last_success_at,
                created_at=row.created_at,
                accounts=links,
                latest_run=runs.get(str(row.id)),
            )
        )
    return result


async def get_connection(
    session: AsyncSession, household_id: UUID, connection_id: UUID
) -> BankConnection:
    found = await list_connections(session, household_id, connection_id)
    if not found:
        raise BankNotFoundError("Bankverbindung nicht gefunden.")
    return found[0]


async def overview(session: AsyncSession, household_id: UUID) -> BankOverview:
    fints_available, fints_reason = availability()
    return BankOverview(
        available=True,
        unavailable_reason=None,
        fints_available=fints_available,
        fints_unavailable_reason=fints_reason,
        connections=await list_connections(session, household_id),
    )


async def list_runs(
    session: AsyncSession, household_id: UUID, connection_id: UUID
) -> list[BankFetchRun]:
    await get_connection(session, household_id, connection_id)
    rows = (
        await session.execute(
            text(
                f"select {_RUN_COLUMNS} from bank_fetch_runs where household_id = :household_id "
                "and connection_id = :connection_id order by created_at desc limit :limit"
            ),
            {
                "household_id": str(household_id),
                "connection_id": str(connection_id),
                "limit": RUN_HISTORY_LIMIT,
            },
        )
    ).all()
    return [_run_model(row) for row in rows]


async def get_run(session: AsyncSession, household_id: UUID, run_id: UUID) -> BankFetchRun:
    row = (
        await session.execute(
            text(
                f"select {_RUN_COLUMNS} from bank_fetch_runs where id = :id "
                "and household_id = :household_id"
            ),
            {"id": str(run_id), "household_id": str(household_id)},
        )
    ).first()
    if row is None:
        raise BankNotFoundError("Abruf nicht gefunden.")
    return _run_model(row)


# ---------- Schreiben ------------------------------------------------------------


async def _insert_run(
    session: AsyncSession,
    household_id: UUID,
    connection_id: UUID,
    kind: str,
    account_link_ids: list[UUID] | None = None,
) -> UUID:
    """Einen Durchlauf anlegen. Laeuft schon einer, gibt es einen Konflikt -
    nie zwei Anmeldungen gleichzeitig bei derselben Bank."""
    try:
        async with session.begin_nested():
            run_id = (
                await session.execute(
                    text(
                        "insert into bank_fetch_runs (household_id, connection_id, kind, "
                        "trigger, status_message, account_link_ids) values (:household_id, "
                        ":connection_id, :kind, 'manual', "
                        "'Wartet auf den Verarbeitungsdienst …', "
                        "cast(:account_link_ids as uuid[])) returning id"
                    ),
                    {
                        "household_id": str(household_id),
                        "connection_id": str(connection_id),
                        "kind": kind,
                        "account_link_ids": (
                            [str(link_id) for link_id in account_link_ids]
                            if account_link_ids
                            else None
                        ),
                    },
                )
            ).scalar_one()
    except IntegrityError as exc:
        raise BankConflictError(
            "Für diese Bankverbindung läuft gerade schon ein Abruf – bitte kurz warten."
        ) from exc
    return UUID(str(run_id))


async def create_connection(
    session: AsyncSession, household_id: UUID, payload: BankConnectionCreate
) -> tuple[UUID, UUID]:
    """Legt die Verbindung an und gleich den ersten Einrichtungslauf.
    Rueckgabe: (Verbindung, Durchlauf)."""
    bank_code: str | None = None
    server_url: str | None = None
    if payload.provider == "fints":
        available, reason = availability()
        if not available:
            raise BankConflictError(reason or UNAVAILABLE_REASON)
        if not payload.bank_code or not payload.server_url:
            raise BankServiceError("Für FinTS braucht es Bankleitzahl und FinTS-Adresse.")
        bank_code = payload.bank_code.strip()
        server_url = _clean_url(payload.server_url)
    elif "@" not in payload.login_name:
        raise BankServiceError(
            "Für finanzblick bitte die E-Mail-Adresse des buhl:Kontos angeben."
        )
    connection_id = uuid.uuid4()
    try:
        pin_cipher = seal_pin(
            household_id, connection_id, payload.pin, _secret_limit(payload.provider)
        )
    except BankSecretError as exc:
        raise BankServiceError(str(exc)) from exc
    await session.execute(
        text(
            "insert into bank_connections (id, household_id, provider, label, bank_code, "
            "server_url, login_name, customer_id, pin_ciphertext, schedule_enabled, "
            "schedule_time) values (:id, :household_id, :provider, :label, :bank_code, "
            ":server_url, :login_name, :customer_id, :pin, :schedule_enabled, "
            "cast(:schedule_time as time))"
        ),
        {
            "id": str(connection_id),
            "household_id": str(household_id),
            "provider": payload.provider,
            "label": payload.label.strip(),
            "bank_code": bank_code,
            "server_url": server_url,
            "login_name": payload.login_name.strip(),
            "customer_id": (
                _clean_optional(payload.customer_id) if payload.provider == "fints" else None
            ),
            "pin": pin_cipher,
            "schedule_enabled": payload.schedule_enabled,
            "schedule_time": payload.schedule_time,
        },
    )
    run_id = await _insert_run(session, household_id, connection_id, "setup")
    return connection_id, run_id


async def _connection_row(session: AsyncSession, household_id: UUID, connection_id: UUID) -> Any:
    row = (
        await session.execute(
            text(
                "select id, provider, bank_code, server_url, login_name, customer_id, status, "
                "tan_mechanism, tan_medium, tan_options, tan_media, "
                "(select count(*) from bank_connection_accounts a "
                " where a.connection_id = bank_connections.id) as account_count "
                "from bank_connections where id = :id and household_id = :household_id"
            ),
            {"id": str(connection_id), "household_id": str(household_id)},
        )
    ).first()
    if row is None:
        raise BankNotFoundError("Bankverbindung nicht gefunden.")
    return row


async def update_connection(
    session: AsyncSession,
    household_id: UUID,
    connection_id: UUID,
    payload: BankConnectionUpdate,
) -> UUID | None:
    """Aendert die Verbindung. Gibt den Einrichtungslauf zurueck, falls die
    Aenderung einen braucht (neue Zugangsdaten, neues Verfahren/Medium, neue
    PIN nach einer Sperre)."""
    row = await _connection_row(session, household_id, connection_id)
    fields = payload.model_fields_set
    if row.provider == "finanzblick":
        not_here = [
            name for name in ("bank_code", "server_url", "customer_id", "tan_mechanism",
                              "tan_medium")
            if name in fields and getattr(payload, name) is not None
        ]
        if not_here:
            raise BankServiceError(
                "Bankleitzahl, FinTS-Adresse und TAN-Verfahren gibt es bei finanzblick nicht."
            )
    sets: dict[str, str] = {}
    params: dict[str, Any] = {"id": str(connection_id), "household_id": str(household_id)}
    needs_setup_run = False

    if "label" in fields and payload.label is not None:
        sets["label"] = ":label"
        params["label"] = payload.label.strip()

    credentials_changed = False
    for name in ("bank_code", "server_url", "login_name", "customer_id"):
        if name not in fields:
            continue
        raw = getattr(payload, name)
        value: str | None
        if name == "server_url":
            value = _clean_url(raw or "")
        elif name == "customer_id":
            value = _clean_optional(raw)
        else:
            value = str(raw or "").strip()
            if not value:
                raise BankServiceError("Bankleitzahl und Anmeldename dürfen nicht leer sein.")
            if name == "login_name" and row.provider == "finanzblick" and "@" not in value:
                raise BankServiceError(
                    "Für finanzblick bitte die E-Mail-Adresse des buhl:Kontos angeben."
                )
        if value != getattr(row, name):
            sets[name] = f":{name}"
            params[name] = value
            credentials_changed = True
    if credentials_changed:
        # Andere Bank oder anderer Zugang: was die alte Bank angeboten hat,
        # gilt nicht mehr.
        sets.update(
            state_ciphertext="null",
            tan_options="'[]'::jsonb",
            tan_mechanism="null",
            tan_medium="null",
            tan_media="'[]'::jsonb",
            status="'needs_setup'",
            status_message="null",
        )
        needs_setup_run = True

    if "pin" in fields and payload.pin:
        try:
            sets["pin_ciphertext"] = ":pin"
            params["pin"] = seal_pin(
                household_id, connection_id, payload.pin, _secret_limit(row.provider)
            )
        except BankSecretError as exc:
            raise BankServiceError(str(exc)) from exc
        if row.status in ("pin_invalid", "locked") or row.status == "needs_setup":
            sets.setdefault("status", "'needs_setup'")
            sets["status_message"] = "null"
            needs_setup_run = True

    if not credentials_changed and "tan_mechanism" in fields and payload.tan_mechanism:
        codes = {str(o.get("code")): o for o in (row.tan_options or []) if isinstance(o, dict)}
        if payload.tan_mechanism not in codes:
            raise BankServiceError("Dieses TAN-Verfahren bietet die Bank nicht an.")
        if payload.tan_mechanism != row.tan_mechanism:
            sets.update(
                tan_mechanism=":tan_mechanism",
                tan_medium="null",
                tan_media="'[]'::jsonb",
                status="'needs_setup'",
                status_message="null",
            )
            params["tan_mechanism"] = payload.tan_mechanism
            needs_setup_run = True

    if not credentials_changed and "tan_medium" in fields and payload.tan_medium is not None:
        media = [str(m) for m in (row.tan_media or [])]
        medium = payload.tan_medium.strip()
        if medium not in media and not (medium == "" and not media):
            raise BankServiceError("Dieses TAN-Medium hat die Bank nicht genannt.")
        sets.update(tan_medium=":tan_medium", status="'needs_setup'", status_message="null")
        params["tan_medium"] = medium
        needs_setup_run = True

    if "schedule_enabled" in fields and payload.schedule_enabled is not None:
        sets["schedule_enabled"] = ":schedule_enabled"
        params["schedule_enabled"] = payload.schedule_enabled
    if "schedule_time" in fields and payload.schedule_time is not None:
        sets["schedule_time"] = "cast(:schedule_time as time)"
        params["schedule_time"] = payload.schedule_time

    if sets:
        assignments = ", ".join(f"{column} = {expression}" for column, expression in sets.items())
        await session.execute(
            text(
                f"update bank_connections set {assignments}, updated_at = now() "
                "where id = :id and household_id = :household_id"
            ),
            params,
        )

    if not needs_setup_run:
        return None
    if row.provider == "fints" and not availability()[0]:
        return None
    return await _insert_run(session, household_id, connection_id, "setup")


async def delete_connection(
    session: AsyncSession, household_id: UUID, connection_id: UUID
) -> None:
    result = await session.execute(
        text("delete from bank_connections where id = :id and household_id = :household_id"),
        {"id": str(connection_id), "household_id": str(household_id)},
    )
    if not result.rowcount:  # type: ignore[attr-defined]
        raise BankNotFoundError("Bankverbindung nicht gefunden.")


async def update_account_link(
    session: AsyncSession,
    household_id: UUID,
    connection_id: UUID,
    link_id: UUID,
    payload: BankAccountLinkUpdate,
) -> None:
    link = (
        await session.execute(
            text(
                "select id, account_id from bank_connection_accounts where id = :id "
                "and connection_id = :connection_id and household_id = :household_id"
            ),
            {"id": str(link_id), "connection_id": str(connection_id),
             "household_id": str(household_id)},
        )
    ).first()
    if link is None:
        raise BankNotFoundError("Bankkonto nicht gefunden.")

    sets: dict[str, str] = {}
    params: dict[str, Any] = {"id": str(link_id)}
    fields = payload.model_fields_set
    if "account_id" in fields:
        new_account = payload.account_id
        if new_account is not None:
            exists = (
                await session.execute(
                    text("select 1 from accounts where id = :id and household_id = :household_id"),
                    {"id": str(new_account), "household_id": str(household_id)},
                )
            ).first()
            if exists is None:
                raise BankNotFoundError("Konto nicht gefunden.")
        if (str(new_account) if new_account else None) != (
            str(link.account_id) if link.account_id else None
        ):
            # Anderes Zielkonto: der bisherige Abrufstand gehoert zum alten.
            sets.update(account_id=":account_id", fetched_until="null",
                        open_import_run_id="null")
            params["account_id"] = str(new_account) if new_account else None
    if "fetch_enabled" in fields and payload.fetch_enabled is not None:
        sets["fetch_enabled"] = ":fetch_enabled"
        params["fetch_enabled"] = payload.fetch_enabled
    if "mapping_profile_id" in fields:
        profile_id = payload.mapping_profile_id
        if profile_id is not None:
            profile = (
                await session.execute(
                    text(
                        "select bank_format from import_mapping_profiles where id = :id "
                        "and household_id = :household_id"
                    ),
                    {"id": str(profile_id), "household_id": str(household_id)},
                )
            ).first()
            if profile is None:
                raise BankNotFoundError("Spaltenprofil nicht gefunden.")
            if profile.bank_format != "csv_generic":
                raise BankServiceError(
                    "Für den Abruf passt nur ein CSV-Spaltenprofil (Format „CSV“)."
                )
        sets["mapping_profile_id"] = ":mapping_profile_id"
        params["mapping_profile_id"] = str(profile_id) if profile_id else None
    if not sets:
        return
    assignments = ", ".join(f"{column} = {expression}" for column, expression in sets.items())
    try:
        async with session.begin_nested():
            await session.execute(
                text(
                    f"update bank_connection_accounts set {assignments}, updated_at = now() "
                    "where id = :id"
                ),
                params,
            )
    except IntegrityError as exc:
        raise BankConflictError(
            "Dieses Konto bekommt seine Buchungen schon von einem anderen Bankkonto."
        ) from exc


async def request_run(
    session: AsyncSession,
    household_id: UUID,
    connection_id: UUID,
    kind: str,
    account_link_ids: list[UUID] | None = None,
) -> UUID:
    """account_link_ids: nur diese Bankkonten abrufen (nur bei 'fetch'); ohne
    Angabe alle, die zugeordnet sind und den Haken haben."""
    connection = await get_connection(session, household_id, connection_id)
    if account_link_ids is not None and kind != "fetch":
        raise BankServiceError("Eine Kontenauswahl gibt es nur beim Umsatzabruf.")
    if connection.provider == "fints":
        available, reason = availability()
        if not available:
            raise BankConflictError(reason or UNAVAILABLE_REASON)
    if connection.status in ("pin_invalid", "locked"):
        raise BankConflictError(
            connection.status_message
            or "Die Bankverbindung ist angehalten – bitte zuerst die PIN neu hinterlegen."
        )
    if not connection.pin_stored:
        raise BankConflictError("Keine PIN hinterlegt – bitte zuerst die PIN eingeben.")
    if kind == "fetch":
        if connection.status != "active":
            raise BankConflictError("Die Einrichtung ist noch nicht abgeschlossen.")
        fetchable = {
            link.id for link in connection.accounts if link.account_id and link.fetch_enabled
        }
        if not fetchable:
            raise BankConflictError(
                "Noch kein Bankkonto ist einem Konto der App zugeordnet."
            )
        if account_link_ids is not None:
            # Reihenfolge behalten, Doppelte fallen weg.
            chosen = list(dict.fromkeys(account_link_ids))
            if not chosen:
                # Eine leere Auswahl hiesse gespeichert "alle Konten".
                raise BankServiceError("Für den Abruf ist kein Konto gewählt.")
            if any(link_id not in fetchable for link_id in chosen):
                # Fremde, nicht zugeordnete oder ausgeschaltete Konten: nie
                # still weniger abrufen, als die Auswahl verspricht.
                raise BankConflictError(
                    "Mindestens ein gewähltes Konto ist nicht (mehr) zum Abruf eingerichtet – "
                    "bitte die Seite neu laden und erneut wählen."
                )
            return await _insert_run(session, household_id, connection_id, kind, chosen)
    return await _insert_run(session, household_id, connection_id, kind)


async def mark_run_not_queued(run_id: UUID, household_id: UUID, message: str) -> None:
    """Einreihen fehlgeschlagen: den Durchlauf sofort beenden, statt ihn bis
    zur Haengerkennung als 'wartet' stehen zu lassen. Eigene Transaktion - die
    Request-Transaktion ist bereits geschlossen."""
    async with get_session_factory()() as failure_session, failure_session.begin():
        await failure_session.execute(
            text(
                "update bank_fetch_runs set status = 'failed', status_message = :message, "
                "finished_at = now() where id = :id and household_id = :household_id "
                "and status = 'queued'"
            ),
            {"id": str(run_id), "household_id": str(household_id), "message": message},
        )
