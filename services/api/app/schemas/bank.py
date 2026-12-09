"""Bankverbindungen (finanzblick, FinTS) - was die Oberflaeche sieht und schicken darf.

Nie enthalten: PIN, FinTS-Zustand, vollstaendige IBAN oder Kontonummer. Die
Oberflaeche erfaehrt nur "PIN hinterlegt" und die letzten vier Ziffern."""

import re
from datetime import date, datetime, time
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, field_validator

BankProvider = Literal["fints", "finanzblick"]
BankConnectionStatus = Literal["needs_setup", "active", "pin_invalid", "locked"]
BankRunKind = Literal["setup", "fetch"]
BankRunTrigger = Literal["manual", "schedule"]
BankRunStatus = Literal["queued", "running", "awaiting_tan", "completed", "failed", "tan_timeout"]
# Naechster Schritt der Einrichtung, serverseitig abgeleitet - die Oberflaeche
# muss die Regeln dafuer nicht nachbauen.
BankSetupStep = Literal[
    "discovering", "choose_tan", "choose_medium", "loading_accounts", "map_accounts", "ready",
    "blocked",
]


class BankTanOption(BaseModel):
    code: str
    name: str
    decoupled: bool
    needs_medium: bool


class BankAccountLink(BaseModel):
    id: UUID
    label: str | None
    iban_masked: str | None
    account_id: UUID | None
    fetch_enabled: bool
    fetched_until: date | None
    last_fetch_at: datetime | None
    # Der Abruf-Import dieses Kontos, solange er noch zur Pruefung offen ist.
    open_import_run_id: UUID | None
    # finanzblick: wann finanzblick das Konto zuletzt selbst aktualisiert hat,
    # und ein Hinweis, falls das zuletzt nicht klappte.
    source_updated_at: datetime | None = None
    source_warning: str | None = None
    # Gespeichertes Spaltenprofil (nur CSV-Quellen wie finanzblick); None =
    # automatische Erkennung.
    mapping_profile_id: UUID | None = None


class BankFetchRunAccountResult(BaseModel):
    bank_account_id: UUID | None = None
    label: str | None = None
    import_run_id: UUID | None = None
    rows: int = 0
    new: int = 0
    transfers: int = 0
    possible_duplicates: int = 0
    error: str | None = None
    warning: str | None = None


class BankFetchRun(BaseModel):
    id: UUID
    connection_id: UUID
    kind: BankRunKind
    trigger: BankRunTrigger
    status: BankRunStatus
    status_message: str | None
    tan_challenge: str | None
    to_review: int = 0
    accounts: list[BankFetchRunAccountResult] = Field(default_factory=list)
    # Beim Anstossen gewaehlte Bankkonten; None = alle, die zum Abruf
    # eingerichtet sind.
    account_link_ids: list[UUID] | None = None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None
    is_active: bool


class BankConnection(BaseModel):
    id: UUID
    provider: BankProvider
    label: str
    bank_code: str | None
    server_url: str | None
    login_name: str
    customer_id: str | None
    pin_stored: bool
    status: BankConnectionStatus
    status_message: str | None
    setup_step: BankSetupStep
    tan_mechanism: str | None
    tan_mechanism_name: str | None
    tan_medium: str | None
    tan_options: list[BankTanOption]
    tan_media: list[str]
    schedule_enabled: bool
    schedule_time: str = Field(description="Uhrzeit HH:MM in der Zeitzone des Haushalts")
    last_success_at: datetime | None
    created_at: datetime
    accounts: list[BankAccountLink]
    latest_run: BankFetchRun | None


class BankOverview(BaseModel):
    # Ob ueberhaupt eine Abrufart geht. finanzblick braucht nichts auf dem
    # Server, deshalb heute immer True; das Feld bleibt fuer den Fall, dass
    # ein Server den Bankabruf ganz abschaltet.
    available: bool
    unavailable_reason: str | None
    # FinTS braucht eine Produkt-ID der Deutschen Kreditwirtschaft.
    fints_available: bool
    fints_unavailable_reason: str | None
    connections: list[BankConnection]


_SCHEDULE_TIME = re.compile(r"^(\d{1,2}):(\d{2})(?::\d{2})?$")


def _clean_schedule_time(value: str | None) -> str | None:
    """'7:30', '07:30' und '07:30:00' sind dieselbe Uhrzeit - Eingabefelder
    und Browser liefern alle drei."""
    if value is None:
        return None
    match = _SCHEDULE_TIME.match(value.strip())
    if match is None:
        raise ValueError("Uhrzeit bitte als HH:MM angeben.")
    try:
        parsed = time(int(match.group(1)), int(match.group(2)))
    except ValueError as exc:
        raise ValueError("Uhrzeit bitte als HH:MM angeben.") from exc
    return f"{parsed.hour:02d}:{parsed.minute:02d}"


class BankConnectionCreate(BaseModel):
    """finanzblick: E-Mail des buhl:Kontos als login_name, Passwort als pin.
    FinTS: Bankleitzahl, FinTS-Adresse, Anmeldename und PIN."""

    provider: BankProvider = "finanzblick"
    label: str = Field(min_length=1, max_length=80)
    bank_code: str | None = Field(
        default=None, pattern=r"^\s*[0-9]{8}\s*$", description="Bankleitzahl (8 Ziffern)"
    )
    server_url: str | None = Field(default=None, min_length=9, max_length=300)
    login_name: str = Field(min_length=1, max_length=254)
    customer_id: str | None = Field(default=None, max_length=64)
    pin: str = Field(min_length=1, max_length=128)
    schedule_enabled: bool = True
    schedule_time: str = "06:00"

    @field_validator("schedule_time")
    @classmethod
    def _schedule(cls, value: str) -> str:
        cleaned = _clean_schedule_time(value)
        assert cleaned is not None
        return cleaned


class BankConnectionUpdate(BaseModel):
    """Nur gesetzte Felder werden geaendert. Eine neue PIN hebt eine
    Sperre wegen abgelehnter PIN auf; geaenderte Zugangsdaten (Bank, Adresse,
    Anmeldename) setzen die Einrichtung zurueck."""

    label: str | None = Field(default=None, min_length=1, max_length=80)
    bank_code: str | None = Field(default=None, pattern=r"^\s*[0-9]{8}\s*$")
    server_url: str | None = Field(default=None, min_length=9, max_length=300)
    login_name: str | None = Field(default=None, min_length=1, max_length=254)
    customer_id: str | None = Field(default=None, max_length=64)
    pin: str | None = Field(default=None, min_length=1, max_length=128)
    tan_mechanism: str | None = Field(default=None, pattern=r"^[0-9]{1,3}$")
    tan_medium: str | None = Field(default=None, max_length=64)
    schedule_enabled: bool | None = None
    schedule_time: str | None = None

    @field_validator("schedule_time")
    @classmethod
    def _schedule(cls, value: str | None) -> str | None:
        return _clean_schedule_time(value)


class BankAccountLinkUpdate(BaseModel):
    """account_id null = dieses Bankkonto nicht abrufen. mapping_profile_id
    null = Spalten automatisch erkennen."""

    account_id: UUID | None = None
    fetch_enabled: bool | None = None
    mapping_profile_id: UUID | None = None


class BankRunCreate(BaseModel):
    """account_link_ids (nur bei 'fetch'): nur diese Bankkonten abrufen. Fehlt
    die Angabe, sind es alle zugeordneten Konten mit Haken."""

    kind: BankRunKind = "fetch"
    account_link_ids: list[UUID] | None = Field(default=None, min_length=1, max_length=200)
