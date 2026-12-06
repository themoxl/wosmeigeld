"""Vertrag der Home-Assistant-Anbindung (docs/HOME-ASSISTANT.md).

Zwei Seiten: die Verwaltung der Zugangsschluessel in der Web-App (Supabase-
JWT + X-Household-Id) und die Bruecke, die Home Assistant mit einem eigenen
Schluessel aufruft. Die Bruecke liefert bewusst nur zusammengefasste Zahlen
und kurze Listen, nie Buchungslisten oder Dokumente.
"""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

HaCategory = Literal[
    "accounts",
    "cashflow",
    "budgets",
    "contracts",
    "payments",
    "savings",
    "wealth",
    "forecast",
    "notifications",
    "notes",
]
HaScopeGroup = Literal["base", "read", "ai", "write", "login"]
HaTokenStatus = Literal["active", "revoked", "expired", "inactive"]
HaAiMode = Literal[
    "ready", "no_scope", "disabled", "not_configured", "unreachable", "cloud_consent_required"
]
HaSensorKind = Literal["money", "count", "percent", "number", "date", "timestamp", "text", "flag"]
HaNotificationKind = Literal[
    "budget_exceeded",
    "budget_warning",
    "payment_due",
    "forecast_warning",
    "review_pending",
    "contract_notice",
    "document_reminder",
]
HaSeverity = Literal["info", "warning", "critical"]
HaRunStatus = Literal["queued", "running", "done", "failed", "cancelled"]
HaReportPeriod = Literal["month", "previous_month", "quarter", "year"]
# Art des Einmal-Links aus GoTrue (generate_link -> verification_type).
HaLoginLinkType = Literal["magiclink", "signup", "email"]


# ---------------------------------------------------------------- Verwaltung


class HaScopeInfo(BaseModel):
    scope: str
    group: HaScopeGroup
    requires_editor: bool
    requires: list[str] = Field(default_factory=list)


class HaSetupInfo(BaseModel):
    role: str
    can_write: bool
    is_owner: bool
    integration_version: str
    server_version: str
    scopes: list[HaScopeInfo]


class HaTokenRead(BaseModel):
    id: UUID
    name: str
    token_hint: str
    scopes: list[str]
    effective_scopes: list[str]
    user_id: UUID
    user_label: str
    is_own: bool
    status: HaTokenStatus
    created_at: datetime
    updated_at: datetime
    expires_at: datetime | None
    last_used_at: datetime | None
    last_client: str | None
    revoked_at: datetime | None


class HaTokenCreated(HaTokenRead):
    # Einziger Moment, in dem der Klartext existiert - danach nur noch der Hash.
    token: str


class HaTokenList(BaseModel):
    items: list[HaTokenRead]


def _clean_name(value: str) -> str:
    cleaned = " ".join(value.split())
    if not cleaned:
        raise ValueError("Der Name darf nicht leer sein.")
    return cleaned


class HaTokenCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=80)
    scopes: list[str] = Field(min_length=1, max_length=32)
    expires_in_days: int | None = Field(default=None, ge=1, le=3650)

    _name = field_validator("name")(_clean_name)


class HaTokenUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=80)
    scopes: list[str] | None = Field(default=None, min_length=1, max_length=32)

    @field_validator("name")
    @classmethod
    def _name(cls, value: str | None) -> str | None:
        return None if value is None else _clean_name(value)


# ---------------------------------------------------------------- Bruecke


class HaStatus(BaseModel):
    api_version: Literal[1] = 1
    household_id: UUID
    household_label: str
    user_id: UUID
    user_label: str
    role: str
    token_id: UUID
    token_name: str
    currency: str
    capabilities: list[str]
    ai_mode: HaAiMode
    change_cursor: str
    server_version: str
    integration_version: str


class HaChanges(BaseModel):
    change_cursor: str
    changed: bool


class HaSensor(BaseModel):
    key: str = Field(pattern=r"^[a-z0-9_:.-]{1,128}$")
    object_id: str = Field(pattern=r"^[a-z0-9_]{1,64}$")
    translation_key: str = Field(pattern=r"^[a-z0-9_]{1,64}$")
    name: str
    placeholder: str | None = None
    category: HaCategory
    kind: HaSensorKind
    value: float | int | str | bool | None
    unit: str | None = None
    icon: str | None = None
    path: str | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)


class HaNotification(BaseModel):
    id: str = Field(pattern=r"^[A-Za-z0-9_:.-]{1,160}$")
    kind: HaNotificationKind
    severity: HaSeverity
    title: str
    message: str
    at: datetime | None = None
    amount: float | None = None
    path: str | None = None


class HaSnapshot(HaStatus):
    generated_at: datetime
    sensors: list[HaSensor]
    notifications: list[HaNotification]


class HaExpenseCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    amount: Decimal = Field(gt=0, le=Decimal("1000000"), max_digits=9, decimal_places=2)
    kind: Literal["expense", "income"] = "expense"
    description: str = Field(min_length=1, max_length=160)
    account: str | None = Field(default=None, min_length=1, max_length=160)
    category: str | None = Field(default=None, min_length=1, max_length=160)
    booked_date: date | None = None
    note: str | None = Field(default=None, max_length=500)
    request_id: str | None = Field(default=None, min_length=1, max_length=64)

    @field_validator("description")
    @classmethod
    def _description(cls, value: str) -> str:
        return _clean_name(value)


class HaExpenseCreated(BaseModel):
    id: UUID
    created: bool
    amount: float
    kind: Literal["expense", "income"]
    account_name: str
    category_name: str | None
    booked_date: date
    needs_review: bool
    path: str


class HaNoteCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str = Field(min_length=1, max_length=2000)
    request_id: str | None = Field(default=None, min_length=1, max_length=64)

    @field_validator("text")
    @classmethod
    def _text(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Die Notiz darf nicht leer sein.")
        return cleaned


class HaNoteCreated(BaseModel):
    id: UUID
    created: bool
    path: str


class HaOptionAccount(BaseModel):
    id: UUID
    name: str
    account_type: str


class HaOptionCategory(BaseModel):
    id: UUID
    name: str
    group: str | None


class HaOptions(BaseModel):
    accounts: list[HaOptionAccount]
    categories: list[HaOptionCategory]


class HaTheaAsk(BaseModel):
    model_config = ConfigDict(extra="forbid")

    question: str = Field(min_length=1, max_length=2000)
    wait_seconds: int = Field(default=0, ge=0, le=240)
    request_id: str | None = Field(default=None, min_length=1, max_length=64)

    @field_validator("question")
    @classmethod
    def _question(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Die Frage darf nicht leer sein.")
        return cleaned


class HaReportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    period: HaReportPeriod = "month"
    month: str | None = Field(default=None, pattern=r"^(19|20)\d{2}-(0[1-9]|1[0-2])$")
    use_ai: bool = True
    wait_seconds: int = Field(default=0, ge=0, le=240)


class HaTheaRun(BaseModel):
    run_id: UUID | None
    chat_id: UUID | None
    status: HaRunStatus
    text: str | None
    path: str | None
    error: str | None


class HaLoginLink(BaseModel):
    """Einmal-Anmeldung fuer das Seitenleisten-Panel (Freigabe ha.login).

    Nur der gehashte Einmal-Code und seine Art - Home Assistant baut daraus
    selbst die Adresse <Browser-Adresse>/auth/v1/verify. Bewusst weder der
    fertige Link (er enthielte die interne Adresse von Supabase Auth) noch die
    E-Mail-Adresse des Kontos.
    """

    token_hash: str
    type: HaLoginLinkType
