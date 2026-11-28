"""Wirksame KI-Einstellungen eines Haushalts - Sicht und Aenderung fuer die API.

Die Aufloesung selbst steht im KI-Kern (app/llm/settings.py) und wird von API
und Worker gleich benutzt. Dieses Modul ergaenzt, was nur die API braucht:
die Sicht fuer die Oberflaeche (Wert, Herkunft, Spaltenvorgabe) und die
Teilaenderung samt Zuruecksetzen.

Vorgaben stehen ausschliesslich im Datenbankschema. Jeder Haushalt hat genau
eine Einstellungszeile (Trigger beim Anlegen des Haushalts); "Zuruecksetzen"
heisst deshalb: die Spalte auf ihre Schemavorgabe (SQL DEFAULT) setzen -
NULL, wo die Spalte keine hat (z. B. Modell = automatisch).

Datenschutz (docs/KI-BETRIEB.md): Verlassen Haushalts- und Gesundheitsdaten
mit einer Aenderung das Heimnetz zu einem NEUEN Ziel (Anthropic oder eine
Adresse ausserhalb von Loopback/privatem Netz), verlangt die API die
ausdrueckliche Bestaetigung des Owners (pending_remote_target, routes/ai.py).
Gespeichert wird das bestaetigte Ziel (remote_confirmed_target, Abschnitt
"Bestaetigung: Daten verlassen das Heimnetz" in 0001_schema.sql). Ein schon
wirksames Ziel bleibt ohne neue Bestaetigung wirksam - bestehende
Installationen laufen unveraendert weiter, die Einstellungsseite zeigt dann
einen Hinweis. Fehlen die Spalten (Datenbank noch nicht mit
scripts/schema_sync.py nachgezogen), gilt die Pflicht je Anfrage weiter, nur
gespeichert wird nichts.
"""

from datetime import datetime
from typing import Any, Final
from urllib.parse import urlsplit
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.llm import keys, providers
from app.llm import settings as llm_settings
from app.llm.settings import (
    DEFAULT_MIN_P,
    DEFAULT_PRESENCE_PENALTY,
    DEFAULT_REPEAT_PENALTY,
    DEFAULT_TEMPERATURE,
    DEFAULT_TOP_K,
    DEFAULT_TOP_P,
    LLMSettings,
    SettingsRowMissingError,
)
from app.schemas.ai import (
    AIKeyStatus,
    AIPrivacyInfo,
    AIProviderInfo,
    AISettings,
    AISettingsUpdate,
    ProviderId,
    SamplingMode,
    SettingSource,
)

__all__ = [
    "DEFAULT_MIN_P",
    "DEFAULT_PRESENCE_PENALTY",
    "DEFAULT_REPEAT_PENALTY",
    "DEFAULT_TEMPERATURE",
    "DEFAULT_TOP_K",
    "DEFAULT_TOP_P",
    "ResolvedAISettings",
    "SettingsRowMissingError",
    "get_settings_view",
    "key_status",
    "pending_remote_target",
    "privacy_info",
    "provider_catalog",
    "remove_key",
    "resolve",
    "store_key",
    "update",
]

# Die wirksamen Einstellungen SIND die des Kerns. Der Name bleibt fuer die
# Aufrufer der API; ein eigenes Feld (frueher das Uebergangsbudget
# max_output_tokens) gibt es nicht mehr.
ResolvedAISettings = LLMSettings


# Feste Spaltenliste statt der Payload-Schluessel, damit kein Feldname
# ungeprueft in ein SET-Fragment wandert (gleiches Muster wie routes/rules.py).
_UPDATABLE: Final[tuple[str, ...]] = (
    "is_enabled",
    "provider",
    "auto_categorize_min_confidence",
    "custom_base_url",
    "model_name",
    "temperature",
    "sampling_mode",
    "top_p",
    "top_k",
    "repeat_penalty",
    "min_p",
    "presence_penalty",
    "request_timeout_seconds",
    "context_length",
    "reasoning",
    "searxng_base_url",
    "context_cap_tokens",
    "answer_reserve_share",
    "result_page_share",
    "run_time_limit_minutes",
    "start_chars_per_token",
    "start_estimate_error",
    "context_line_enabled",
    "assistant_retention_days",
    "legacy_max_output_tokens",
)

# Payload-Feld -> Spalte, wo die Namen abweichen.
_PAYLOAD_COLUMN: Final[dict[str, str]] = {"base_url": "custom_base_url"}


def _source(value: Any) -> SettingSource:
    return "household" if value is not None else "environment"


def _sampling_mode(value: Any) -> SamplingMode:
    return "manual" if value == "manual" else "model"


def _default_source(value: Any, default: Any) -> SettingSource:
    """"default", solange der Wert der Spaltenvorgabe entspricht."""
    if value is None or default is None:
        return "household" if value is not None else "default"
    try:
        return "default" if float(value) == float(default) else "household"
    except (TypeError, ValueError):
        return "default" if value == default else "household"


async def resolve(session: AsyncSession, household_id: UUID) -> ResolvedAISettings:
    """Einstellungen, wie jeder Modellaufruf sie braucht (siehe app/llm)."""
    return await llm_settings.load_settings(session, household_id)


def provider_catalog() -> list[AIProviderInfo]:
    """Die waehlbaren Anbieter - genau die Liste aus app/llm/providers.py."""
    return [
        AIProviderInfo(
            id=_provider_id(entry.id),
            name=entry.name,
            url=entry.url,
            key_required=entry.key == "required",
            leaves_house=entry.leaves_house,
            model_required=entry.model_required,
            hint=entry.hint,
        )
        for entry in providers.PROVIDERS
    ]


def _provider_id(value: str) -> ProviderId:
    return "anthropic" if value == providers.ANTHROPIC else "local"


def _check_url(url: str) -> str:
    """Eine Adresse, an deren Ziel ein Schluessel gebunden werden kann."""
    value = url.strip()
    try:
        host = urlsplit(value).hostname
    except ValueError:
        host = None
    if not value.lower().startswith(("http://", "https://")) or not host:
        raise providers.ProviderError(
            f"„{value}“ ist keine gültige Server-Adresse – erwartet wird z. B. "
            "https://api.openai.com/v1."
        )
    return value


async def _saved_base_url(session: AsyncSession, household_id: UUID) -> str | None:
    row = await llm_settings.load_settings_row(session, household_id)
    value = row.get("custom_base_url")
    return str(value) if value else None


async def _key_target(
    session: AsyncSession, household_id: UUID, provider_id: str, base_url: str | None = None
) -> str:
    """Ziel, an das der Schluessel des Anbieters gebunden ist.

    Anthropic: die feste Adresse. Lokal/OpenAI-kompatibel: `base_url` oder
    die gespeicherte eigene Adresse des Haushalts - ohne beides gibt es kein
    Ziel (ein Schluessel fuer "irgendeinen lokalen Server" waere eine
    Einladung, ihn an die falsche Stelle zu schicken). Wirft ProviderError."""
    entry = providers.provider(provider_id)
    if entry.key == "none":
        raise providers.ProviderError(f"{entry.name} braucht keinen API-Schlüssel.")
    if entry.url is not None:
        return providers.target_of(entry.url)
    url = base_url or await _saved_base_url(session, household_id)
    if not url:
        raise providers.ProviderError(
            "Für einen eigenen Server oder Cloud-Dienst zuerst die Server-Adresse eintragen – "
            "der API-Schlüssel wird an genau diese Adresse gebunden."
        )
    return providers.target_of(_check_url(url))


async def key_status(
    session: AsyncSession, household_id: UUID, provider_id: str, base_url: str | None = None
) -> AIKeyStatus:
    """Stand des Schluessels - nie der Wert. Ein hinterlegter, aber nicht
    lesbarer Schluessel traegt den Grund in `problem`."""
    target = await _key_target(session, household_id, provider_id, base_url)
    status = await keys.key_status(session, household_id, target)
    problem: str | None = None
    if status.stored:
        try:
            await keys.load_key(session, household_id, target)
        except keys.ProviderKeyError as exc:
            problem = str(exc)
    return AIKeyStatus(
        provider=_provider_id(provider_id),
        target=providers.readable_target(target),
        stored=status.stored,
        ending=status.ending,
        since=status.since,
        problem=problem,
    )


async def store_key(
    session: AsyncSession,
    household_id: UUID,
    provider_id: str,
    raw: str,
    base_url: str | None = None,
) -> AIKeyStatus:
    target = await _key_target(session, household_id, provider_id, base_url)
    await keys.store_key(session, household_id, target, raw)
    return await key_status(session, household_id, provider_id, base_url)


async def remove_key(
    session: AsyncSession, household_id: UUID, provider_id: str, base_url: str | None = None
) -> AIKeyStatus:
    target = await _key_target(session, household_id, provider_id, base_url)
    await keys.remove_key(session, household_id, target)
    return await key_status(session, household_id, provider_id, base_url)


# ---------------------------------------------------------------------------
# Datenschutz: Daten verlassen das Heimnetz
# ---------------------------------------------------------------------------

_PRIVACY_COLUMNS: Final = ("remote_confirmed_target", "remote_confirmed_at", "remote_confirmed_by")
_privacy_columns_seen = False


async def _privacy_columns(session: AsyncSession) -> bool:
    """Gibt es die Spalten der Bestaetigung (0001_schema.sql, remote_confirmed_*)?
    Einmal gefunden, wird nicht mehr nachgesehen - Spalten verschwinden nicht."""
    global _privacy_columns_seen
    if _privacy_columns_seen:
        return True
    found = (
        await session.execute(
            text(
                "select count(*) from information_schema.columns where table_schema = 'public' "
                "and table_name = 'ai_household_settings' and column_name = any(:names)"
            ),
            {"names": list(_PRIVACY_COLUMNS)},
        )
    ).scalar_one()
    _privacy_columns_seen = int(found) == len(_PRIVACY_COLUMNS)
    return _privacy_columns_seen


async def _confirmation(
    session: AsyncSession, household_id: UUID
) -> tuple[str | None, datetime | None]:
    """Bestaetigtes Ziel samt Zeitpunkt - (None, None) ohne Bestaetigung oder
    ohne die Spalten."""
    if not await _privacy_columns(session):
        return None, None
    row = (
        await session.execute(
            text(
                "select remote_confirmed_target, remote_confirmed_at from ai_household_settings "
                "where household_id = :household_id"
            ),
            {"household_id": str(household_id)},
        )
    ).first()
    if row is None:
        return None, None
    return row.remote_confirmed_target, row.remote_confirmed_at


def _remote_of(provider_id: str | None, custom_base_url: str | None) -> str | None:
    return providers.remote_target(
        provider_id, custom_base_url, get_settings().lm_studio_base_url
    )


def privacy_info(
    provider_id: str | None,
    custom_base_url: str | None,
    confirmed_target: str | None,
    confirmed_at: datetime | None,
) -> AIPrivacyInfo:
    """Sicht der Einstellungsseite: verlassen die Daten das Heimnetz, wohin,
    und ist das bestaetigt?"""
    target = _remote_of(provider_id, custom_base_url)
    if target is None:
        return AIPrivacyInfo(leaves_home=False)
    shown = providers.readable_target(target)
    confirmed = confirmed_target == target
    where = "an Anthropic" if provider_id == providers.ANTHROPIC else f"an {shown}"
    message = (
        "Mit dieser Einstellung verlassen Haushalts- und Gesundheitsdaten das Heimnetz: "
        "Buchungen, Verträge, Dokumenttexte – auch Gesundheitsdokumente – und Fragen an "
        f"Thea gehen {where}."
    )
    if not confirmed:
        message += (
            " Für dieses Ziel ist noch keine Bestätigung gespeichert (Einstellung von vor der "
            "Bestätigungspflicht oder Vorgabe des Servers) – der Owner kann sie hier "
            "nachholen."
        )
    return AIPrivacyInfo(
        leaves_home=True,
        target=shown,
        confirmed=confirmed,
        confirmed_at=confirmed_at if confirmed else None,
        message=message,
    )


def _requested_state(row: dict[str, Any], payload: AISettingsUpdate) -> tuple[str, str | None]:
    """Anbieter und eigene Adresse NACH der Teilaenderung."""
    provider_id = payload.provider or str(row.get("provider") or providers.LOCAL)
    if "custom_base_url" in payload.clear_fields:
        base_url: str | None = None
    elif payload.base_url is not None:
        base_url = payload.base_url
    else:
        base_url = row.get("custom_base_url")
    return provider_id, base_url


async def pending_remote_target(
    session: AsyncSession, household_id: UUID, payload: AISettingsUpdate
) -> str | None:
    """Ziel ausserhalb des Heimnetzes, das diese Aenderung NEU wirksam macht
    und das noch nicht bestaetigt ist - None, wenn keine Bestaetigung noetig
    ist (Ziel im Heimnetz, unveraendert oder schon bestaetigt).

    Unveraendert heisst: dasselbe Ziel war schon vor der Aenderung wirksam.
    So bricht keine bestehende Einstellung (auch keine von vor dieser Pflicht);
    erst ein Wechsel des Ziels verlangt die Bestaetigung."""
    row = await llm_settings.load_settings_row(session, household_id)
    wanted = _remote_of(*_requested_state(row, payload))
    if wanted is None:
        return None
    if wanted == _remote_of(row.get("provider"), row.get("custom_base_url")):
        return None
    confirmed, _at = await _confirmation(session, household_id)
    if wanted == confirmed:
        return None
    return wanted


def remote_confirmation_message(target: str, provider_id: str | None) -> str:
    """Text der 409-Antwort, wenn die Bestaetigung fehlt."""
    where = (
        "an Anthropic"
        if provider_id == providers.ANTHROPIC
        else f"an {providers.readable_target(target)}"
    )
    return (
        "Mit dieser Einstellung verlassen Haushalts- und Gesundheitsdaten das Heimnetz und "
        f"gehen {where}. Bitte das ausdrücklich bestätigen und erneut speichern."
    )


async def get_settings_view(session: AsyncSession, household_id: UUID) -> AISettings:
    """Dieselben Werte fuer die Oberflaeche - zusaetzlich mit Herkunft und
    Spaltenvorgabe je Feld."""
    row = await llm_settings.load_settings_row(session, household_id)
    core = llm_settings.settings_from_row(row)
    defaults = await llm_settings.schema_defaults(session)
    provider_keys = [
        await key_status(session, household_id, entry.id)
        for entry in providers.PROVIDERS
        if entry.key == "required" and entry.url is not None
    ]
    # Freiwilliger Schluessel des lokalen/OpenAI-kompatiblen Anbieters: nur
    # fuer eine eingetragene Adresse (ohne sie gibt es kein Ziel).
    if row.get("custom_base_url"):
        try:
            provider_keys.append(await key_status(session, household_id, providers.LOCAL))
        except providers.ProviderError:
            pass  # unbrauchbare Adresse: kein Ziel, also auch kein Schluesselstand
    confirmed_target, confirmed_at = await _confirmation(session, household_id)
    return AISettings(
        is_enabled=core.is_enabled,
        auto_categorize_min_confidence=core.min_confidence,
        provider=_provider_id(core.provider),
        providers=provider_catalog(),
        provider_keys=provider_keys,
        privacy=privacy_info(
            core.provider, row.get("custom_base_url"), confirmed_target, confirmed_at
        ),
        base_url=row["custom_base_url"] or get_settings().lm_studio_base_url,
        base_url_source=_source(row["custom_base_url"]),
        model_name=row["model_name"],
        # Ohne ausdrueckliche Wahl bestimmt die Discovery das Modell.
        model_source="household" if row["model_name"] else "automatic",
        temperature=core.temperature,
        temperature_source=("household" if row["temperature"] is not None else "automatic"),
        sampling_mode=_sampling_mode(row["sampling_mode"]),
        sampling_mode_source=("household" if row["sampling_mode"] is not None else "automatic"),
        top_p=core.top_p,
        top_p_source=("household" if row["top_p"] is not None else "automatic"),
        top_k=core.top_k,
        top_k_source=("household" if row["top_k"] is not None else "automatic"),
        repeat_penalty=core.repeat_penalty,
        repeat_penalty_source=("household" if row["repeat_penalty"] is not None else "automatic"),
        min_p=core.min_p,
        min_p_source=("household" if row["min_p"] is not None else "automatic"),
        presence_penalty=core.presence_penalty,
        presence_penalty_source=(
            "household" if row["presence_penalty"] is not None else "automatic"
        ),
        request_timeout_seconds=int(core.request_timeout_seconds),
        request_timeout_seconds_source=_default_source(
            row["request_timeout_seconds"], defaults.get("request_timeout_seconds")
        ),
        context_length=core.context_length,
        context_length_source=_source(row["context_length"]),
        reasoning=row["reasoning"],
        reasoning_source=_source(row["reasoning"]),
        searxng_base_url=row["searxng_base_url"],
        searxng_base_url_source=_source(row["searxng_base_url"]),
        context_cap_tokens=core.context_cap_tokens,
        answer_reserve_share=_required(core.answer_reserve_share, "answer_reserve_share"),
        result_page_share=_required(core.result_page_share, "result_page_share"),
        run_time_limit_minutes=int(
            _required(core.run_time_limit_minutes, "run_time_limit_minutes")
        ),
        start_chars_per_token=_required(core.start_chars_per_token, "start_chars_per_token"),
        start_estimate_error=_required(core.start_estimate_error, "start_estimate_error"),
        context_line_enabled=bool(core.context_line_enabled),
        assistant_retention_days=int(
            _required(row.get("assistant_retention_days"), "assistant_retention_days")
        ),
        legacy_max_output_tokens=row.get("legacy_max_output_tokens"),
        schema_defaults=defaults,
    )


def _required(value: float | int | None, column: str) -> float:
    """NOT-NULL-Spalten mit Schemavorgabe - leer heisst: Schema nicht angewendet."""
    if value is None:
        raise SettingsRowMissingError(
            f"ai_household_settings.{column} ist leer - das Schema ist nicht angewendet."
        )
    return float(value)


async def update(
    session: AsyncSession,
    household_id: UUID,
    payload: AISettingsUpdate,
    *,
    record_confirmation: bool = False,
) -> AISettings:
    """Teilaenderung mit ausdruecklichem Zuruecksetzen auf die Schemavorgabe.

    record_confirmation: der Owner hat bestaetigt (confirm_remote), dass die
    Daten an das Ziel des neuen Stands gehen duerfen - es wird mit Zeitpunkt
    gespeichert (nur, wenn das Ziel ausserhalb des Heimnetzes liegt)."""
    changes: dict[str, Any] = {}
    data = payload.model_dump(exclude_unset=True, exclude={"clear_fields", "confirm_remote"})
    for key, value in data.items():
        if value is None:
            continue
        changes[_PAYLOAD_COLUMN.get(key, key)] = value

    # Zuruecksetzen zuletzt: so gewinnt ein ausdrueckliches clear_fields gegen
    # einen im selben Request mitgesendeten Wert, statt von der Reihenfolge im
    # JSON abzuhaengen.
    reset = {field for field in payload.clear_fields}
    for field in reset:
        changes.pop(field, None)

    columns = [column for column in _UPDATABLE if column in changes]
    reset_columns = [column for column in _UPDATABLE if column in reset]
    if record_confirmation:
        await _record_confirmation(session, household_id, payload)
    if not columns and not reset_columns:
        return await get_settings_view(session, household_id)

    # SQL DEFAULT setzt die Spaltenvorgabe des Schemas bzw. NULL, wo es
    # keine gibt - die Vorgabe steht damit nur an einer Stelle.
    assignments = [f"{column} = :{column}" for column in columns]
    assignments += [f"{column} = default" for column in reset_columns]
    params: dict[str, Any] = {"household_id": str(household_id)}
    params.update({column: changes[column] for column in columns})

    # Die Zeile existiert immer (Trigger); das insert ... do nothing faengt
    # nur einen Haushalt ab, der vor dem Trigger ohne Zeile entstanden ist
    # und vom Backfill nicht erreicht wurde.
    await session.execute(
        text(
            "insert into ai_household_settings (household_id) values (:household_id) "
            "on conflict (household_id) do nothing"
        ),
        {"household_id": str(household_id)},
    )
    await session.execute(
        text(
            "update ai_household_settings set "
            + ", ".join(assignments)
            + ", updated_at = now() where household_id = :household_id"
        ),
        params,
    )
    return await get_settings_view(session, household_id)


async def _record_confirmation(
    session: AsyncSession, household_id: UUID, payload: AISettingsUpdate
) -> None:
    """Speichert das Ziel des neuen Stands als bestaetigt - nur ausserhalb des
    Heimnetzes und nur, wenn die Spalten da sind."""
    if not await _privacy_columns(session):
        return
    row = await llm_settings.load_settings_row(session, household_id)
    target = _remote_of(*_requested_state(row, payload))
    if target is None:
        return
    await session.execute(
        text(
            "update ai_household_settings set remote_confirmed_target = :target, "
            "remote_confirmed_at = now(), remote_confirmed_by = auth.uid() "
            "where household_id = :household_id"
        ),
        {"household_id": str(household_id), "target": target},
    )
