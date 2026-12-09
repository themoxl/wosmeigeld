"""Zuordnungsregeln der Erstattungskette ohne Datenbank: wer bekommt welche Abrechnung?

Synthetische Positionen und Vorgaenge (Testperson Beispiel), keine echten Daten.
"""

from __future__ import annotations

import uuid
from datetime import date
from typing import Any
from uuid import UUID

from app.services import reimbursement_autochain as chain

PERSON = uuid.uuid4()


def _receipt(document_id: UUID, index: int, day: date, billed: int | None,
             provider: str = "Muster-Apotheke", kind: str = "pharmacy") -> chain.Position:
    return chain.Position(
        document_id=document_id, person_id=PERSON, document_type="submission_receipt",
        item_index=index, list_index=index, day=day, reference="10000042", kind=kind,
        patient=None, billed=billed, approved=None, currency="EUR", document_data={},
        item={"provider_name": provider, "billed_minor": billed},
    )


def _statement(day: date, billed: int | None, *, reference: str = "26 12 00001",
               approved: int | None = None, document_id: UUID | None = None,
               index: int = -1) -> chain.Position:
    return chain.Position(
        document_id=document_id or uuid.uuid4(), person_id=PERSON,
        document_type="benefit_statement", item_index=index, list_index=None, day=day,
        reference=reference, kind="pharmacy", patient=None, billed=billed,
        approved=billed if approved is None else approved, currency="EUR",
        document_data={}, item={},
    )


def _case(origin: chain.Position, invoice_date: date | None = None) -> chain.CaseInfo:
    return chain.CaseInfo(
        id=uuid.uuid4(), person_id=PERSON, person_name="Testperson Beispiel",
        billed=origin.billed or 0, billed_source="ocr" if origin.billed else "unknown",
        invoice_date=invoice_date or origin.day, currency="EUR", decision_status="processing",
        origin_kind="receipt", origin_document_id=origin.document_id,
        origin_item_index=origin.item_index, auto_managed=True, patient_name=None,
        decided=False, user_links=0, manual_allocations=0, reimbursement_allocations=0,
        receipt_keys={origin.key},
    )


def _state(positions: list[chain.Position], cases: list[chain.CaseInfo]) -> chain.ChainState:
    return chain.ChainState(
        household_id=uuid.uuid4(), positions=positions, cases={c.id: c for c in cases},
        persons={PERSON: {"display_name": "Testperson Beispiel", "patients_kept": False}},
        payers=[], rejections=set(),
    )


def _edges(state: chain.ChainState, statements: list[chain.Position]) -> dict[Any, list[UUID]]:
    return {
        p.key: [c.id for c in chain.statement_candidates(state, p)
                if c.billed_known and c.billed == p.billed]
        for p in statements
    }


def test_erster_beleg_einer_einreichung_ist_position_null_nicht_das_ganze_dokument() -> None:
    first = _receipt(uuid.uuid4(), 0, date(2026, 12, 2), 3218)
    case = _case(first, invoice_date=date(2026, 9, 1))
    assert case.origin_key == (first.document_id, 0)
    state = _state([first], [case])
    # Die Frist laeuft ab dem Eingang der Einreichung, nicht ab dem Rechnungsdatum.
    assert chain.case_reference_day(state, case) == date(2026, 12, 2)
    late = _statement(date(2026, 12, 20), 3218)
    state.positions.append(late)
    assert chain.statement_candidates(state, late) == [case]


def test_eine_abrechnung_je_beleg_ergibt_sich_aus_der_reihenfolge() -> None:
    # Zwei Monatsrezepte gleichen Betrags, je eine Abrechnung kurz danach. Die
    # erste Abrechnung kann nur den ersten Beleg meinen, also die zweite den zweiten.
    august = _receipt(uuid.uuid4(), 0, date(2026, 8, 11), 1609)
    september = _receipt(uuid.uuid4(), 0, date(2026, 9, 17), 1609)
    cases = [_case(august), _case(september)]
    first = _statement(date(2026, 8, 19), 1609, reference="1")
    second = _statement(date(2026, 9, 23), 1609, reference="2")
    state = _state([august, september, first, second], cases)
    edges = _edges(state, [first, second])
    assert len(edges[second.key]) == 2  # die zweite allein waere mehrdeutig
    pairs = chain.assign(state, edges)
    assert pairs[first.key] == (cases[0].id, False)
    assert pairs[second.key] == (cases[1].id, False)


def test_derselbe_beleg_zweimal_in_einer_einreichung_geht_der_reihe_nach() -> None:
    document = uuid.uuid4()
    receipt = _receipt(document, 0, date(2026, 12, 2), 30084)
    prescription = _receipt(document, 1, date(2026, 12, 2), 30084)
    cases = [_case(receipt), _case(prescription)]
    statement = _statement(date(2026, 12, 4), 30084)
    state = _state([receipt, prescription, statement], cases)
    pairs = chain.assign(state, _edges(state, [statement]))
    assert pairs == {statement.key: (cases[0].id, True)}
    assert chain.same_receipt(state, cases[0], cases[1])


def test_zwei_gleiche_behandlungen_zwei_abrechnungen() -> None:
    sessions = [_receipt(uuid.uuid4(), 0, date(2026, 6, 4), 7500,
                         provider="Chiropraktik Life & Balance Center", kind="therapy")
                for _ in range(2)]
    cases = [_case(sessions[0], date(2026, 5, 20)), _case(sessions[1], date(2026, 5, 27))]
    statements = [_statement(date(2026, 6, 11), 7500, reference="1"),
                  _statement(date(2026, 6, 26), 7500, reference="2")]
    for statement in statements:
        statement.kind = "therapy"
    state = _state([*sessions, *statements], cases)
    pairs = chain.assign(state, _edges(state, statements))
    assert {target for target, _ in pairs.values()} == {cases[0].id, cases[1].id}
    assert all(in_order for _, in_order in pairs.values())
    # Andere Daten, andere Einreichung: gleichwertig, aber nicht derselbe Beleg.
    assert not chain.same_receipt(state, cases[0], cases[1])
    assert chain.interchangeable(state, cases[0], cases[1])


def _monthly_twins() -> tuple[list[chain.Position], list[chain.CaseInfo]]:
    """Je Monat eine Einreichung mit Quittung und Rezept desselben Kaufs."""
    december, january = uuid.uuid4(), uuid.uuid4()
    receipts = [_receipt(december, 0, date(2026, 12, 2), 30084),
                _receipt(december, 1, date(2026, 12, 2), 30084),
                _receipt(january, 0, date(2027, 1, 2), 30084),
                _receipt(january, 1, date(2027, 1, 2), 30084)]
    return receipts, [_case(receipt) for receipt in receipts]


def test_folgemonat_rutscht_nicht_auf_den_uebrigen_zwilling_des_vormonats() -> None:
    receipts, cases = _monthly_twins()
    december = _statement(date(2026, 12, 4), 30084, reference="1")
    january = _statement(date(2027, 1, 5), 30084, reference="2")
    state = _state([*receipts, december, january], cases)
    pairs = chain.assign(state, _edges(state, [december, january]))
    assert pairs[december.key][0] == cases[0].id
    assert pairs[january.key][0] == cases[2].id


def test_abgerechneter_zwilling_tritt_hinter_neue_belege_zurueck() -> None:
    receipts, cases = _monthly_twins()
    cases[0].decided = True  # Dezember ist schon abgerechnet
    january = _statement(date(2027, 1, 5), 30084, reference="2")
    state = _state([*receipts, january], cases)
    assert chain.shadowed_cases(state) == {cases[1].id}
    edges = {january.key: [case_id for case_id in _edges(state, [january])[january.key]
                           if case_id not in chain.shadowed_cases(state)]}
    assert chain.assign(state, edges)[january.key][0] == cases[2].id


def test_ein_beleg_zwei_gleiche_abrechnungen_bleibt_eine_frage() -> None:
    receipt = _receipt(uuid.uuid4(), 0, date(2026, 8, 11), 1609)
    case = _case(receipt)
    first = _statement(date(2026, 8, 15), 1609, reference="1")
    second = _statement(date(2026, 8, 19), 1609, reference="2")
    state = _state([receipt, first, second], [case])
    assert chain.assign(state, _edges(state, [first, second])) == {}


def test_gleiches_rechnungsdatum_allein_macht_noch_keinen_gleichen_beleg() -> None:
    pharmacy = _receipt(uuid.uuid4(), 0, date(2026, 6, 4), 2500, provider="Muster-Apotheke")
    doctor = _receipt(uuid.uuid4(), 0, date(2026, 6, 4), 2500, provider="Praxis Beispiel",
                      kind="other")
    same_day = date(2026, 5, 30)
    state = _state([pharmacy, doctor], [_case(pharmacy, same_day), _case(doctor, same_day)])
    left, right = state.cases.values()
    assert not chain.same_receipt(state, left, right)


def test_verschiedene_leistungserbringer_mit_gleichem_betrag_bleiben_eine_frage() -> None:
    pharmacy = _receipt(uuid.uuid4(), 0, date(2026, 6, 4), 7500, provider="Muster-Apotheke")
    other = _receipt(uuid.uuid4(), 0, date(2026, 6, 5), 7500, provider="Praxis Beispiel",
                     kind="other")
    cases = [_case(pharmacy, date(2026, 5, 2)), _case(other, date(2026, 5, 3))]
    statement = _statement(date(2026, 6, 11), 7500)
    state = _state([pharmacy, other, statement], cases)
    assert chain.assign(state, _edges(state, [statement])) == {}


def test_deutlich_anderer_betrag_kommt_nicht_in_frage() -> None:
    receipt = _receipt(uuid.uuid4(), 0, date(2026, 12, 2), 3218)
    faded = _receipt(uuid.uuid4(), 0, date(2026, 12, 2), None)
    known, unknown = _case(receipt), _case(faded)
    statement = _statement(date(2026, 12, 6), 4425)
    assert not chain.plausible(statement, known)
    assert chain.plausible(statement, unknown)
    # Ziffern vertauscht (verlesen) oder eine Mahnung mit Gebuehren eingereicht.
    assert chain.amounts_confusable(3218, 2318)
    assert chain.amounts_confusable(5000, 5500)
    assert not chain.amounts_confusable(3218, 4425)


def test_doppelt_hochgeladene_abrechnung_zaehlt_einmal() -> None:
    first = _statement(date(2026, 10, 20), 30200, reference="261015581")
    copy = _statement(date(2026, 10, 20), 30200, reference="261015581")
    other = _statement(date(2026, 10, 20), 30200, reference="261015582")
    assert chain._without_copies([first, copy, other]) == [first, other]
    # Haengt an der Kopie schon ein Vorgang, bleibt die Kopie.
    copy.case_id = uuid.uuid4()
    assert chain._without_copies([first, copy, other]) == [copy, other]


def test_einzige_position_ohne_betrag_nimmt_den_rechnungsbetrag_der_abrechnung() -> None:
    row = type("Row", (), {})()
    row.id, row.insured_person_id, row.created_at = uuid.uuid4(), PERSON, None
    row.data = {"document_type": "benefit_statement", "statement_date": "2026-01-20",
                "statement_number": "260119100", "billed_minor": 6702, "approved_minor": 0,
                "items": [{"source_index": 0, "billed_minor": None, "approved_minor": 0}]}
    [position] = chain._positions_of(row)
    assert position.billed == 6702
    assert position.approved == 0
    row.data["items"].append({"source_index": 1, "billed_minor": None, "approved_minor": 0})
    assert [p.billed for p in chain._positions_of(row)] == [None, None]
