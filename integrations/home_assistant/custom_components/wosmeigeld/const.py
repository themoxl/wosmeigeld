"""Constants of the native wosmeigeld integration."""

from __future__ import annotations

from typing import Final

DOMAIN: Final = "wosmeigeld"
INTEGRATION_VERSION: Final = "1.1.0"

CONF_BASE_URL: Final = "base_url"
CONF_TOKEN: Final = "token"
CONF_ALLOW_HTTP: Final = "allow_http"
CONF_HOUSEHOLD_ID: Final = "household_id"
CONF_HOUSEHOLD_LABEL: Final = "household_label"
CONF_USER_ID: Final = "user_id"
CONF_USER_LABEL: Final = "user_label"
CONF_PREFIX: Final = "prefix"
CONF_CATEGORIES: Final = "categories"
CONF_SYNC_INTERVAL: Final = "sync_interval"
CONF_SCAN_INTERVAL: Final = "scan_interval"
CONF_ALLOW_WRITE: Final = "allow_write_actions"
CONF_PANEL: Final = "panel"
CONF_PANEL_URL: Final = "panel_url"

DEFAULT_PREFIX: Final = "wosmeigeld"
DEFAULT_SYNC_INTERVAL: Final = 30
MIN_SYNC_INTERVAL: Final = 10
MAX_SYNC_INTERVAL: Final = 3600
DEFAULT_SCAN_INTERVAL: Final = 900
MIN_SCAN_INTERVAL: Final = 60
MAX_SCAN_INTERVAL: Final = 86400

# Read categories; the scope of a category is "ha.<category>".
CATEGORIES: Final = (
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
)
SCOPE_READ: Final = "ha.read"
SCOPE_THEA: Final = "ha.thea"
SCOPE_THEA_CLOUD: Final = "ha.thea.cloud"
SCOPE_WRITE_EXPENSE: Final = "ha.write.expense"
SCOPE_WRITE_NOTE: Final = "ha.write.note"
WRITE_SCOPES: Final = (SCOPE_WRITE_EXPENSE, SCOPE_WRITE_NOTE)
# Sidebar panel: the whole web app in a frame, logged in through one-time links.
SCOPE_LOGIN: Final = "ha.login"
PANEL_PATH: Final = "finanzplaner"
PANEL_ELEMENT: Final = "wosmeigeld-panel"
PANEL_STATIC: Final = "/wosmeigeld_static"
PANEL_TITLE: Final = "Finanzplaner"
PANEL_ICON: Final = "mdi:wallet-outline"
# Verification types of a GoTrue one-time link (generate_link -> verification_type).
LOGIN_LINK_TYPES: Final = frozenset({"magiclink", "signup", "email"})

SENSOR_KINDS: Final = (
    "money",
    "count",
    "percent",
    "number",
    "date",
    "timestamp",
    "text",
    "flag",
)
NOTIFICATION_KINDS: Final = (
    "budget_exceeded",
    "budget_warning",
    "payment_due",
    "forecast_warning",
    "review_pending",
    "contract_notice",
    "document_reminder",
)
SEVERITIES: Final = ("info", "warning", "critical")
AI_MODES: Final = (
    "ready",
    "no_scope",
    "disabled",
    "not_configured",
    "unreachable",
    "cloud_consent_required",
)
THEA_STATUSES: Final = ("queued", "running", "done", "failed", "cancelled")
THEA_FINAL_STATUSES: Final = frozenset({"done", "failed", "cancelled"})
REPORT_PERIODS: Final = ("month", "previous_month", "quarter", "year")
FORECAST_STATES: Final = ("ok", "watch", "critical")

# Sensors with a {name} placeholder in their translation.
DYNAMIC_TRANSLATION_KEYS: Final = frozenset(
    {"account_balance", "budget_category", "goal_progress", "debt"}
)
# Every server translation key that the bundled translations know about.
SENSOR_TRANSLATION_KEYS: Final = frozenset(
    {
        "liquidity",
        "balance_total",
        "account_balance",
        "income_month",
        "expenses_month",
        "net_month",
        "savings_rate_month",
        "income_last_month",
        "expenses_last_month",
        "budget_planned",
        "budget_spent",
        "budget_remaining",
        "budgets_exceeded",
        "budget_category",
        "fixed_costs_monthly",
        "fixed_income_monthly",
        "fixed_costs_ratio",
        "subscriptions_monthly",
        "subscriptions_count",
        "contracts_active",
        "contracts_ending_soon",
        "payment_next",
        "payments_7d",
        "payments_30d",
        "payments_count_7d",
        "incoming_30d",
        "open_bills",
        "open_bills_total",
        "open_bills_overdue",
        "goals_saved",
        "goals_target",
        "goals_progress",
        "goal_progress",
        "reserves_total",
        "reserves_open",
        "reserves_recommended",
        "net_worth",
        "assets_total",
        "debts_total",
        "debt",
        "forecast_month_end",
        "forecast_3m",
        "forecast_6m",
        "forecast_12m",
        "forecast_lowest",
        "forecast_first_negative",
        "forecast_status",
        "forecast_reserve_months",
        "review_open",
        "notifications_open",
        "document_reminders_due",
        "notes_open",
    }
)
FLAG_TRANSLATION_KEYS: Final = frozenset(
    {"budget_exceeded_any", "payment_due_soon", "forecast_warning", "review_pending"}
)

EVENT_NOTIFICATION: Final = "wosmeigeld_notification"
EVENT_THEA_ANSWER: Final = "wosmeigeld_thea_answer"

API_ROOT: Final = "/v1/home-assistant"
MAX_RESPONSE_BYTES: Final = 4 * 1024 * 1024
API_TIMEOUT: Final = 30
THEA_TIMEOUT: Final = 280
THEA_POLL_INTERVAL: Final = 2.0
MAX_ATTRIBUTE_BYTES: Final = 12_000
MAX_LIST_ITEMS: Final = 15
MAX_SEEN_NOTIFICATIONS: Final = 500
