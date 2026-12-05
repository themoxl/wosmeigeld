"""Blueprints load, substitute and validate as real automations; the dashboard is valid YAML."""

from __future__ import annotations

import re
from pathlib import Path

import pytest
import yaml
from homeassistant.components.automation.config import (
    AUTOMATION_BLUEPRINT_SCHEMA,
    async_validate_config_item,
)
from homeassistant.components.blueprint import models
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component
from homeassistant.util.yaml import load_yaml

from custom_components.wosmeigeld.const import CATEGORIES

ROOT = Path(__file__).resolve().parents[1]
BLUEPRINTS = sorted((ROOT / "blueprints" / "automation" / "wosmeigeld").glob("*.yaml"))
ENTRY = "0123456789abcdef0123456789abcdef"

# Fixed object ids of the bridge contract (section C) plus the integration's own entities.
CONTRACT_OBJECT_IDS = {
    "liquiditaet", "kontostand_gesamt", "einnahmen_monat", "ausgaben_monat",
    "ueberschuss_monat", "sparquote_monat", "einnahmen_vormonat", "ausgaben_vormonat",
    "budget_geplant", "budget_ausgegeben", "budget_verfuegbar", "budgets_ueberschritten",
    "budget_ueberschritten", "fixkosten_monat", "feste_einnahmen_monat", "fixkostenquote",
    "abos_monat", "abos_anzahl", "vertraege_aktiv", "vertraege_enden_bald", "naechste_zahlung",
    "zahlungen_7_tage", "zahlungen_30_tage", "zahlungen_anzahl_7_tage", "eingaenge_30_tage",
    "zahlung_faellig", "sparziele_angespart", "sparziele_ziel", "sparziele_fortschritt",
    "ruecklagen_gesamt", "ruecklagen_offen", "ruecklagen_empfohlen", "nettovermoegen",
    "vermoegen_gesamt", "schulden_gesamt", "prognose_monatsende", "prognose_3_monate",
    "prognose_6_monate", "prognose_12_monate", "prognose_tiefststand", "prognose_minus_ab",
    "prognose_status", "reserve_ohne_einkommen", "prognose_warnung", "zu_pruefen", "hinweise",
    "dokument_fristen", "pruefung_offen", "notizen_offen",
    "verbindung", "synchronisieren", "thea_status",
}  # fmt: skip

REQUIRED_INPUTS = {
    "wochenbericht.yaml": {"config_entry": ENTRY},
    "schnelle_ausgabe.yaml": {"config_entry": ENTRY, "trigger_entity": "input_button.kaffee"},
}


@pytest.mark.parametrize("path", BLUEPRINTS, ids=lambda p: p.name)
async def test_blueprint_is_valid(hass: HomeAssistant, path: Path) -> None:
    assert await async_setup_component(hass, "automation", {})
    blueprint = models.Blueprint(
        load_yaml(path), expected_domain="automation", schema=AUTOMATION_BLUEPRINT_SCHEMA
    )
    assert blueprint.name.startswith("wosmeigeld – ")
    inputs = models.BlueprintInputs(
        blueprint,
        {
            "use_blueprint": {
                "path": f"wosmeigeld/{path.name}",
                "input": REQUIRED_INPUTS.get(path.name, {}),
            }
        },
    )
    inputs.validate()
    config = inputs.async_substitute()
    validated = await async_validate_config_item(hass, path.stem, config)
    assert validated is not None
    assert validated.validation_error is None, validated.validation_error


def test_dashboard_uses_only_known_object_ids() -> None:
    text = (ROOT / "dashboards" / "wosmeigeld.yaml").read_text(encoding="utf-8")
    dashboard = yaml.safe_load(text)
    assert dashboard["views"]
    allowed_types = {
        "markdown",
        "grid",
        "tile",
        "gauge",
        "entities",
        "statistics-graph",
        "history-graph",
    }

    def cards(items: list) -> list:
        result = []
        for card in items:
            result.append(card)
            result.extend(cards(card.get("cards", [])))
        return result

    for view in dashboard["views"]:
        for card in cards(view["cards"]):
            assert card["type"] in allowed_types
    entity_ids = set(re.findall(r"\b(?:sensor|binary_sensor|event|button)\.wosmeigeld_\w+", text))
    assert "sensor.wosmeigeld_kontostand_gesamt" in entity_ids
    for entity_id in entity_ids:
        assert entity_id.split(".", 1)[1].removeprefix("wosmeigeld_") in CONTRACT_OBJECT_IDS
    # Dynamic per-object entities are not part of the static template.
    assert not any(
        re.search(r"_(konto|budget|sparziel|schuld)_[0-9a-f]{8}$", e) for e in entity_ids
    )
    assert len(CATEGORIES) == 10
