"""Ablauf eines Bankabrufs: Einrichtung, Umsatzabruf, Zeitplan, Haengerkennung.

Ein Durchlauf (bank_fetch_runs) ist entweder
- 'setup': TAN-Verfahren und -Medium ermitteln und die Kontenliste laden -
  so weit, wie es ohne Rueckfrage geht; braucht es eine Wahl des Nutzers,
  endet der Lauf dort und der naechste macht nach der Wahl weiter.
- 'fetch': fuer jedes zugeordnete Bankkonto die gebuchten Umsaetze eines
  Zeitraums holen und als gewoehnlichen Importlauf (source 'bank_sync') zur
  Pruefung ablegen. Uebernommen wird nichts automatisch.

Der Bankverkehr selbst ist blockierend (python-fints) und laeuft in einem
eigenen Thread; Statusmeldungen an die Datenbank gehen von dort ueber die
Ereignisschleife (run_coroutine_threadsafe), jede in einer eigenen, sofort
committenden Sitzung - sonst saehe die Oberflaeche "wartet auf Freigabe" erst,
wenn alles vorbei ist.

Sicherheitsregel: lehnt die Bank die PIN ab oder sperrt sie den Zugang, wird
die PIN geloescht und die Verbindung angehalten. Kein Lauf - auch kein
geplanter - meldet sich danach mit dieser PIN noch einmal bei der Bank. Drei
Fehlversuche sperren den Online-Zugang.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from collections.abc import Callable, Coroutine
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from typing import Any, cast
from uuid import UUID

from app.bank.sealing import (
    BankSecretError,
    Pin,
    account_key,
    mask_iban,
    seal,
    unseal,
    unseal_pin,
)
from app.core.version import app_version
from sqlalchemy import text
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import IntegrityError

from worker.bank.finanzblick import FinanzblickAccount, FinanzblickClient
from worker.bank.gateway import (
    AccessLocked,
    BankAccountRef,
    BankError,
    BankGateway,
    BankRefused,
    Credentials,
    PinRejected,
    Product,
    Statement,
    TanInputRequired,
    TanOption,
    TanTimeout,
    TanWaiter,
    default_gateway,
)
from worker.config import get_settings
from worker.db import get_session_factory
from worker.imports.canonical import CanonicalTransaction
from worker.imports.parsers.camt import CamtParser
from worker.imports.parsers.csv_generic import GenericCsvParser
from worker.imports.parsers.mt940 import Mt940Parser, StatementSummary
from worker.imports.processor import process_parsed_import_run
from worker.notifications.push import PushMessage, send_expo_push_batch

logger = logging.getLogger(__name__)

# Erster Abruf eines Kontos: hoechstens so weit zurueck. Aeltere Umsaetze
# verlangen nach PSD2 bei jedem Abruf eine Freigabe - ein taeglicher Abruf
# wuerde dann jeden Morgen eine Push-Nachricht ausloesen.
FIRST_FETCH_MAX_DAYS = 89
# Erster Abruf eines Kontos, das schon Buchungen hat (z. B. aus Datei-
# Importen): ab ein paar Tagen vor der neuesten Buchung. Weiter zurueck kaeme
# nur Bekanntes - in einer anderen Schreibweise als im CSV-Export, also als
# "moegliche Dublette", die jemand von Hand wegklicken muesste.
FIRST_FETCH_OVERLAP_DAYS = 5
# Folgeabrufe: ab ein paar Tagen vor dem Ende des letzten Abrufs. Banken
# buchen mitunter mit Datum in der Vergangenheit (Kartenumsaetze, Korrekturen);
# die Ueberlappung kostet nichts, weil schon Bekanntes als exaktes Duplikat
# erkannt und nicht zur Pruefung vorgelegt wird.
REFETCH_OVERLAP_DAYS = 7
# Ein Lauf ohne Lebenszeichen gilt danach als abgebrochen. Liegt ueber
# Freigabe-Wartezeit plus Abruf und unter dem Zeitlimit des Actors nicht.
STALE_AFTER_MINUTES = 20
# Abstaende der Statusabfragen bei einer App-Freigabe, falls die Bank keine
# nennt (Sekunden), und die Untergrenze gegen zu eiliges Fragen.
# finanzblick aktualisiert Konten selbst; ist der letzte Stand aelter als
# das, sagt der Abruf es dazu (sonst sieht "keine neuen Buchungen" aus wie
# "es gab keine"). Mit eingeschalteter automatischer Umsatzabfrage fragt
# finanzblick mehrmals am Tag bei der Bank nach - einen Tag ohne heisst, sie
# laeuft nicht und Neues kommt erst, wenn jemand die finanzblick-App oeffnet.
FINANZBLICK_STALE_AFTER = timedelta(days=1)
_DEFAULT_FIRST_POLL = 5
_DEFAULT_NEXT_POLL = 3
_MIN_POLL = 2

PRODUCT_ID_MISSING = (
    "Auf dem Server ist keine FinTS-Produkt-ID eingetragen (FINTS_PRODUCT_ID in der .env). "
    "Ohne sie nimmt keine Bank eine Anfrage an; sie wird kostenlos bei der Deutschen "
    "Kreditwirtschaft beantragt."
)
_UNEXPECTED = (
    "Unerwarteter Fehler beim Bankabruf – Einzelheiten stehen im Protokoll des "
    "Verarbeitungsdienstes."
)


# ---------- Daten --------------------------------------------------------------


@dataclass(frozen=True)
class _Job:
    run_id: UUID
    household_id: UUID
    connection_id: UUID
    kind: str
    trigger: str
    # Beim Anstossen gewaehlte Bankkonten; None = alle zum Abruf eingerichteten.
    link_ids: tuple[UUID, ...] | None = None


@dataclass(frozen=True)
class _Connection:
    id: UUID
    household_id: UUID
    provider: str
    label: str
    bank_code: str | None
    server_url: str | None
    login_name: str
    customer_id: str | None
    pin_ciphertext: str | None
    state_ciphertext: str | None
    tan_mechanism: str | None
    tan_medium: str | None
    tan_options: list[TanOption]
    status: str
    status_message: str | None
    created_by: UUID | None


@dataclass
class _SetupOutcome:
    tan_options: list[TanOption] | None = None
    tan_mechanism: str | None = None
    tan_media: list[str] | None = None
    tan_medium: str | None = None
    accounts: list[BankAccountRef] | None = None
    state: bytes | None = None
    stop: str | None = None


@dataclass(frozen=True)
class _Target:
    bank_account_id: UUID
    account_id: UUID
    ref: BankAccountRef
    display: str
    start: date
    end: date
    open_import_run_id: UUID | None
    # Profil aus dem Importdialog (nur CSV-Quellen); None = automatisch.
    mapping_profile_id: UUID | None = None
    column_mapping: dict[str, str] | None = None


@dataclass
class _FetchOutcome:
    statements: list[tuple[_Target, Statement]] = field(default_factory=list)
    state: bytes | None = None


# ---------- Datenbank-Hilfen (je Aufruf eine eigene, committende Sitzung) -----


async def _execute(sql: str, params: dict[str, Any]) -> Any:
    session_factory = get_session_factory()
    async with session_factory() as session:
        result = cast(CursorResult[Any], await session.execute(text(sql), params))
        rows = result.all() if result.returns_rows else []
        await session.commit()
    return rows


async def _claim(run_id: UUID) -> _Job | None:
    rows = await _execute(
        "update bank_fetch_runs set status = 'running', started_at = now(), "
        "heartbeat_at = now(), status_message = 'Verbindung zur Bank wird aufgebaut …' "
        "where id = :id and status = 'queued' "
        "returning household_id, connection_id, kind, trigger, account_link_ids",
        {"id": str(run_id)},
    )
    if not rows:
        return None
    row = rows[0]
    return _Job(
        run_id=run_id,
        household_id=UUID(str(row.household_id)),
        connection_id=UUID(str(row.connection_id)),
        kind=str(row.kind),
        trigger=str(row.trigger),
        link_ids=(
            tuple(UUID(str(link_id)) for link_id in row.account_link_ids)
            if row.account_link_ids
            else None
        ),
    )


async def _progress(job: _Job, message: str, status: str = "running") -> None:
    await _execute(
        "update bank_fetch_runs set status = :status, status_message = :message, "
        "tan_challenge = case when :status = 'awaiting_tan' then tan_challenge else null end, "
        "heartbeat_at = now() where id = :id and status in ('running', 'awaiting_tan')",
        {"status": status, "message": message, "id": str(job.run_id)},
    )


async def _awaiting_tan(job: _Job, challenge: str) -> None:
    await _execute(
        "update bank_fetch_runs set status = 'awaiting_tan', tan_challenge = :challenge, "
        "status_message = 'Bitte den Zugriff in der Banking-App freigeben.', "
        "heartbeat_at = now() where id = :id",
        {"challenge": (challenge or "")[:500] or None, "id": str(job.run_id)},
    )


async def _heartbeat(job: _Job) -> None:
    await _execute(
        "update bank_fetch_runs set heartbeat_at = now() where id = :id",
        {"id": str(job.run_id)},
    )


async def _finish(
    job: _Job, status: str, message: str, result: dict[str, Any] | None = None
) -> None:
    await _execute(
        "update bank_fetch_runs set status = :status, status_message = :message, "
        "tan_challenge = null, result = cast(:result as jsonb), finished_at = now(), "
        "heartbeat_at = now() where id = :id",
        {
            "status": status,
            "message": message,
            "result": json.dumps(result or {}),
            "id": str(job.run_id),
        },
    )


async def _load_connection(job: _Job) -> _Connection | None:
    rows = await _execute(
        "select id, household_id, provider, label, bank_code, server_url, login_name, "
        "customer_id, "
        "pin_ciphertext, state_ciphertext, tan_mechanism, tan_medium, tan_options, status, "
        "status_message, created_by from bank_connections "
        "where id = :id and household_id = :household_id",
        {"id": str(job.connection_id), "household_id": str(job.household_id)},
    )
    if not rows:
        return None
    row = rows[0]
    options: list[TanOption] = []
    for item in row.tan_options or []:
        try:
            options.append(TanOption.from_json(dict(item)))
        except (KeyError, TypeError, ValueError):
            continue
    return _Connection(
        id=UUID(str(row.id)),
        household_id=UUID(str(row.household_id)),
        provider=str(row.provider),
        label=str(row.label),
        bank_code=row.bank_code,
        server_url=row.server_url,
        login_name=str(row.login_name),
        customer_id=row.customer_id,
        pin_ciphertext=row.pin_ciphertext,
        state_ciphertext=row.state_ciphertext,
        tan_mechanism=row.tan_mechanism,
        tan_medium=row.tan_medium,
        tan_options=options,
        status=str(row.status),
        status_message=row.status_message,
        created_by=UUID(str(row.created_by)) if row.created_by else None,
    )


async def _store_state(conn: _Connection, state: bytes | None) -> None:
    if not state:
        return
    await _execute(
        "update bank_connections set state_ciphertext = :state, updated_at = now() "
        "where id = :id",
        {"state": seal(conn.household_id, conn.id, "state", state), "id": str(conn.id)},
    )


async def _block_connection(conn: _Connection, status: str, message: str) -> None:
    """PIN abgelehnt oder Zugang gesperrt: PIN weg, Verbindung angehalten."""
    await _execute(
        "update bank_connections set status = :status, status_message = :message, "
        "pin_ciphertext = null, updated_at = now() where id = :id",
        {"status": status, "message": message, "id": str(conn.id)},
    )


async def _local_today(household_id: UUID) -> date:
    rows = await _execute(
        "select (now() at time zone timezone)::date as today from households where id = :id",
        {"id": str(household_id)},
    )
    return rows[0].today if rows else date.today()


async def _push(household_id: UUID, user_ids: list[UUID] | None, title: str, body: str,
                data: dict[str, Any]) -> None:
    """Push an die Geraete der genannten Mitglieder (None: alle mit Schreibrecht).
    Ohne Betraege und Kontodaten - nur, dass etwas zu tun ist."""
    params: dict[str, Any] = {"household_id": str(household_id)}
    user_filter = "and hm.role in ('owner', 'editor') "
    if user_ids is not None:
        if not user_ids:
            return
        user_filter = "and hm.user_id = any(cast(:user_ids as uuid[])) "
        params["user_ids"] = [str(u) for u in user_ids]
    try:
        rows = await _execute(
            "select distinct dpt.expo_token from household_members hm "
            "join device_push_tokens dpt on dpt.user_id = hm.user_id and dpt.is_valid "
            "where hm.household_id = :household_id and hm.status = 'active' " + user_filter,
            params,
        )
        messages = [
            PushMessage(to=str(row.expo_token), title=title, body=body, data=data) for row in rows
        ]
        if messages:
            await send_expo_push_batch(messages)
    except Exception:
        # Eine ausgebliebene Benachrichtigung darf den Abruf nicht scheitern lassen.
        logger.exception("Push zum Bankabruf fehlgeschlagen (household_id=%s)", household_id)


# ---------- Freigabe in der Banking-App ----------------------------------------


def _make_waiter(
    job: _Job,
    conn: _Connection,
    option: TanOption | None,
    loop: asyncio.AbstractEventLoop,
    sleeper: Callable[[float], None],
) -> TanWaiter:
    deadline = time.monotonic() + get_settings().bank_tan_wait_seconds
    first = max(_MIN_POLL, (option.first_poll_seconds if option else None) or _DEFAULT_FIRST_POLL)
    following = max(_MIN_POLL, (option.next_poll_seconds if option else None) or _DEFAULT_NEXT_POLL)
    announced = False

    def call(coro: Coroutine[Any, Any, None]) -> None:
        asyncio.run_coroutine_threadsafe(coro, loop).result()

    def wait(challenge: str, attempt: int) -> None:
        nonlocal announced
        if not announced:
            announced = True
            call(_awaiting_tan(job, challenge))
            if job.trigger == "schedule":
                # Bei einem geplanten Abruf schaut niemand zu - die Push-Nachricht
                # der Bank allein sagt nicht, dass wosmeigeld fragt.
                call(
                    _push(
                        conn.household_id,
                        [conn.created_by] if conn.created_by else [],
                        "Bankabruf wartet auf Freigabe",
                        f"{conn.label}: bitte den Zugriff in der Banking-App bestätigen.",
                        {"type": "bank_fetch", "connection_id": str(conn.id)},
                    )
                )
        else:
            call(_heartbeat(job))
        delay = first if attempt == 0 else following
        if time.monotonic() + delay > deadline:
            minutes = max(1, round(get_settings().bank_tan_wait_seconds / 60))
            raise TanTimeout(
                f"Die Freigabe in der Banking-App kam nicht innerhalb von {minutes} Minuten. "
                "Bitte „Jetzt abrufen“ wählen und die Anfrage in der App bestätigen."
            )
        sleeper(delay)

    return wait


def _option(conn: _Connection, code: str | None) -> TanOption | None:
    return next((o for o in conn.tan_options if o.code == code), None)


# ---------- Einrichtung --------------------------------------------------------


def _setup_work(
    job: _Job,
    conn: _Connection,
    creds: Credentials,
    state: bytes | None,
    gateway: BankGateway,
    outcome: _SetupOutcome,
    loop: asyncio.AbstractEventLoop,
    sleeper: Callable[[float], None],
) -> None:
    """Laeuft im Thread. Schreibt jeden erreichten Zwischenstand in `outcome`,
    damit er auch dann gespeichert wird, wenn ein spaeterer Schritt scheitert."""

    def say(message: str) -> None:
        asyncio.run_coroutine_threadsafe(_progress(job, message), loop).result()

    options = conn.tan_options
    current = state
    if not options:
        say("Frage die TAN-Verfahren der Bank ab …")
        options, current = gateway.discover(creds, None)
        outcome.tan_options, outcome.state = options, current
        if not options:
            raise BankRefused(
                "Die Bank bietet für diesen Zugang kein TAN-Verfahren an, das sich hier nutzen "
                "lässt."
            )

    codes = {o.code: o for o in options}
    mechanism = conn.tan_mechanism if conn.tan_mechanism in codes else None
    medium = conn.tan_medium if mechanism else None
    if mechanism is None:
        app_based = [o for o in options if o.decoupled]
        if len(options) == 1:
            mechanism = options[0].code
        elif len(app_based) == 1:
            # Genau ein Verfahren mit App-Freigabe: das einzige, das hier
            # funktioniert - eine Rueckfrage waere reine Formsache.
            mechanism = app_based[0].code
        else:
            outcome.stop = "choose_tan"
            return
        outcome.tan_mechanism = mechanism

    option = codes[mechanism]
    if not option.decoupled:
        raise TanInputRequired(
            f"„{option.name}“ verlangt eine eingetippte TAN. Unterstützt ist nur die Freigabe "
            "in der Banking-App – bitte ein App-Verfahren wählen."
        )

    if option.needs_medium and medium is None:
        say("Frage die TAN-Medien ab …")
        media, current = gateway.tan_media(creds, current, mechanism)
        outcome.tan_media, outcome.state = media, current
        if len(media) == 1:
            medium = media[0]
        elif not media:
            # Manche Sparkassen verlangen das Feld, nennen aber kein Medium -
            # und sind mit einem leeren Namen zufrieden.
            medium = ""
        else:
            outcome.stop = "choose_medium"
            return
        outcome.tan_medium = medium

    say("Lade die Kontenliste – eventuell ist eine Freigabe in der Banking-App nötig …")
    waiter = _make_waiter(job, conn, option, loop, sleeper)
    with gateway.session(creds, current, mechanism, medium, waiter) as session:
        say("Kontenliste wird geladen …")
        outcome.accounts = session.accounts()
    outcome.state = session.final_state or current


async def _save_setup(conn: _Connection, outcome: _SetupOutcome) -> int:
    """Zwischenstand speichern; gibt die Zahl der gemeldeten Konten zurueck."""
    # Spalte -> Ausdruck; spaetere Eintraege ueberschreiben fruehere (neu
    # ermittelte Verfahren setzen die Wahl zurueck, eine automatische Wahl
    # im selben Lauf setzt sie wieder).
    sets: dict[str, str] = {}
    params: dict[str, Any] = {"id": str(conn.id)}
    if outcome.tan_options is not None:
        sets.update(
            tan_options="cast(:tan_options as jsonb)",
            tan_mechanism="null",
            tan_medium="null",
            tan_media="'[]'::jsonb",
        )
        params["tan_options"] = json.dumps([o.as_json() for o in outcome.tan_options])
    if outcome.tan_mechanism is not None:
        sets["tan_mechanism"] = ":tan_mechanism"
        params["tan_mechanism"] = outcome.tan_mechanism
    if outcome.tan_media is not None:
        sets["tan_media"] = "cast(:tan_media as jsonb)"
        params["tan_media"] = json.dumps(outcome.tan_media)
    if outcome.tan_medium is not None:
        sets["tan_medium"] = ":tan_medium"
        params["tan_medium"] = outcome.tan_medium
    if outcome.state:
        sets["state_ciphertext"] = ":state"
        params["state"] = seal(conn.household_id, conn.id, "state", outcome.state)
    if outcome.stop == "choose_tan":
        sets.update(status="'needs_setup'",
                    status_message="'Bitte das TAN-Verfahren wählen.'")
    elif outcome.stop == "choose_medium":
        sets.update(status="'needs_setup'",
                    status_message="'Bitte das TAN-Medium (Gerät) wählen.'")
    elif outcome.accounts is not None:
        sets.update(status="'active'", status_message="null")
    if sets:
        assignments = ", ".join(f"{column} = {expression}" for column, expression in sets.items())
        await _execute(
            f"update bank_connections set {assignments}, updated_at = now() where id = :id",
            params,
        )

    if outcome.accounts is None:
        return 0
    await _upsert_accounts(conn, outcome.accounts)
    return len(outcome.accounts)


async def _upsert_accounts(
    conn: _Connection,
    accounts: list[BankAccountRef],
    sources: dict[str, tuple[datetime | None, str | None]] | None = None,
) -> None:
    """Gemeldete Konten anlegen bzw. auffrischen. Zuordnung und Abrufstand
    bleiben dabei unangetastet. `sources` (je Identitaet): Stand und Hinweis
    der Quelle, bei finanzblick."""
    for account in accounts:
        identity = account.identity()
        key = account_key(conn.household_id, conn.id, identity)
        updated_at, warning = (sources or {}).get(identity, (None, None))
        await _execute(
            "insert into bank_connection_accounts (household_id, connection_id, account_key, "
            "account_ciphertext, iban_masked, label, source_updated_at, source_warning) "
            "values (:household_id, :connection_id, :key, :cipher, :iban_masked, :label, "
            ":source_updated_at, :source_warning) "
            "on conflict (connection_id, account_key) do update set "
            "account_ciphertext = excluded.account_ciphertext, "
            "iban_masked = excluded.iban_masked, "
            "label = coalesce(excluded.label, bank_connection_accounts.label), "
            "source_updated_at = excluded.source_updated_at, "
            "source_warning = excluded.source_warning, "
            "updated_at = now()",
            {
                "household_id": str(conn.household_id),
                "connection_id": str(conn.id),
                "key": key,
                "cipher": seal(
                    conn.household_id, conn.id, f"account:{key}",
                    json.dumps(account.as_json()).encode("utf-8"),
                ),
                "iban_masked": mask_iban(account.iban),
                "label": (account.label or "")[:80] or None,
                "source_updated_at": updated_at,
                "source_warning": warning,
            },
        )


async def _run_setup(
    job: _Job,
    conn: _Connection,
    creds: Credentials,
    state: bytes | None,
    gateway: BankGateway,
    sleeper: Callable[[float], None],
) -> None:
    outcome = _SetupOutcome()
    loop = asyncio.get_running_loop()
    try:
        await asyncio.to_thread(
            _setup_work, job, conn, creds, state, gateway, outcome, loop, sleeper
        )
    finally:
        accounts = await _save_setup(conn, outcome)
    if outcome.stop == "choose_tan":
        await _finish(job, "completed", "Bitte das TAN-Verfahren wählen.", {"step": "choose_tan"})
    elif outcome.stop == "choose_medium":
        await _finish(
            job, "completed", "Bitte das TAN-Medium (Gerät) wählen.", {"step": "choose_medium"}
        )
    else:
        message = (
            f"{accounts} Konto gefunden." if accounts == 1 else f"{accounts} Konten gefunden."
        )
        await _finish(
            job, "completed", message, {"step": "accounts", "account_count": accounts}
        )


# ---------- Umsatzabruf --------------------------------------------------------


def _no_targets_message(job: _Job, what: str) -> str:
    if job.link_ids is not None:
        return (
            "Die gewählten Konten sind nicht mehr zum Abruf eingerichtet – bitte unter "
            "Einstellungen › Bankverbindungen prüfen."
        )
    return (
        f"Kein {what} ist einem Konto der App zugeordnet – bitte unter Einstellungen › "
        "Bankverbindungen zuordnen."
    )


async def _load_targets(job: _Job, conn: _Connection, today: date) -> list[_Target]:
    """Die Konten dieses Abrufs: alle zugeordneten mit Haken - oder davon nur
    die, die beim Anstossen gewaehlt wurden."""
    rows = await _execute(
        "select b.id, b.account_id, b.account_ciphertext, b.account_key, b.label, "
        "b.iban_masked, b.fetched_until, b.open_import_run_id, a.name as account_name, "
        "r.period_start as open_period_start, "
        "p.id as mapping_profile_id, p.column_mapping, "
        "(select max(t.booked_date) from transactions t "
        "  where t.account_id = b.account_id and not t.is_archived) as newest_booking "
        "from bank_connection_accounts b "
        "join accounts a on a.id = b.account_id and a.household_id = b.household_id "
        "left join import_runs r on r.id = b.open_import_run_id and r.status = 'ready' "
        "left join import_mapping_profiles p on p.id = b.mapping_profile_id "
        "  and p.household_id = b.household_id and p.bank_format = 'csv_generic' "
        "where b.connection_id = :connection_id and b.household_id = :household_id "
        "and b.fetch_enabled and b.account_id is not null "
        "and (cast(:link_ids as uuid[]) is null or b.id = any(cast(:link_ids as uuid[]))) "
        "order by b.created_at",
        {
            "connection_id": str(conn.id),
            "household_id": str(conn.household_id),
            "link_ids": (
                [str(link_id) for link_id in job.link_ids] if job.link_ids is not None else None
            ),
        },
    )
    earliest = today - timedelta(days=FIRST_FETCH_MAX_DAYS)
    targets: list[_Target] = []
    for row in rows:
        ref = BankAccountRef.from_json(
            json.loads(
                unseal(
                    conn.household_id, conn.id, f"account:{row.account_key}",
                    str(row.account_ciphertext),
                ).decode("utf-8")
            )
        )
        if row.fetched_until is not None:
            start = row.fetched_until - timedelta(days=REFETCH_OVERLAP_DAYS)
        elif row.newest_booking is not None:
            start = row.newest_booking - timedelta(days=FIRST_FETCH_OVERLAP_DAYS)
        else:
            start = earliest
        if row.open_period_start is not None:
            # Ein noch offener Abruf wird gleich ersetzt - der neue muss alles
            # abdecken, was der alte zur Pruefung vorgelegt hatte.
            start = min(start, row.open_period_start)
        start = min(max(start, earliest), today)
        display = str(row.label or row.iban_masked or row.account_name)
        targets.append(
            _Target(
                bank_account_id=UUID(str(row.id)),
                account_id=UUID(str(row.account_id)),
                ref=ref,
                display=display,
                start=start,
                end=today,
                open_import_run_id=(
                    UUID(str(row.open_import_run_id))
                    if row.open_import_run_id and row.open_period_start is not None
                    else None
                ),
                mapping_profile_id=(
                    UUID(str(row.mapping_profile_id)) if row.mapping_profile_id else None
                ),
                column_mapping=(
                    {str(k): str(v) for k, v in dict(row.column_mapping).items() if v}
                    if row.mapping_profile_id and row.column_mapping
                    else None
                ),
            )
        )
    return targets


def _fetch_work(
    job: _Job,
    conn: _Connection,
    creds: Credentials,
    state: bytes | None,
    gateway: BankGateway,
    targets: list[_Target],
    outcome: _FetchOutcome,
    loop: asyncio.AbstractEventLoop,
    sleeper: Callable[[float], None],
) -> None:
    def say(message: str) -> None:
        asyncio.run_coroutine_threadsafe(_progress(job, message), loop).result()

    if not conn.tan_mechanism:
        raise BankRefused("Die Einrichtung ist nicht abgeschlossen (kein TAN-Verfahren gewählt).")
    option = _option(conn, conn.tan_mechanism)
    waiter = _make_waiter(job, conn, option, loop, sleeper)
    with gateway.session(creds, state, conn.tan_mechanism, conn.tan_medium, waiter) as session:
        for target in targets:
            say(f"Rufe {target.display} ab …")
            outcome.statements.append((target, session.statements(target.ref, target.start,
                                                                  target.end)))
    outcome.state = session.final_state


_SPACES = re.compile(r"\s+")


def _squash(value: str | None) -> str | None:
    """finanzblick fuellt Verwendungszwecke mit Leerzeichenketten auf (feste
    Feldbreiten der Bank). Fuer Anzeige und Regeln zaehlt nur der Text."""
    if value is None:
        return None
    return _SPACES.sub(" ", value).strip() or None


def _parse_statement(
    statement: Statement,
    column_mapping: dict[str, str] | None = None,
) -> tuple[str, list[CanonicalTransaction], StatementSummary | None]:
    if statement.format == "csv":
        csv_parser = GenericCsvParser()
        parsed: list[CanonicalTransaction] = []
        for document in statement.documents:
            rows = (
                csv_parser.parse_with_mapping(document, column_mapping)
                if column_mapping
                else csv_parser.parse(document)
            )
            for tx in rows:
                parsed.append(
                    replace(tx, payee_raw=_squash(tx.payee_raw), purpose=_squash(tx.purpose))
                )
        return "csv_generic", parsed, None
    if statement.format == "camt":
        parser = CamtParser()
        transactions: list[CanonicalTransaction] = []
        for document in statement.documents:
            transactions.extend(parser.parse(document))
        return "camt", transactions, None
    text_bytes = b"\r\n".join(statement.documents)
    if not text_bytes.strip():
        return "mt940", [], None
    transactions, summary = Mt940Parser().parse_statement(text_bytes)
    return "mt940", transactions, summary


async def _stage_statement(
    job: _Job, conn: _Connection, target: _Target, statement: Statement
) -> dict[str, Any]:
    """Einen abgerufenen Auszug als Importlauf ablegen. Ergebnis fuer result."""
    detected_format, transactions, summary = _parse_statement(
        statement, target.column_mapping
    )
    payload = b"".join(statement.documents)
    filename = (
        f"Bankabruf {conn.label} – {target.display} "
        f"({target.start:%d.%m.%Y} – {target.end:%d.%m.%Y})"
    )
    session_factory = get_session_factory()
    async with session_factory() as session:
        run_id = (
            await session.execute(
                text(
                    "insert into import_runs (household_id, account_id, mapping_profile_id, "
                    "filename, file_hash, file_size_bytes, status, source, period_start, "
                    "period_end) values (:household_id, :account_id, :mapping_profile_id, "
                    ":filename, :file_hash, :size, 'pending', 'bank_sync', :start, :end) "
                    "returning id"
                ),
                {
                    "household_id": str(conn.household_id),
                    "account_id": str(target.account_id),
                    "mapping_profile_id": (
                        str(target.mapping_profile_id)
                        if target.mapping_profile_id and statement.format == "csv"
                        else None
                    ),
                    "filename": filename[:250],
                    "file_hash": hashlib.sha256(payload).hexdigest(),
                    "size": len(payload),
                    "start": target.start,
                    "end": target.end,
                },
            )
        ).scalar_one()
        await session.commit()
        staged = await process_parsed_import_run(
            session, UUID(str(run_id)), detected_format, transactions, summary
        )

    entry: dict[str, Any] = {
        "bank_account_id": str(target.bank_account_id),
        "label": target.display,
        "period": [target.start.isoformat(), target.end.isoformat()],
        "rows": len(transactions),
    }
    if not staged:
        entry["import_run_id"] = str(run_id)
        entry["error"] = "Die abgerufenen Umsätze ließen sich nicht einlesen."
        return entry

    counts = (
        await _execute(
            "select count(*) filter (where status = 'new') as new_rows, "
            "count(*) filter (where status = 'transfer_candidate') as transfers, "
            "count(*) filter (where status = 'duplicate_possible') as possible "
            "from import_rows where import_run_id = :id",
            {"id": str(run_id)},
        )
    )[0]
    to_review = int(counts.new_rows) + int(counts.transfers) + int(counts.possible)

    # Erst jetzt, nach erfolgreichem Einlesen, den alten offenen Abruf ersetzen:
    # scheiterte der neue, blieben dessen Buchungen sonst ohne Vorlage.
    if target.open_import_run_id is not None:
        await _retire_open_run(target.open_import_run_id, conn.household_id)

    open_run: str | None = str(run_id)
    if to_review == 0:
        # Nichts zu pruefen: kein Eintrag in der Importliste, der nur "0 neu"
        # sagt - taeglich einer je Konto waere reines Rauschen.
        await _execute(
            "delete from import_runs where id = :id and household_id = :household_id",
            {"id": str(run_id), "household_id": str(conn.household_id)},
        )
        open_run = None
    await _execute(
        "update bank_connection_accounts set fetched_until = :end, last_fetch_at = now(), "
        "open_import_run_id = :open_run, updated_at = now() where id = :id",
        {"end": target.end, "open_run": open_run, "id": str(target.bank_account_id)},
    )
    entry.update(
        {
            "import_run_id": open_run,
            "new": int(counts.new_rows),
            "transfers": int(counts.transfers),
            "possible_duplicates": int(counts.possible),
        }
    )
    return entry


async def _retire_open_run(import_run_id: UUID, household_id: UUID) -> None:
    """Den bisher offenen Abruf-Import ersetzen.

    Nichts entschieden: weg damit (Zeilen per Kaskade). Teilweise entschieden:
    Uebernommenes bleibt mit seiner Herkunft stehen, ebenso als Dublette
    Bestaetigtes - daran erkennt der naechste Abruf dieselbe Zeile wieder,
    statt erneut zu fragen. Der ungepruefte Rest faellt weg, er liegt im
    neuen Abruf erneut zur Pruefung vor."""
    session_factory = get_session_factory()
    async with session_factory() as session:
        decided = (
            await session.execute(
                text(
                    "select count(*) from import_rows where import_run_id = :id "
                    "and status in ('committed', 'skipped')"
                ),
                {"id": str(import_run_id)},
            )
        ).scalar_one()
        if int(decided) == 0:
            await session.execute(
                text(
                    "delete from import_runs where id = :id and household_id = :household_id "
                    "and source = 'bank_sync' and status = 'ready'"
                ),
                {"id": str(import_run_id), "household_id": str(household_id)},
            )
        else:
            await session.execute(
                text(
                    "delete from import_rows where import_run_id = :id "
                    "and status not in ('committed', 'skipped')"
                ),
                {"id": str(import_run_id)},
            )
            await session.execute(
                text(
                    "update import_runs set status = 'completed', completed_at = now(), "
                    "error_message = 'Der ungeprüfte Rest wurde durch einen neueren Bankabruf "
                    "ersetzt.' where id = :id and household_id = :household_id "
                    "and status = 'ready'"
                ),
                {"id": str(import_run_id), "household_id": str(household_id)},
            )
        await session.commit()


async def _run_fetch(
    job: _Job,
    conn: _Connection,
    creds: Credentials,
    state: bytes | None,
    gateway: BankGateway,
    sleeper: Callable[[float], None],
) -> None:
    if conn.status != "active":
        await _finish(
            job, "failed",
            conn.status_message or "Die Einrichtung der Bankverbindung ist nicht abgeschlossen.",
        )
        return
    today = await _local_today(conn.household_id)
    targets = await _load_targets(job, conn, today)
    if not targets:
        await _finish(job, "failed", _no_targets_message(job, "Bankkonto"))
        return

    outcome = _FetchOutcome()
    loop = asyncio.get_running_loop()
    entries: list[dict[str, Any]] = []
    try:
        await asyncio.to_thread(
            _fetch_work, job, conn, creds, state, gateway, targets, outcome, loop, sleeper
        )
    finally:
        # Was schon abgerufen ist, wird abgelegt - auch wenn ein spaeteres
        # Konto scheiterte.
        await _store_state(conn, outcome.state)
        for target, statement in outcome.statements:
            try:
                entries.append(await _stage_statement(job, conn, target, statement))
            except Exception:
                logger.exception(
                    "Abgerufene Umsaetze konnten nicht abgelegt werden (bank_fetch_run=%s)",
                    job.run_id,
                )
                entries.append(
                    {
                        "bank_account_id": str(target.bank_account_id),
                        "label": target.display,
                        "error": "Die abgerufenen Umsätze ließen sich nicht ablegen.",
                    }
                )

    await _conclude_fetch(job, conn, entries)


async def _conclude_fetch(job: _Job, conn: _Connection, entries: list[dict[str, Any]]) -> None:
    """Abschluss eines Umsatzabrufs: Meldung, Ergebnis, Push."""
    fresh = sum(int(e.get("new", 0)) + int(e.get("transfers", 0)) for e in entries)
    possible = sum(int(e.get("possible_duplicates", 0)) for e in entries)
    new_total = fresh + possible
    failed = [e for e in entries if e.get("error")]
    stale = [e for e in entries if e.get("warning")]
    await _execute(
        "update bank_connections set last_success_at = now(), updated_at = now() where id = :id",
        {"id": str(conn.id)},
    )
    found = _review_phrase(fresh, possible)
    message = f"{found} zum Prüfen unter Importe." if found else "Keine neuen Buchungen."
    if failed:
        message += f" Bei {_accounts_phrase(len(failed))} ging das Einlesen schief."
    if stale:
        # Sonst sieht "keine neuen Buchungen" aus, als gaebe es keine: der
        # Abruf holt nur, was finanzblick schon von der Bank geholt hat.
        message += (
            f" Hinweis: finanzblick hat {_accounts_phrase(len(stale))} zuletzt nicht bei der "
            "Bank aktualisiert – Neues kommt erst, wenn finanzblick es holt. In der "
            "finanzblick-App aktualisieren, dann erneut abrufen."
        )
    await _finish(
        job, "failed" if failed and len(failed) == len(entries) else "completed", message,
        {"accounts": entries, "to_review": new_total},
    )
    if new_total and job.trigger == "schedule":
        await _push(
            conn.household_id,
            None,
            "Neue Buchungen zum Prüfen",
            f"{conn.label}: {found} aus dem Bankabruf.",
            {"type": "bank_fetch", "connection_id": str(conn.id)},
        )


def _accounts_phrase(count: int) -> str:
    return "1 Konto" if count == 1 else f"{count} Konten"


def _review_phrase(fresh: int, possible: int) -> str:
    """"3 neue Buchungen und 2 mögliche Dubletten" - getrennt, weil eine
    mögliche Dublette meist schon gebucht ist und nur bestaetigt werden will."""
    parts = []
    if fresh:
        parts.append("1 neue Buchung" if fresh == 1 else f"{fresh} neue Buchungen")
    if possible:
        parts.append("1 mögliche Dublette" if possible == 1 else f"{possible} mögliche Dubletten")
    return " und ".join(parts)


# ---------- finanzblick --------------------------------------------------------


def _finanzblick_ref(account: FinanzblickAccount) -> BankAccountRef:
    return BankAccountRef(
        iban=account.iban,
        bic=None,
        account_number=None,
        subaccount=None,
        bank_code=account.bank_code,
        label=account.label(),
        remote_id=account.id,
    )


def _finanzblick_warning(account: FinanzblickAccount, now: datetime) -> str | None:
    if account.autobanking_failed:
        return (
            "finanzblick konnte dieses Konto zuletzt nicht aktualisieren – bitte in "
            "finanzblick öffnen und aktualisieren (eventuell will die Bank eine TAN)."
        )
    if account.updated_at is not None and now - account.updated_at > FINANZBLICK_STALE_AFTER:
        return (
            f"finanzblick hat dieses Konto seit {account.updated_at:%d.%m.%Y} nicht bei der "
            "Bank aktualisiert – in der finanzblick-App aktualisieren oder dort die "
            "automatische Umsatzabfrage einschalten."
        )
    return None


async def _run_finanzblick(
    job: _Job,
    conn: _Connection,
    password: Pin,
    factory: Callable[[str, Pin], FinanzblickClient],
) -> None:
    """Einrichtung und Abruf ueber finanzblick in einer Sitzung: anmelden,
    Kontenliste auffrischen, bei 'fetch' je zugeordnetem Konto die CSV holen.
    Abgelegt wird nach dem Abmelden - ueber denselben Weg wie bei FinTS."""
    statements: list[tuple[_Target, Statement, str | None]] = []
    entries: list[dict[str, Any]] = []
    now = datetime.now(UTC)
    await _progress(job, "Melde mich bei finanzblick an …")
    async with factory(conn.login_name, password) as client:
        await _progress(job, "Lese die Konten bei finanzblick …")
        accounts = [account for account in await client.accounts() if not account.archived]
        refs = [_finanzblick_ref(account) for account in accounts]
        warnings = {
            ref.identity(): (account.updated_at, _finanzblick_warning(account, now))
            for ref, account in zip(refs, accounts, strict=True)
        }
        await _upsert_accounts(conn, refs, warnings)
        if job.kind == "setup":
            await _execute(
                "update bank_connections set status = 'active', status_message = null, "
                "updated_at = now() where id = :id",
                {"id": str(conn.id)},
            )
            count = len(accounts)
            await _finish(
                job, "completed",
                f"{count} Konto gefunden." if count == 1 else f"{count} Konten gefunden.",
                {"step": "accounts", "account_count": count},
            )
            return

        today = await _local_today(conn.household_id)
        targets = await _load_targets(job, conn, today)
        if not targets:
            await _finish(job, "failed", _no_targets_message(job, "finanzblick-Konto"))
            return
        by_id = {account.id: account for account in accounts}
        for target in targets:
            account = by_id.get(target.ref.remote_id or "")
            if account is None:
                entries.append(
                    {
                        "bank_account_id": str(target.bank_account_id),
                        "label": target.display,
                        "error": "Dieses Konto gibt es bei finanzblick nicht mehr.",
                    }
                )
                continue
            await _progress(job, f"Hole {target.display} …")
            document = await client.export_csv(account, target.start, target.end)
            statements.append(
                (target, Statement("csv", [document]), _finanzblick_warning(account, now))
            )

    for target, statement, warning in statements:
        try:
            entry = await _stage_statement(job, conn, target, statement)
        except Exception:
            logger.exception(
                "Abgerufene Umsaetze konnten nicht abgelegt werden (bank_fetch_run=%s)",
                job.run_id,
            )
            entry = {
                "bank_account_id": str(target.bank_account_id),
                "label": target.display,
                "error": "Die abgerufenen Umsätze ließen sich nicht ablegen.",
            }
        if warning:
            entry["warning"] = warning
        entries.append(entry)
    await _conclude_fetch(job, conn, entries)


# ---------- Einstieg -----------------------------------------------------------


async def run_bank_job(
    run_id: UUID | str,
    *,
    gateway_factory: Callable[[Product], BankGateway] = default_gateway,
    sleeper: Callable[[float], None] = time.sleep,
    finanzblick_factory: Callable[[str, Pin], FinanzblickClient] = FinanzblickClient,
) -> None:
    job = await _claim(UUID(str(run_id)))
    if job is None:
        return
    conn: _Connection | None = None
    try:
        conn = await _load_connection(job)
        if conn is None:
            await _finish(job, "failed", "Die Bankverbindung gibt es nicht mehr.")
            return
        if conn.status in ("pin_invalid", "locked"):
            await _finish(
                job, "failed",
                conn.status_message or "Die Bankverbindung ist angehalten – bitte die PIN neu "
                "hinterlegen.",
            )
            return
        if not conn.pin_ciphertext:
            await _finish(
                job, "failed",
                "Keine PIN bzw. kein Passwort hinterlegt – bitte unter Einstellungen › "
                "Bankverbindungen eingeben.",
            )
            return
        secret = unseal_pin(conn.household_id, conn.id, conn.pin_ciphertext)
        if conn.provider == "finanzblick":
            await _run_finanzblick(job, conn, secret, finanzblick_factory)
            return
        product_id = get_settings().fints_product_id.strip()
        if not product_id:
            await _finish(job, "failed", PRODUCT_ID_MISSING)
            return
        creds = Credentials(
            bank_code=conn.bank_code or "",
            server_url=conn.server_url or "",
            login_name=conn.login_name,
            customer_id=conn.customer_id,
            pin=secret,
        )
        state: bytes | None = None
        if conn.state_ciphertext:
            try:
                state = unseal(conn.household_id, conn.id, "state", conn.state_ciphertext)
            except BankSecretError:
                # Der Zustand ist nur ein Zwischenspeicher der Bankparameter;
                # ohne ihn meldet sich der Client einmal neu an.
                state = None
        gateway = gateway_factory(Product(product_id=product_id, version=app_version()))
        if job.kind == "setup":
            await _run_setup(job, conn, creds, state, gateway, sleeper)
        else:
            await _run_fetch(job, conn, creds, state, gateway, sleeper)
    except PinRejected as exc:
        if conn is not None:
            await _block_connection(conn, "pin_invalid", str(exc))
        await _finish(job, "failed", str(exc), {"error": exc.code})
    except AccessLocked as exc:
        if conn is not None:
            await _block_connection(conn, "locked", str(exc))
        await _finish(job, "failed", str(exc), {"error": exc.code})
    except TanTimeout as exc:
        await _finish(job, "tan_timeout", str(exc), {"error": exc.code})
    except BankError as exc:
        await _finish(job, "failed", str(exc), {"error": exc.code})
    except BankSecretError as exc:
        await _finish(job, "failed", str(exc), {"error": "secret"})
    except Exception:
        logger.exception("Bankabruf fehlgeschlagen (bank_fetch_run=%s)", job.run_id)
        await _finish(job, "failed", _UNEXPECTED, {"error": "unexpected"})


# ---------- Zeitplan und Haengerkennung ----------------------------------------


async def enqueue_due_fetches(send: Callable[[str], Any]) -> list[str]:
    """Faellige geplante Abrufe anlegen und einreihen.

    Faellig ist eine aktive Verbindung, deren Uhrzeit (in der Zeitzone des
    Haushalts) heute erreicht ist und die heute noch nicht dran war. Die
    Markierung last_scheduled_on wird VOR dem Einreihen gesetzt: ein Fehler
    beim Einreihen kostet hoechstens den heutigen Abruf, ein doppelter Abruf
    (zweite Freigabe-Push am Morgen) waere schlimmer.

    Laeuft gerade ein Abruf von Hand, deckt er den heutigen mit ab - ausser er
    gilt nur einzelnen Konten: dann wartet der geplante, bis der fertig ist,
    statt fuer die uebrigen Konten den Tag auszulassen."""
    due = await _execute(
        "with due as ("
        "  select c.id, (now() at time zone h.timezone)::date as local_day "
        "  from bank_connections c join households h on h.id = c.household_id "
        "  where c.schedule_enabled and c.status = 'active' and c.pin_ciphertext is not null "
        "  and (now() at time zone h.timezone)::time >= c.schedule_time "
        "  and (c.last_scheduled_on is null "
        "       or c.last_scheduled_on < (now() at time zone h.timezone)::date) "
        "  and exists (select 1 from bank_connection_accounts a where a.connection_id = c.id "
        "              and a.account_id is not null and a.fetch_enabled) "
        "  and not exists (select 1 from bank_fetch_runs r where r.connection_id = c.id "
        "                  and r.status in ('queued', 'running', 'awaiting_tan') "
        "                  and r.account_link_ids is not null) "
        "  for update of c skip locked"
        ") update bank_connections c set last_scheduled_on = due.local_day from due "
        "where c.id = due.id returning c.id, c.household_id",
        {},
    )
    queued: list[str] = []
    for row in due:
        try:
            created = await _execute(
                "insert into bank_fetch_runs (household_id, connection_id, kind, trigger, "
                "requested_by, status_message) select :household_id, :connection_id, 'fetch', "
                "'schedule', null, 'Geplanter Abruf wartet auf den Verarbeitungsdienst …' "
                "where not exists (select 1 from bank_fetch_runs where connection_id = "
                ":connection_id and status in ('queued', 'running', 'awaiting_tan')) "
                "returning id",
                {"household_id": str(row.household_id), "connection_id": str(row.id)},
            )
        except IntegrityError:
            continue  # parallel angelegt - einer reicht
        if not created:
            continue
        run_id = str(created[0].id)
        try:
            send(run_id)
            queued.append(run_id)
        except Exception:
            logger.exception("Geplanter Bankabruf liess sich nicht einreihen (run=%s)", run_id)
            await _execute(
                "update bank_fetch_runs set status = 'failed', finished_at = now(), "
                "status_message = 'Der Abruf ließ sich nicht einreihen (Verarbeitungsdienst "
                "nicht erreichbar).' where id = :id",
                {"id": run_id},
            )
    return queued


async def fail_stale_bank_runs() -> list[str]:
    rows = await _execute(
        "update bank_fetch_runs set status = 'failed', finished_at = now(), tan_challenge = null, "
        "status_message = 'Der Abruf wurde nicht zu Ende ausgeführt (kein Lebenszeichen des "
        "Verarbeitungsdienstes). Bitte erneut abrufen.' "
        "where status in ('queued', 'running', 'awaiting_tan') "
        f"and coalesce(heartbeat_at, started_at, created_at) < now() - interval "
        f"'{STALE_AFTER_MINUTES} minutes' returning id",
        {},
    )
    return [str(row.id) for row in rows]
