"""Every translation key used in code exists, and German mirrors English."""

from __future__ import annotations

import json
import re
from pathlib import Path

from custom_components.wosmeigeld import const

ROOT = Path(__file__).resolve().parents[1] / "custom_components" / "wosmeigeld"


def _load(name: str) -> dict:
    return json.loads((ROOT / name).read_text(encoding="utf-8"))


def _keys(data: object, prefix: str = "") -> set[str]:
    if not isinstance(data, dict):
        return {prefix}
    result: set[str] = set()
    for key, value in data.items():
        result |= _keys(value, f"{prefix}.{key}" if prefix else key)
    return result


def _placeholders(data: object) -> dict[str, set[str]]:
    flat: dict[str, set[str]] = {}

    def walk(value: object, path: str) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                walk(item, f"{path}.{key}" if path else key)
        elif isinstance(value, str):
            flat[path] = set(re.findall(r"\{(\w+)\}", value))

    walk(data, "")
    return flat


def test_en_matches_strings_and_de_has_same_structure() -> None:
    strings = _load("strings.json")
    assert _load("translations/en.json") == strings
    de = _load("translations/de.json")
    assert _keys(de) == _keys(strings)
    assert _placeholders(de) == _placeholders(strings)


def test_entity_translations_cover_all_server_keys() -> None:
    entity = _load("strings.json")["entity"]
    assert set(entity["sensor"]) >= const.SENSOR_TRANSLATION_KEYS
    assert set(entity["binary_sensor"]) >= const.FLAG_TRANSLATION_KEYS
    for key in const.DYNAMIC_TRANSLATION_KEYS:
        assert "{name}" in entity["sensor"][key]["name"]
    events = entity["event"]["notification"]["state_attributes"]["event_type"]["state"]
    assert set(events) == set(const.NOTIFICATION_KINDS)
    assert set(entity["sensor"]["thea_status"]["state"]) == set(const.AI_MODES)
    assert set(entity["sensor"]["forecast_status"]["state"]) == set(const.FORECAST_STATES)


def test_flow_errors_and_exceptions_are_translated() -> None:
    strings = _load("strings.json")
    source = "\n".join(p.read_text(encoding="utf-8") for p in ROOT.glob("*.py"))
    errors = set(strings["config"]["error"])
    for code in re.findall(r'errors\["base"\] = "(\w+)"', source):
        assert code in errors
    known = source.split("_KNOWN_PROTOCOL_ERRORS")[1].split(")")[0]
    for code in re.findall(r'^\s+"(\w+)",$', known, re.M):
        assert code in errors
    exceptions = set(strings["exceptions"])
    for key in re.findall(r'error\(\s*"(\w+)"', source):
        assert key in exceptions, key
    for key in re.findall(r'"(ai_\w+)"', source):
        if key in {"ai_mode"}:
            continue
        assert key in exceptions, key


def test_services_yaml_matches_translations() -> None:
    strings = _load("strings.json")["services"]
    text = (ROOT / "services.yaml").read_text(encoding="utf-8")
    services = re.findall(r"^(\w+):$", text, re.M)
    assert set(services) == set(strings)
    icons = _load("icons.json")["services"]
    assert set(icons) == set(services)
