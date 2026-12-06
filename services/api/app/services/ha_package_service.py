"""Installationspaket und Dashboard-Vorlage der Home-Assistant-Integration.

Das Paket enthaelt ausschliesslich den Quelltext der Integration
(integrations/home_assistant/custom_components/wosmeigeld), die Blueprints,
die Dashboard-Vorlage und eine Kurzanleitung - nie Zugangsdaten, nie
Haushaltsdaten. Die Struktur im ZIP entspricht dem Konfigurationsverzeichnis
von Home Assistant: einfach dort entpacken.

Die Dashboard-Vorlage entsteht pro Haushalt: Die Entitaets-IDs der
Integration sind deterministisch ("sensor.<praefix>_<object_id>", object_id
aus app/services/ha_snapshot_service.py), deshalb kann der Server die
Vorlage samt Konten, Budgets, Sparzielen und Schulden passend erzeugen.
"""

from __future__ import annotations

import json
import re
import unicodedata
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from typing import Any, Final
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from fastapi import HTTPException, status

DOMAIN: Final = "wosmeigeld"
_RELATIVE_ROOT: Final = Path("integrations") / "home_assistant"
_COMPONENT: Final = Path("custom_components") / DOMAIN
# .js: das Seitenleisten-Panel (frontend/wosmeigeld-panel.js, ohne Build).
_ALLOWED_SUFFIXES: Final = frozenset({".py", ".json", ".yaml", ".md", ".js"})
_PREFIX_RE: Final = re.compile(r"^[a-z][a-z0-9_]{0,30}$")
# Feste Zeit fuer alle ZIP-Eintraege: gleiches Paket = gleiche Bytes.
_ZIP_TIME: Final = (2026, 1, 1, 0, 0, 0)


def integration_root() -> Path | None:
    """Sucht integrations/home_assistant aufwaerts vom Modul - im Repo und
    im Image (/app/integrations/home_assistant, siehe services/api/Dockerfile)."""
    for directory in Path(__file__).resolve().parents:
        candidate = directory / _RELATIVE_ROOT
        if (candidate / _COMPONENT / "manifest.json").is_file():
            return candidate
    return None


@lru_cache(maxsize=1)
def integration_version() -> str:
    root = integration_root()
    if root is None:
        return "0.0.0"
    try:
        manifest = json.loads((root / _COMPONENT / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "0.0.0"
    version = manifest.get("version")
    return str(version) if isinstance(version, str) and version else "0.0.0"


def _package_files(root: Path) -> list[tuple[Path, str]]:
    """(Quelle, Pfad im ZIP) - nur erlaubte Dateien, keine Symlinks, nichts
    ausserhalb des Integrationsordners, kein Bytecode."""
    files: list[tuple[Path, str]] = []
    resolved_root = root.resolve()
    targets = (
        (root / _COMPONENT, _COMPONENT.as_posix()),
        (root / "blueprints", "blueprints"),
        (root / "dashboards", "dashboards"),
    )
    for base, archive_base in targets:
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            relative = path.relative_to(base)
            if (
                not path.is_file()
                or path.is_symlink()
                or "__pycache__" in relative.parts
                or any(part.startswith(".") for part in relative.parts)
                or path.suffix not in _ALLOWED_SUFFIXES
                or not path.resolve().is_relative_to(resolved_root)
            ):
                continue
            files.append((path, f"{archive_base}/{relative.as_posix()}"))
    return files


def _install_text(version: str) -> str:
    return (
        f"wosmeigeld für Home Assistant – Version {version}\n"
        "=================================================\n\n"
        "1. Diesen ZIP-Inhalt in das Konfigurationsverzeichnis von Home Assistant\n"
        "   entpacken (dort, wo configuration.yaml liegt). Danach gibt es\n"
        "   custom_components/wosmeigeld und blueprints/automation/wosmeigeld.\n"
        "2. Home Assistant neu starten.\n"
        "3. Einstellungen > Geräte & Dienste > Integration hinzufügen > wosmeigeld.\n"
        "4. Adresse von wosmeigeld (nur Schema, Host und Port, ohne /v1) und den\n"
        "   Zugangsschlüssel aus wosmeigeld > Einstellungen > Home Assistant eingeben.\n"
        "5. Bereiche auswählen. Fertig - Sensoren und Aktionen erscheinen sofort.\n\n"
        "Dashboard: In wosmeigeld unter Einstellungen > Home Assistant die\n"
        "Dashboard-Vorlage für deinen Haushalt herunterladen (passt zu deinen Konten,\n"
        "Budgets und Sparzielen) oder dashboards/wosmeigeld.yaml verwenden.\n\n"
        "Update: neues Paket herunterladen, den Ordner custom_components/wosmeigeld\n"
        "vollständig ersetzen, Home Assistant neu starten. Zugänge bleiben erhalten.\n"
    )


def build_package() -> tuple[bytes, str]:
    root = integration_root()
    if root is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="ha_package_unavailable"
        )
    files = _package_files(root)
    names = {name for _, name in files}
    if f"{_COMPONENT.as_posix()}/manifest.json" not in names or (
        f"{_COMPONENT.as_posix()}/__init__.py" not in names
    ):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="ha_package_unavailable"
        )
    version = integration_version()
    output = BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:

        def add(name: str, data: bytes) -> None:
            info = ZipInfo(name, date_time=_ZIP_TIME)
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, data)

        for path, name in files:
            add(name, path.read_bytes())
        add("WOSMEIGELD-HOME-ASSISTANT.txt", _install_text(version).encode("utf-8"))
        license_file = next(
            (
                directory / "LICENSE"
                for directory in root.resolve().parents
                if (directory / "LICENSE").is_file()
            ),
            None,
        )
        if license_file is not None:
            add(f"{_COMPONENT.as_posix()}/LICENSE", license_file.read_bytes())
    return output.getvalue(), f"wosmeigeld-home-assistant-{version}.zip"


# ---------------------------------------------------------------- YAML


_PLAIN = re.compile(r"^[A-Za-z_][A-Za-z0-9_.\-/]*$")
_RESERVED = frozenset({"true", "false", "yes", "no", "on", "off", "null", "y", "n", "~"})


def _scalar(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int | float):
        return json.dumps(value)
    text = str(value)
    if _PLAIN.match(text) and text.lower() not in _RESERVED:
        return text
    # JSON-Strings sind gueltiges YAML (doppelt gequotet) - sicher fuer
    # Umlaute, Doppelpunkte, Jinja-Klammern usw. Nicht druckbare Zeichen
    # (DEL, C1, Zeilentrenner) duldet YAML unmaskiert nicht: dann wird alles
    # ausserhalb von ASCII als Escape-Folge ausgegeben.
    printable = all(unicodedata.category(ch)[0] != "C" for ch in text)
    return json.dumps(text, ensure_ascii=not printable)


def _block_safe(value: Any) -> bool:
    """Mehrzeiliger Text als Block (|-) nur, wenn er dort eindeutig ist:
    erste Zeile ohne fuehrende Leerzeichen, sonst nur druckbare Zeichen."""
    return (
        isinstance(value, str)
        and "\n" in value
        and not value[:1].isspace()
        and all(ch == "\n" or unicodedata.category(ch)[0] != "C" for ch in value)
    )


def to_yaml(value: Any, indent: int = 0) -> str:
    """Kleiner, strenger YAML-Ausgeber fuer die Dashboard-Vorlage (dict, list,
    Skalare, mehrzeilige Texte als Block). Keine Abhaengigkeit noetig."""
    pad = "  " * indent
    lines: list[str] = []
    if isinstance(value, dict):
        if not value:
            return pad + "{}"
        for key, item in value.items():
            name = _scalar(key)
            if _block_safe(item):
                lines.append(f"{pad}{name}: |-")
                lines += [f"{pad}  {line}" if line else "" for line in item.split("\n")]
            elif isinstance(item, dict | list) and item:
                lines.append(f"{pad}{name}:")
                lines.append(to_yaml(item, indent + 1))
            elif isinstance(item, dict):
                lines.append(f"{pad}{name}: {{}}")
            elif isinstance(item, list):
                lines.append(f"{pad}{name}: []")
            else:
                lines.append(f"{pad}{name}: {_scalar(item)}")
        return "\n".join(lines)
    if isinstance(value, list):
        if not value:
            return pad + "[]"
        for item in value:
            if isinstance(item, dict | list) and item:
                rendered = to_yaml(item, indent + 1).split("\n")
                first = rendered[0].lstrip()
                lines.append(f"{pad}- {first}")
                lines += rendered[1:]
            elif _block_safe(item):
                lines.append(f"{pad}- |-")
                lines += [f"{pad}  {line}" if line else "" for line in item.split("\n")]
            else:
                lines.append(f"{pad}- {_scalar(item)}")
        return "\n".join(lines)
    return pad + _scalar(value)


# ---------------------------------------------------------------- Dashboard


def validate_prefix(prefix: str) -> str:
    if not _PREFIX_RE.match(prefix):
        raise HTTPException(status_code=422, detail="ha_invalid_prefix")
    return prefix


def _e(prefix: str, object_id: str, platform: str = "sensor") -> str:
    return f"{platform}.{prefix}_{object_id}"


def _tile(entity: str, name: str | None = None) -> dict[str, Any]:
    card: dict[str, Any] = {"type": "tile", "entity": entity}
    if name:
        card["name"] = name
    return card


def _heading(text: str, icon: str) -> dict[str, Any]:
    return {"type": "heading", "heading": text, "icon": icon}


def _upcoming_markdown(prefix: str) -> str:
    entity = _e(prefix, "naechste_zahlung")
    return (
        f"{{% set rows = state_attr('{entity}', 'upcoming') or [] %}}\n"
        "{% if rows %}\n"
        "| Datum | Was | Betrag |\n"
        "|:--|:--|--:|\n"
        "{% for p in rows %}| {{ as_timestamp(p.date) | timestamp_custom('%d.%m.') }} "
        "| {{ p.label }} | {{ '%.2f' | format(p.amount) | replace('.', ',') }} € |\n"
        "{% endfor %}\n"
        "{% else %}Keine Zahlungen in den nächsten 30 Tagen.{% endif %}"
    )


def _notes_markdown(prefix: str) -> str:
    entity = _e(prefix, "notizen_offen")
    return (
        f"{{% set notes = state_attr('{entity}', 'notes') or [] %}}\n"
        "{% for n in notes %}- {{ n.text }}\n{% endfor %}"
        "{% if not notes %}Keine offenen Notizen.{% endif %}"
    )


def _notifications_markdown(prefix: str) -> str:
    entity = _e(prefix, "hinweise")
    return (
        f"{{% set items = state_attr('{entity}', 'items') or [] %}}\n"
        "{% for i in items %}- {{ '⚠️' if i.severity != 'info' else 'ℹ️' }} {{ i.title }}\n"
        "{% endfor %}{% if not items %}Alles im grünen Bereich.{% endif %}"
    )


def build_dashboard(
    *,
    prefix: str,
    categories: set[str],
    accounts: list[tuple[str, str]],
    budgets: list[tuple[str, str]],
    goals: list[tuple[str, str]],
    debts: list[tuple[str, str]],
    thea: bool,
    write_expense: bool,
    write_note: bool,
    charts: str,
) -> str:
    """accounts/budgets/goals/debts: Listen aus (object_id, Anzeigename)."""
    from app.services.ha_snapshot_service import display_text

    def tidy(rows: list[tuple[str, str]]) -> list[tuple[str, str]]:
        return [(object_id, display_text(name, 80)) for object_id, name in rows]

    accounts, budgets, goals, debts = tidy(accounts), tidy(budgets), tidy(goals), tidy(debts)
    p = prefix
    overview: list[dict[str, Any]] = []

    glance: list[dict[str, Any]] = [_heading("Auf einen Blick", "mdi:wallet")]
    if "accounts" in categories:
        glance += [_tile(_e(p, "liquiditaet")), _tile(_e(p, "kontostand_gesamt"))]
    if "budgets" in categories:
        glance.append(_tile(_e(p, "budget_verfuegbar")))
    if "cashflow" in categories:
        glance.append(_tile(_e(p, "ueberschuss_monat")))
    if "payments" in categories:
        glance.append(_tile(_e(p, "naechste_zahlung")))
    if "forecast" in categories:
        glance.append(_tile(_e(p, "prognose_status")))
    if "notifications" in categories:
        glance += [_tile(_e(p, "hinweise")), _tile(_e(p, "zu_pruefen"))]
    overview.append({"type": "grid", "cards": glance})

    if "cashflow" in categories:
        overview.append(
            {
                "type": "grid",
                "cards": [
                    _heading("Dieser Monat", "mdi:calendar-month"),
                    _tile(_e(p, "einnahmen_monat")),
                    _tile(_e(p, "ausgaben_monat")),
                    {
                        "type": "gauge",
                        "entity": _e(p, "sparquote_monat"),
                        "name": "Sparquote",
                        "min": 0,
                        "max": 50,
                        "severity": {"red": 0, "yellow": 5, "green": 15},
                    },
                    _tile(_e(p, "ausgaben_vormonat")),
                ],
            }
        )

    if "accounts" in categories and accounts:
        overview.append(
            {
                "type": "grid",
                "cards": [
                    _heading("Konten", "mdi:bank"),
                    {
                        "type": "entities",
                        "entities": [
                            {"entity": _e(p, object_id), "name": name}
                            for object_id, name in accounts
                        ],
                    },
                ],
            }
        )

    if "budgets" in categories:
        cards: list[dict[str, Any]] = [
            _heading("Budgets", "mdi:chart-donut"),
            _tile(_e(p, "budgets_ueberschritten")),
        ]
        if budgets:
            cards.append(
                {
                    "type": "entities",
                    "state_color": True,
                    "entities": [
                        {"entity": _e(p, object_id), "name": name} for object_id, name in budgets
                    ],
                }
            )
        overview.append({"type": "grid", "cards": cards})

    if "payments" in categories or "contracts" in categories:
        cards = [_heading("Zahlungen & Verträge", "mdi:calendar-clock")]
        if "payments" in categories:
            cards += [
                _tile(_e(p, "zahlungen_7_tage")),
                _tile(_e(p, "zahlungen_30_tage")),
                {"type": "markdown", "content": _upcoming_markdown(p)},
            ]
        if "contracts" in categories:
            cards += [
                _tile(_e(p, "fixkosten_monat")),
                _tile(_e(p, "abos_monat")),
                _tile(_e(p, "vertraege_enden_bald")),
                {
                    "type": "gauge",
                    "entity": _e(p, "fixkostenquote"),
                    "name": "Fixkostenquote",
                    "min": 0,
                    "max": 100,
                    "severity": {"green": 0, "yellow": 50, "red": 70},
                },
            ]
        overview.append({"type": "grid", "cards": cards})

    if "savings" in categories:
        cards = [
            _heading("Sparen & Rücklagen", "mdi:piggy-bank"),
            _tile(_e(p, "sparziele_angespart")),
            _tile(_e(p, "ruecklagen_gesamt")),
        ]
        cards += [
            {
                "type": "gauge",
                "entity": _e(p, object_id),
                "name": name,
                "min": 0,
                "max": 100,
                "needle": False,
            }
            for object_id, name in goals[:8]
        ]
        overview.append({"type": "grid", "cards": cards})

    if "wealth" in categories:
        cards = [
            _heading("Vermögen & Schulden", "mdi:finance"),
            _tile(_e(p, "nettovermoegen")),
            _tile(_e(p, "vermoegen_gesamt")),
            _tile(_e(p, "schulden_gesamt")),
        ]
        if debts:
            cards.append(
                {
                    "type": "entities",
                    "entities": [
                        {"entity": _e(p, object_id), "name": name} for object_id, name in debts
                    ],
                }
            )
        overview.append({"type": "grid", "cards": cards})

    if "forecast" in categories:
        overview.append(
            {
                "type": "grid",
                "cards": [
                    _heading("Prognose", "mdi:chart-timeline-variant"),
                    _tile(_e(p, "prognose_monatsende")),
                    _tile(_e(p, "prognose_3_monate")),
                    _tile(_e(p, "prognose_12_monate")),
                    _tile(_e(p, "prognose_tiefststand")),
                    _tile(_e(p, "prognose_minus_ab")),
                    _tile(_e(p, "reserve_ohne_einkommen")),
                ],
            }
        )

    extras: list[dict[str, Any]] = [_heading("Hinweise & Notizen", "mdi:bell-outline")]
    if "notifications" in categories:
        extras.append({"type": "markdown", "content": _notifications_markdown(p)})
    if "notes" in categories:
        extras.append({"type": "markdown", "content": _notes_markdown(p)})
    report_buttons: list[dict[str, Any]] = [
        {
            "type": "button",
            "name": "Monatsbericht",
            "icon": "mdi:file-chart-outline",
            "tap_action": {
                "action": "perform-action",
                "perform_action": f"{DOMAIN}.create_report",
                "data": {"period": "month", "use_ai": False, "notify": True},
            },
        }
    ]
    if thea:
        report_buttons.append(
            {
                "type": "button",
                "name": "Bericht von Thea",
                "icon": "mdi:robot-happy-outline",
                "tap_action": {
                    "action": "perform-action",
                    "perform_action": f"{DOMAIN}.create_report",
                    "data": {"period": "month", "use_ai": True, "notify": True},
                    "confirmation": {"text": "Thea einen Monatsbericht schreiben lassen?"},
                },
            }
        )
    report_buttons.append(
        {
            "type": "button",
            "name": "Synchronisieren",
            "icon": "mdi:sync",
            "tap_action": {
                "action": "perform-action",
                "perform_action": f"{DOMAIN}.refresh",
                "data": {},
            },
        }
    )
    extras.append({"type": "horizontal-stack", "cards": report_buttons})
    if write_expense or write_note:
        hints = []
        if write_expense:
            hints.append(
                "**Ausgabe erfassen:** Aktion `wosmeigeld.add_expense` (z. B. per Knopf, "
                "NFC-Tag oder Sprachbefehl). Blueprint: *Schnellerfassung per Knopf*."
            )
        if write_note:
            hints.append("**Notiz erfassen:** Aktion `wosmeigeld.add_note`.")
        extras.append({"type": "markdown", "content": "\n\n".join(hints)})
    overview.append({"type": "grid", "cards": extras})

    history: list[dict[str, Any]] = []
    if "accounts" in categories:
        history.append(
            {
                "type": "statistics-graph",
                "title": "Kontostand (90 Tage)",
                "entities": [_e(p, "kontostand_gesamt"), _e(p, "liquiditaet")],
                "stat_types": ["state"],
                "period": "day",
                "days_to_show": 90,
                "chart_type": "line",
            }
        )
    if "cashflow" in categories:
        history.append(
            {
                "type": "statistics-graph",
                "title": "Einnahmen und Ausgaben im Monat",
                "entities": [_e(p, "einnahmen_monat"), _e(p, "ausgaben_monat")],
                "stat_types": ["state"],
                "period": "day",
                "days_to_show": 180,
                "chart_type": "line",
            }
        )
    if "budgets" in categories:
        history.append(
            {
                "type": "history-graph",
                "title": "Verfügbares Budget",
                "hours_to_show": 720,
                "entities": [_e(p, "budget_verfuegbar")],
            }
        )
    if "wealth" in categories:
        history.append(
            {
                "type": "statistics-graph",
                "title": "Nettovermögen (1 Jahr)",
                "entities": [_e(p, "nettovermoegen"), _e(p, "schulden_gesamt")],
                "stat_types": ["state"],
                "period": "week",
                "days_to_show": 365,
                "chart_type": "line",
            }
        )
    if "forecast" in categories:
        history.append(
            {
                "type": "history-graph",
                "title": "Prognose Monatsende",
                "hours_to_show": 720,
                "entities": [_e(p, "prognose_monatsende"), _e(p, "prognose_tiefststand")],
            }
        )

    views: list[dict[str, Any]] = [
        {
            "title": "Übersicht",
            "path": "uebersicht",
            "icon": "mdi:wallet-outline",
            "type": "sections",
            "max_columns": 4,
            "sections": overview,
        }
    ]
    if history:
        views.append(
            {
                "title": "Verlauf",
                "path": "verlauf",
                "icon": "mdi:chart-line",
                "type": "masonry",
                "cards": history,
            }
        )
    if charts == "apexcharts":
        views.append(_apex_view(p, categories, budgets))

    dashboard = {"title": "wosmeigeld", "views": views}
    header = (
        "# wosmeigeld – Dashboard-Vorlage für Home Assistant\n"
        f"# Entitäts-Präfix: {prefix}\n"
        "# Import: Einstellungen > Dashboards > Dashboard hinzufügen > Neu von Grund auf >\n"
        "#   öffnen > Stift (Bearbeiten) > ⋮ > Raw-Konfigurationseditor > alles ersetzen.\n"
    )
    if charts == "apexcharts":
        header += (
            '# Die Ansicht "Diagramme" braucht die Karte apexcharts-card\n'
            "#   (Marketplace/HACS > Frontend > ApexCharts Card).\n"
        )
    return header + to_yaml(dashboard) + "\n"


def _apex_view(p: str, categories: set[str], budgets: list[tuple[str, str]]) -> dict[str, Any]:
    cards: list[dict[str, Any]] = []
    if "forecast" in categories:
        cards.append(
            {
                "type": "custom:apexcharts-card",
                "header": {"show": True, "title": "Liquiditätsprognose (24 Monate)"},
                "graph_span": "24month",
                "span": {"start": "month"},
                "yaxis": [{"decimals": 0}],
                "series": [
                    {
                        "entity": _e(p, "prognose_monatsende"),
                        "name": "Kontostand",
                        "type": "area",
                        "data_generator": (
                            "return (entity.attributes.monthly || []).map((p) => "
                            "[new Date(p.month + '-28T12:00:00').getTime(), p.balance]);"
                        ),
                    }
                ],
            }
        )
    if "cashflow" in categories:
        generator = (
            "return (entity.attributes.months || []).map((m) => "
            "[new Date(m.month + '-15T12:00:00').getTime(), m.{field}]);"
        )
        cards.append(
            {
                "type": "custom:apexcharts-card",
                "header": {"show": True, "title": "Einnahmen und Ausgaben (6 Monate)"},
                "graph_span": "6month",
                "span": {"end": "month"},
                "chart_type": "line",
                "series": [
                    {
                        "entity": _e(p, "ausgaben_monat"),
                        "name": "Einnahmen",
                        "type": "column",
                        "data_generator": generator.replace("{field}", "income"),
                    },
                    {
                        "entity": _e(p, "ausgaben_monat"),
                        "name": "Ausgaben",
                        "type": "column",
                        "data_generator": generator.replace("{field}", "expenses"),
                    },
                ],
            }
        )
    if "budgets" in categories and budgets:
        cards.append(
            {
                "type": "custom:apexcharts-card",
                "header": {"show": True, "title": "Budgetausschöpfung in %"},
                "chart_type": "bar",
                "apex_config": {"plotOptions": {"bar": {"horizontal": True}}},
                "series": [
                    {"entity": _e(p, object_id), "name": name, "attribute": "percent_used"}
                    for object_id, name in budgets[:12]
                ],
            }
        )
        cards.append(
            {
                "type": "custom:apexcharts-card",
                "header": {"show": True, "title": "Ausgaben nach Budget"},
                "chart_type": "donut",
                "series": [
                    {"entity": _e(p, object_id), "name": name, "attribute": "spent"}
                    for object_id, name in budgets[:12]
                ],
            }
        )
    return {
        "title": "Diagramme",
        "path": "diagramme",
        "icon": "mdi:chart-box-outline",
        "type": "masonry",
        "cards": cards,
    }
