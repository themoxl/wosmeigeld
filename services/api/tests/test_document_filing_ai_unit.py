"""KI-Ablage ohne Datenbank: Prompt, Antwortpruefung und Kuerzung.

Synthetische Akten und Dokumente; kein echter Modellserver.
"""

from __future__ import annotations

import json
from datetime import UTC, date, datetime
from typing import Any
from uuid import uuid4

from app import llm
from app.schemas.household_document_collection import COLLECTION_MAX_DEPTH
from app.services import ai_document_filing_service as filing_ai
from app.services import household_document_organize as organize
from app.services.household_document_filing_context import (
    FilingDocument,
    FolderEntry,
    rank_folders,
)

PAGE = (
    "Stadtwerke Musterstadt GmbH\nIhre Jahresabrechnung Strom 2025\n"
    "Musterstadt, den 03.02.2026\nVerbrauch 2.345 kWh"
)


def _snapshot(**overrides: Any) -> organize.Snapshot:
    values: dict[str, Any] = {
        "id": uuid4(),
        "status": "ready",
        "title": "scan_0001",
        "title_source": "file",
        "original_filename": "scan_0001.pdf",
        "doc_type": None,
        "doc_type_source": None,
        "document_date": None,
        "document_date_source": None,
        "tags": (),
        "filed_at": None,
        "health_person_id": None,
        "duplicate_of_id": None,
        "suggested": False,
        "user_titled": False,
        "created_at": datetime(2026, 2, 4, tzinfo=UTC),
    }
    values.update(overrides)
    return organize.Snapshot(**values)


def _document(pages: tuple[tuple[int, str], ...] = ((1, PAGE),), **overrides: Any) -> (
    FilingDocument
):
    return FilingDocument(snapshot=_snapshot(**overrides), pages=pages, facet=None)


def _entry(
    name: str,
    parent: FolderEntry | None = None,
    *,
    examples: tuple[str, ...] = (),
    created_in_run: bool = False,
    private: bool = False,
) -> FolderEntry:
    return FolderEntry(
        id=uuid4(),
        name=name,
        parent_id=parent.id if parent else None,
        path=(*parent.path, name) if parent else (name,),
        private=private,
        reimbursement=False,
        origin="user",
        examples=examples,
        created_in_run=created_in_run,
    )


def _tree() -> list[FolderEntry]:
    energy = _entry("Energie", examples=("Stadtwerke – Abschlag (Jan 2026)",))
    power = _entry("Strom", energy, examples=("Stadtwerke – Jahresabrechnung (Feb 2025)",))
    insurance = _entry("Versicherungen")
    return [energy, power, insurance]


def _input(
    document: FilingDocument | None = None,
    *,
    tree: list[FolderEntry] | None = None,
    new_in_run: list[FolderEntry] | None = None,
    allowance: int = 2,
    vocabulary: tuple[str, ...] = ("Energie", "Strom"),
) -> filing_ai.FilingInput:
    return filing_ai.FilingInput(
        document=document or _document(),
        tree=tree if tree is not None else _tree(),
        new_in_run=new_in_run or [],
        vocabulary=vocabulary,
        new_folder_allowance=allowance,
    )


def _accept(data: filing_ai.FilingInput) -> tuple[Any, filing_ai._State]:
    mapping = filing_ai.aliases_for(data.tree, data.new_in_run)
    state = filing_ai._State(aliases=mapping, pages_sent=len(data.document.pages))
    return filing_ai.make_accept(data, state), state


def _answer(**overrides: Any) -> dict[str, Any]:
    value: dict[str, Any] = {
        "title": "Stadtwerke Musterstadt – Jahresabrechnung Strom (Feb 2026)",
        "doc_type": "utility_bill",
        "document_date": "2026-02-03",
        "tags": ["energie", "Abrechnung"],
        "folder": {"alias": "A2", "parent_alias": None, "new_names": []},
        "confidence": "high",
    }
    value.update(overrides)
    return value


def test_prefix_is_byte_identical_across_documents() -> None:
    tree = _tree()
    first = _input(_document(), tree=tree)
    second = _input(
        _document(((1, "Musterkasse Leistungsabrechnung vom 01.03.2026"),), title="scan_0002"),
        tree=tree,
        new_in_run=[_entry("Neu", created_in_run=True)],
    )
    one = filing_ai.build_messages(first, filing_ai.aliases_for(tree, []))
    two = filing_ai.build_messages(second, filing_ai.aliases_for(tree, second.new_in_run))
    assert one[0] == two[0] and one[1] == two[1]
    assert one[2] != two[2]
    akten = json.loads(one[1]["content"])["akten"]
    assert [item["alias"] for item in akten] == ["A1", "A2", "A3"]
    assert akten[1]["pfad"] == "Energie / Strom"
    tail = json.loads(two[2]["content"])
    assert tail["neu_in_diesem_lauf"][0]["alias"] == "N1"
    assert tail["dokument"]["titel_aenderbar"] is True


def test_response_format_offers_only_known_aliases() -> None:
    tree = _tree()
    mapping = filing_ai.aliases_for(tree, [_entry("Neu", created_in_run=True)])
    schema = filing_ai.response_format(mapping)["json_schema"]["schema"]
    # folder ist immer ein Objekt (kein blankes null als Ausweg).
    assert "anyOf" not in schema["properties"]["folder"]
    folder = schema["properties"]["folder"]["properties"]
    assert folder["alias"]["anyOf"][0]["enum"] == ["A1", "A2", "A3", "N1"]
    assert folder["parent_alias"]["anyOf"][0]["enum"] == ["ROOT", "A1", "A2", "A3", "N1"]
    assert set(schema["required"]) == {
        "title", "doc_type", "document_date", "tags", "folder", "confidence"
    }


def test_accept_maps_alias_and_vocabulary_spelling() -> None:
    data = _input()
    accept, _state = _accept(data)
    proposal = accept(_answer())
    assert proposal is not None
    assert proposal.plan.folder == organize.FolderChoice(collection_id=data.tree[1].id)
    assert proposal.plan.document_date == date(2026, 2, 3)
    assert proposal.plan.tags == ("Energie", "Abrechnung")
    assert proposal.plan.doc_type == "utility_bill"
    assert proposal.new_folder_count == 0


def test_accept_rejects_unknown_fields_and_invented_dates() -> None:
    accept, _state = _accept(_input())
    assert accept(_answer(extra="x")) is None
    assert accept(_answer(confidence="sure")) is None
    proposal = accept(_answer(document_date="2026-02-28"))
    assert proposal is not None and proposal.plan.document_date is None
    proposal = accept(_answer(doc_type="love_letter"))
    assert proposal is not None and proposal.plan.doc_type is None


def test_accept_respects_locked_title() -> None:
    accept, _state = _accept(_input(_document(title="Mein Titel", title_source="user")))
    proposal = accept(_answer())
    assert proposal is not None and proposal.plan.title is None


def test_new_folders_only_with_high_confidence_and_allowance() -> None:
    new_path = {"alias": None, "parent_alias": "A3", "new_names": ["Hausrat"]}
    accept, _state = _accept(_input())
    high = accept(_answer(folder=new_path))
    assert high is not None
    assert high.plan.folder == organize.FolderChoice(
        parent_id=_state.aliases["A3"].id, new_names=("Hausrat",)
    )
    assert high.new_folder_count == 1

    medium = accept(_answer(folder=new_path, confidence="medium"))
    assert medium is not None and medium.plan.folder is None
    low = accept(_answer(confidence="low"))
    assert low is not None and low.plan.folder is None and low.plan.title

    none_left, _ = _accept(_input(allowance=0))
    blocked = none_left(_answer(folder=new_path))
    assert blocked is not None and blocked.plan.folder is None

    for names in (["Haus/rat"], ["Ok", ""], ["A", "B", "C"]):
        limited, _ = _accept(_input(allowance=2))
        result = limited(_answer(folder={**new_path, "new_names": names}))
        assert result is not None and result.plan.folder is None, names

    deep = [f"Ebene {index}" for index in range(COLLECTION_MAX_DEPTH)]
    roomy, _ = _accept(_input(allowance=len(deep)))
    result = roomy(_answer(folder={"alias": None, "parent_alias": "A3", "new_names": deep}))
    assert result is not None and result.plan.folder is None
    root = roomy(_answer(folder={"alias": None, "parent_alias": "ROOT", "new_names": deep}))
    assert root is not None and root.plan.folder is not None


def test_dates_must_appear_in_the_text() -> None:
    assert filing_ai.date_in_text(date(2026, 2, 3), "Datum: 03.02.2026")
    assert filing_ai.date_in_text(date(2026, 2, 3), "den 3. Februar 2026")
    assert filing_ai.date_in_text(date(2026, 2, 3), "am 3.2.2026")
    assert filing_ai.date_in_text(date(2026, 2, 3), "Stand 03.02.26")
    assert not filing_ai.date_in_text(date(2026, 2, 3), "Datum: 02.03.2026")


_SHARE = 0.01


def _budget(window: int) -> llm.Budget:
    return llm.compute(
        window=window,
        messages=[{"role": "user", "content": "x"}],
        chars_per_token=1.0,
        estimate_error=0.0,
        reserve_share=_SHARE,
    )


def _fits(messages: list[dict[str, Any]], window: int) -> bool:
    return llm.compute(
        window=window, messages=messages, chars_per_token=1.0, estimate_error=0.0,
        reserve_share=_SHARE,
    ).fits


def _window_for(messages: list[dict[str, Any]]) -> int:
    """Kleinstes Fenster, in das diese Nachrichten passen."""
    low, high = 1, 1
    while not _fits(messages, high):
        high *= 2
    while low < high:
        middle = (low + high) // 2
        if _fits(messages, middle):
            high = middle
        else:
            low = middle + 1
    return high


def test_compact_ladder_drops_examples_then_folders_then_pages() -> None:
    top = [_entry(f"Akte {index}", examples=("Beispiel " * 20,)) for index in range(6)]
    children = [_entry(f"Unterakte {index}", top[index % 6]) for index in range(30)]
    tree = sorted([*top, *children], key=lambda entry: entry.label)
    pages = tuple((number, f"Seite {number} " + "Text " * 200) for number in range(1, 6))
    data = _input(_document(pages), tree=tree)
    mapping = filing_ai.aliases_for(tree, [])
    full = filing_ai.build_messages(data, mapping)
    no_examples = filing_ai.build_messages(data, mapping, examples=False)
    ranked = rank_folders(tree, data.document)

    # Stufe 1: ohne Beispieltitel passt es.
    state = filing_ai._State(aliases=mapping)
    window = _window_for(no_examples)
    assert not _fits(full, window)
    compact = filing_ai.compact_ladder(data, mapping, ranked, state, _budget(window), _SHARE)
    assert compact == no_examples
    assert state.tree_complete and state.pages_sent == len(pages)

    # Stufe 2: Akten kuerzen - oberste Ebene bleibt, neue Akten sind dann tabu.
    top_only = filing_ai.build_messages(
        data, mapping, folders=[entry for entry in tree if entry.parent_id is None],
        examples=False, allow_new=False,
    )
    state = filing_ai._State(aliases=mapping)
    window = _window_for(top_only) + 200
    assert not _fits(no_examples, window)
    compact = filing_ai.compact_ladder(data, mapping, ranked, state, _budget(window), _SHARE)
    assert compact is not None and not state.tree_complete
    akten = json.loads(compact[1]["content"])["akten"]
    paths = {item["pfad"] for item in akten}
    assert {entry.label for entry in top} <= paths and len(akten) < len(tree)
    assert json.loads(compact[2]["content"])["neue_akten_erlaubt"] is False
    accept = filing_ai.make_accept(data, state)
    proposal = accept(
        _answer(folder={"alias": None, "parent_alias": "ROOT", "new_names": ["Neu"]})
    )
    assert proposal is not None and proposal.plan.folder is None

    # Stufe 3: Seiten kuerzen.
    state = filing_ai._State(aliases=mapping)
    one_page = filing_ai.build_messages(
        data, mapping, folders=[entry for entry in tree if entry.parent_id is None],
        examples=False, pages=pages[:2], allow_new=False,
    )
    window = _window_for(one_page)
    assert not _fits(top_only, window)
    compact = filing_ai.compact_ladder(data, mapping, ranked, state, _budget(window), _SHARE)
    assert compact is not None and 1 <= state.pages_sent < len(pages)
    sent = json.loads(compact[2]["content"])["dokument"]
    assert sent["enthaltene_seiten"] == state.pages_sent
    assert sent["seiten_gesamt_mit_text"] == len(pages)

    # Passt gar nichts, kommt None zurueck (Grund des Kerns).
    state = filing_ai._State(aliases=mapping)
    assert filing_ai.compact_ladder(data, mapping, ranked, state, _budget(50), _SHARE) is None


def test_ranking_prefers_folders_sharing_words() -> None:
    tree = _tree()
    ranked = rank_folders(tree, _document())
    assert ranked[0].name in ("Strom", "Energie")
    assert ranked[-1].name == "Versicherungen"


def test_private_folders_are_marked_in_the_prompt() -> None:
    private = _entry("Arztrechnungen", private=True)
    data = _input(tree=[private], new_in_run=[])
    messages = filing_ai.build_messages(data, filing_ai.aliases_for([private], []))
    assert json.loads(messages[1]["content"])["akten"][0]["privat"] is True

