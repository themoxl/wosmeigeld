"""Thea: Sperre gegen Websuche (docs/THEA.md, Leitplanke 5).

Keine Websuche im selben Lauf wie private Daten. Festgehalten als
Invariante, ohne Datenbank:

  * das Werkzeugset von Thea (domain_tools() plus result_page/reopen_result)
    enthaelt kein Werkzeug, das ins Netz geht;
  * kein Modul unter app/assistant importiert searxng_service oder einen
    HTTP-/Socket-Client - ausser runner.py und loop.py, die den
    httpx-Client fuer den Modellserver nur an den Gateway (app.llm)
    durchreichen;
  * auch ueber die App-Module, die app/assistant (transitiv) importiert, ist
    searxng_service nicht erreichbar.
"""

import ast
import re
from pathlib import Path

from app.assistant import prompts
from app.assistant.tools import domain_tools

APP = Path(__file__).resolve().parents[1] / "app"
ASSISTANT = APP / "assistant"

# Module, die selbst ins Netz gehen koennen.
_WEB_MODULES = (
    "httpx",
    "requests",
    "aiohttp",
    "urllib.request",
    "urllib3",
    "http.client",
    "socket",
    "websockets",
    "playwright",
    "selenium",
)
_WEB_SEARCH = re.compile(r"searx|web_?search|duckduckgo|tavily|serpapi|brave_search|google")
# Nur der Modellclient (httpx.AsyncClient als Typ/Parameter fuer app.llm).
_MODEL_CLIENT_ONLY = {"runner.py", "loop.py"}
_WEB_TOOL_NAME = re.compile(r"web|internet|online|searx|google|browse|http|url|fetch")


def _imports(path: Path) -> set[str]:
    """Alle importierten Module einer Datei (absolut, `from x import y` auch
    als x.y - es kann ein Untermodul sein)."""
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    names: set[str] = set()
    package = ".".join(path.relative_to(APP.parent).with_suffix("").parts[:-1])
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.level:
                parts = package.split(".")
                parents = parts[: len(parts) - node.level + 1]
                base = ".".join([*parents, base] if base else parents)
            names.add(base)
            names.update(f"{base}.{alias.name}" for alias in node.names)
    return names


def _file_of(module: str) -> Path | None:
    if not module.startswith("app.") and module != "app":
        return None
    path = APP.parent.joinpath(*module.split("."))
    if path.with_suffix(".py").is_file():
        return path.with_suffix(".py")
    if (path / "__init__.py").is_file():
        return path / "__init__.py"
    return None


def _reachable(start: list[Path]) -> set[str]:
    """App-Module, die von `start` aus ueber Importe erreichbar sind."""
    seen: set[Path] = set()
    modules: set[str] = set()
    todo = list(start)
    while todo:
        path = todo.pop()
        if path in seen:
            continue
        seen.add(path)
        for name in _imports(path):
            target = _file_of(name)
            if target is None:
                continue
            modules.add(name)
            todo.append(target)
            # Ein Untermodul laedt sein Paket mit.
            parent = target.parent / "__init__.py"
            if parent.is_file():
                todo.append(parent)
    return modules


def test_thea_offers_no_web_tool() -> None:
    names = [spec.name for spec in domain_tools()]
    names += [prompts.RESULT_PAGE_TOOL["function"]["name"]]
    names += [prompts.REOPEN_RESULT_TOOL["function"]["name"]]
    assert "suggest_action" in names
    offending = [name for name in names if _WEB_TOOL_NAME.search(name)]
    assert offending == [], f"Werkzeug mit Webzugriff im Set von Thea: {offending}"
    for spec in domain_tools():
        text = f"{spec.name} {spec.description}".lower()
        assert not _WEB_SEARCH.search(text), spec.name


def test_assistant_imports_no_web_access() -> None:
    files = sorted(ASSISTANT.rglob("*.py"))
    assert files
    problems: list[str] = []
    for path in files:
        for name in _imports(path):
            if _WEB_SEARCH.search(name):
                problems.append(f"{path.relative_to(APP)}: {name}")
            elif any(name == module or name.startswith(module + ".") for module in _WEB_MODULES):
                if name.split(".")[0] == "httpx" and path.name in _MODEL_CLIENT_ONLY:
                    continue
                problems.append(f"{path.relative_to(APP)}: {name}")
    assert problems == [], "Webzugriff in app/assistant:\n" + "\n".join(problems)


def test_searxng_is_not_reachable_from_the_assistant() -> None:
    reachable = _reachable(sorted(ASSISTANT.rglob("*.py")))
    assert "app.assistant.tools.proposals" in reachable  # die Suche greift
    offending = sorted(name for name in reachable if "searxng" in name)
    assert offending == [], f"searxng_service ist von app/assistant aus erreichbar: {offending}"
