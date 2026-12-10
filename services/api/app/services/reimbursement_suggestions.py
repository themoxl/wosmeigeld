"""Was die Erstattungskette dem Menschen zeigt: Uebersicht, Vorschlaege, Patienten.

Alles hier wird beim Lesen aus dem aktuellen Stand berechnet (siehe
reimbursement_autochain.load_state) und nie gespeichert - eine Liste, die
gespeichert waere, veraltete beim naechsten Upload. Schreibende Funktionen
pruefen das Verwalten-Recht auf die Person ausdruecklich, zusaetzlich zur RLS.
"""

from __future__ import annotations

from datetime import date
from typing import Any, cast, get_args
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.reimbursements import (
    CaseChecksUpdate,
    CaseReview,
    InsuredPersonCreate,
    MatchSuggestion,
    OverviewBooking,
    OverviewCheck,
    OverviewCheckReview,
    OverviewReceipt,
    OverviewSubmission,
    PatientChoice,
    PatientChoiceResult,
    PatientHint,
    ReceiptKind,
    ReceiptStatus,
    ReimbursementOverview,
    ReimbursementSummary,
    SuggestionAccept,
    SuggestionAcceptResult,
    SuggestionCandidate,
    SuggestionFailure,
    SuggestionReject,
)
from app.services import receipt_grouping, reimbursement_service
from app.services import reimbursement_autochain as chain

# Abrechnungen kommen meist vier Tage nach dem Eingang.
_TYPICAL_DAYS = 4


async def require_manage(session: AsyncSession, person_id: UUID) -> None:
    allowed = (await session.execute(text(
        "select coalesce(health_can_manage_person(:id), false)"
    ), {"id": str(person_id)})).scalar_one()
    if not allowed:
        raise HTTPException(status_code=403, detail="health_person_manage_required")


def _money(minor: int) -> str:
    euros, cents = divmod(abs(int(minor)), 100)
    return f"{euros:,}".replace(",", ".") + f",{cents:02d} €"


def _case_label(state: chain.ChainState, case: chain.CaseInfo, provider: str) -> str:
    origin = state.position(case.origin_key) if case.origin_key else None
    if origin is not None and origin.document_type == "submission_receipt":
        page = origin.item.get("page_number")
        where = f"Seite {page} der Einreichung {origin.reference}" if page \
            else f"Einreichung {origin.reference}"
        return f"{provider} ({where})"
    return provider


def _score(state: chain.ChainState, position: chain.Position,
           case: chain.CaseInfo) -> tuple[float, list[str]]:
    score, evidence = 0.0, []
    if case.billed_known and position.billed is not None:
        if case.billed == position.billed:
            score += 0.6
            evidence.append("Rechnungsbetrag gleich")
        else:
            score += 0.1
            evidence.append(f"Betrag auf dem Beleg {_money(case.billed)}, "
                            f"abgerechnet {_money(position.billed)}"
                            + (" - vielleicht mit Mahngebühr eingereicht"
                               if 0 < case.billed - position.billed
                               <= chain.FEE_TOLERANCE_MINOR else ""))
    else:
        score += 0.3
        evidence.append("Betrag auf dem Beleg nicht gelesen")
    kind = chain.case_kind(state, case)
    if kind and position.kind and kind == position.kind:
        score += 0.15
        evidence.append("Belegart passt")
    days = chain.days_between(chain.case_reference_day(state, case), position.day)
    score += 0.25 * max(0.0, 1 - abs(days - _TYPICAL_DAYS) / chain.RECEIPT_WINDOW_DAYS)
    evidence.append(f"Abrechnung {days} Tage nach "
                    + ("dem Eingang" if case.origin_kind == "receipt" else "der Rechnung"))
    return round(min(score, 1.0), 3), evidence


async def _providers(session: AsyncSession, household_id: UUID) -> dict[UUID, str]:
    return {
        UUID(str(row.id)): str(row.provider_name)
        for row in (await session.execute(text(
            "select id, provider_name from health_expense_cases where household_id = :household_id"
        ), {"household_id": str(household_id)})).all()
    }


_RECEIPT_KINDS = frozenset(get_args(ReceiptKind))


def _kind(value: str | None) -> ReceiptKind | None:
    """Belegart aus gelesenen Daten - nur bekannte Werte, sonst keine."""
    return cast(ReceiptKind, value) if value in _RECEIPT_KINDS else None


async def with_open_work(
    session: AsyncSession, household_id: UUID, summary: ReimbursementSummary,
) -> ReimbursementSummary:
    """Zaehlt Belege in "Bitte pruefen" und offene Zuordnungen zur Kennzahl dazu.

    Sonst stuende "Alles abgeglichen" da, waehrend Belege auf dich warten.
    """
    summary.review_document_count = int((await session.execute(text(
        "select count(*) from reimbursement_documents "
        "where household_id = :household_id and processing_status = 'needs_review'"
    ), {"household_id": str(household_id)})).scalar_one())
    summary.suggestion_count = len(await suggestions(session, household_id))
    return summary


async def suggestions(session: AsyncSession, household_id: UUID) -> list[MatchSuggestion]:
    state = await chain.load_state(session, household_id)
    return await _suggestions(session, state)


async def _suggestions(session: AsyncSession, state: chain.ChainState) -> list[MatchSuggestion]:
    providers = await _providers(session, state.household_id)
    result: list[MatchSuggestion] = []
    for position in state.positions:
        if position.document_type != "benefit_statement":
            continue
        movable = position.case_id is not None and chain._movable(state, position)
        if position.case_id is not None and not movable:
            continue
        # Ein deutlich anderer, gelesener Betrag ist keine Frage wert: dann
        # gehoert die Position zu einem Beleg, der hier fehlt, und die Kette
        # legt einen Vorgang aus ihr an. Kann sie das nicht (zurueckgenommen,
        # Bescheid ohne Betrag), bleibt sie eine Frage - verschwinden darf sie nicht.
        every = chain.statement_candidates(state, position)
        candidates = [case for case in every if chain.plausible(position, case)]
        own_case = movable or (
            not state.rejected("case", position.key)
            and position.billed is not None and position.approved is not None)
        if not candidates and not own_case:
            candidates = every
        if movable:
            # Steht die Position schon in ihrem eigenen Vorgang, lohnt die Frage
            # nur bei einem Beleg mit gleichem oder ungelesenem Betrag.
            candidates = [case for case in candidates
                          if not case.billed_known or case.billed == position.billed]
        # Gibt es Belege mit genau diesem Betrag, sind Belege mit einem anderen,
        # gelesenen Betrag keine Frage wert; ungelesene bleiben Kandidaten.
        exact = [case for case in candidates
                 if case.billed_known and case.billed == position.billed]
        if exact:
            candidates = exact + [case for case in candidates if not case.billed_known]
        if not candidates:
            continue
        scored = []
        for case in candidates:
            score, evidence = _score(state, position, case)
            origin = state.position(case.origin_key) if case.origin_key else None
            scored.append(SuggestionCandidate(
                case_id=case.id,
                label=_case_label(state, case, providers.get(case.id, "Vorgang")),
                day=chain.case_reference_day(state, case),
                billed_minor=case.billed if case.billed_known else None,
                receipt_kind=_kind(chain.case_kind(state, case)),
                submission_reference=origin.reference if origin is not None
                and origin.document_type == "submission_receipt" else None,
                page_number=origin.item.get("page_number") if origin is not None else None,
                score=score, evidence=evidence,
            ))
        scored.sort(key=lambda candidate: -candidate.score)
        result.append(MatchSuggestion(
            kind="link", document_id=position.document_id, item_index=position.item_index,
            person_id=position.person_id, statement_number=position.reference,
            statement_date=position.day, billed_minor=position.billed,
            approved_minor=position.approved, receipt_kind=_kind(position.kind),
            patient_name=position.patient,
            current_case_id=position.case_id if movable else None, candidates=scored,
        ))
    for payout in chain.payouts(state):
        rows = await chain.bank_candidates(session, state, payout)
        if not rows:
            continue
        person_id = next(p.person_id for p in state.positions
                         if p.document_id == payout.document_id)
        result.append(MatchSuggestion(
            kind="bank", document_id=payout.document_id, item_index=-1, person_id=person_id,
            statement_number=next((p.reference for p in state.positions
                                   if p.document_id == payout.document_id), None),
            statement_date=payout.day, approved_minor=payout.amount,
            candidates=sorted((
                SuggestionCandidate(
                    transaction_id=UUID(str(row.id)),
                    label=str(row.payee_label or row.note or "Gutschrift"),
                    day=row.booked_date, amount_minor=int(row.amount_minor),
                    score=round(0.7 + (0.2 if chain.payer_named(payout, row) else 0.0)
                                - 0.01 * chain.days_between(payout.day, row.booked_date), 3),
                    evidence=["Auszahlungsbetrag gleich",
                              f"gebucht {chain.days_between(payout.day, row.booked_date)} "
                              "Tage nach der Abrechnung"]
                    + (["Kostenträger im Buchungstext"]
                       if chain.payer_named(payout, row) else []),
                ) for row in rows), key=lambda candidate: -candidate.score),
        ))
    result.sort(key=lambda item: (item.statement_date, str(item.document_id), item.item_index))
    return result


async def accept(
    session: AsyncSession, household_id: UUID, user_id: UUID, payload: SuggestionAccept
) -> SuggestionAcceptResult:
    """Nimmt Vorschlaege an - einen oder alle. Was scheitert, bleibt offen und wird genannt."""
    state = await chain.load_state(session, household_id)
    accepted, failed = 0, []
    for decision in payload.decisions:
        try:
            async with session.begin_nested():
                if decision.kind == "link":
                    position = state.position((decision.document_id, decision.item_index))
                    case = state.cases.get(decision.case_id) if decision.case_id else None
                    if position is None or position.document_type != "benefit_statement":
                        raise HTTPException(status_code=404, detail="statement_item_not_found")
                    if case is None or not case.is_open or case.origin_kind == "statement":
                        raise HTTPException(status_code=409, detail="case_not_open")
                    await require_manage(session, position.person_id)
                    await require_manage(session, case.person_id)
                    await chain.decide(session, state, position, case.id, source="user",
                                       evidence="Von dir bestätigt", user_id=user_id)
                else:
                    payout = next((p for p in chain.payouts(state)
                                   if p.document_id == decision.document_id), None)
                    if payout is None or decision.transaction_id is None:
                        raise HTTPException(status_code=404, detail="payout_not_open")
                    rows = await chain.bank_candidates(session, state, payout)
                    if all(UUID(str(row.id)) != decision.transaction_id for row in rows):
                        raise HTTPException(status_code=409, detail="transaction_not_candidate")
                    for case_id, _amount in payout.shares:
                        await require_manage(session, state.cases[case_id].person_id)
                    await chain.allocate(session, state, payout, decision.transaction_id,
                                         source="manual", user_id=user_id, evidence={
                                             "document_id": str(payout.document_id),
                                             "reason": "Von dir bestätigt"})
            accepted += 1
        except (HTTPException, IntegrityError) as exc:
            failed.append(SuggestionFailure(
                decision=decision, detail=str(getattr(exc, "detail", "conflict"))))
    return SuggestionAcceptResult(accepted=accepted, failed=failed)


async def reject(
    session: AsyncSession, household_id: UUID, user_id: UUID, payload: SuggestionReject
) -> None:
    """Passt nicht: die Kette schlaegt dieses Paar nicht wieder vor.

    "Gehoert zu keinem" lehnt alle heutigen Kandidaten ab; hat die Position
    dann keinen mehr, legt der naechste Lauf einen Vorgang aus der Abrechnung an.
    """
    state = await chain.load_state(session, household_id)
    key = (payload.document_id, payload.item_index)
    person_id = await chain._document_person(session, household_id, payload.document_id)
    await require_manage(session, person_id)
    if payload.kind == "link":
        position = state.position(key)
        if position is None:
            raise HTTPException(status_code=404, detail="statement_item_not_found")
        targets: list[UUID | None] = (
            [case.id for case in chain.statement_candidates(state, position)]
            if payload.none_of_them else [payload.case_id]
        )
        for case_id in targets:
            await chain._reject(session, household_id, person_id, "link", payload.document_id,
                                payload.item_index, case_id=case_id, user_id=user_id)
        return
    payout = next((p for p in chain.payouts(state) if p.document_id == payload.document_id),
                  None)
    if payout is None:
        raise HTTPException(status_code=404, detail="payout_not_open")
    transactions: list[UUID | None] = (
        [UUID(str(row.id)) for row in await chain.bank_candidates(session, state, payout)]
        if payload.none_of_them else [payload.transaction_id]
    )
    for transaction_id in transactions:
        await chain._reject(session, household_id, person_id, "bank", payload.document_id, -1,
                            transaction_id=transaction_id, user_id=user_id)


async def revert(
    session: AsyncSession, household_id: UUID, user_id: UUID, *,
    case_id: UUID | None, document_id: UUID | None, item_index: int | None,
    allocation_id: UUID | None,
) -> None:
    if case_id is not None:
        case = await reimbursement_service.get_case(session, household_id, case_id)
        await require_manage(session, case.person_id)
        await chain.revert_case(session, household_id, case_id, user_id)
    elif document_id is not None:
        await require_manage(session, await chain._document_person(
            session, household_id, document_id))
        await chain.revert_link(session, household_id, document_id,
                                -1 if item_index is None else item_index, user_id)
    elif allocation_id is not None:
        row = (await session.execute(text(
            "select insured_person_id from health_transaction_allocations "
            "where household_id = :household_id and id = :id"
        ), {"household_id": str(household_id), "id": str(allocation_id)})).first()
        if row is None:
            raise HTTPException(status_code=404, detail="transaction_allocation_not_found")
        await require_manage(session, UUID(str(row.insured_person_id)))
        await chain.revert_allocation(session, household_id, allocation_id, user_id)


# --- Uebersicht -------------------------------------------------------------------


async def _case_rows(session: AsyncSession, household_id: UUID) -> dict[UUID, Any]:
    return {
        row.id: row
        for row in await reimbursement_service.list_cases(session, household_id)
    }


def _receipt_status(
    case: Any, decided: bool, open_match: bool, duplicate: bool,
) -> ReceiptStatus:
    if not decided:
        if open_match:
            return "open_match"
        return "duplicate" if duplicate else "waiting"
    if case.expected_minor == 0:
        if duplicate:
            return "duplicate"
        return "own_share" if case.deductible_minor > 0 else "not_covered"
    if case.reimbursed_minor >= case.expected_minor:
        return "paid_out"
    return "reimbursed"


async def overview(session: AsyncSession, household_id: UUID, year: int) -> ReimbursementOverview:
    state = await chain.load_state(session, household_id)
    cases = await _case_rows(session, household_id)
    open_suggestions = await _suggestions(session, state)
    in_question = {candidate.case_id for item in open_suggestions if item.kind == "link"
                   for candidate in item.candidates}
    evidence = {
        (UUID(str(row.document_id)), int(row.item_index)): (row.source, row.evidence)
        for row in (await session.execute(text(
            "select document_id, item_index, source, evidence from reimbursement_document_links "
            "where household_id = :household_id"
        ), {"household_id": str(household_id)})).all()
    }
    statement_of: dict[UUID, chain.Position] = {
        position.case_id: position for position in state.positions
        if position.document_type == "benefit_statement" and position.case_id is not None
    }
    bookings = await _bookings(session, household_id)
    photo_info = await _photo_info(session, household_id)
    today = date.today()
    # Doppelt eingereicht: die Kasse rechnet einen Beleg gar nicht ab, und
    # derselben Person ist derselbe Betrag bei einem anderen Vorgang schon
    # abgerechnet - erstattet oder als Selbstbehalt angenommen.
    accepted_by_amount: dict[tuple[Any, str, int], set[UUID]] = {}
    for case_id, case in cases.items():
        info = state.cases.get(case_id)
        if info is not None and info.decided \
                and (case.expected_minor > 0 or case.deductible_minor > 0):
            accepted_by_amount.setdefault(
                (case.person_id, case.currency, case.billed_minor), set()).add(case_id)

    def duplicate_of_paid(case: Any) -> bool:
        if case.billed_minor <= 0 or case.noncovered_minor < case.billed_minor:
            return False
        return bool(accepted_by_amount.get(
            (case.person_id, case.currency, case.billed_minor), set()) - {case.id})

    # Noch ohne Bescheid, aber derselbe Beleg (gleiche Einreichung oder gleiches
    # Rechnungsdatum, gleicher Betrag) ist schon abgerechnet und von der Kasse
    # angenommen (erstattet oder Selbstbehalt): doppelt da.
    decided_by_amount: dict[tuple[UUID, int], list[chain.CaseInfo]] = {}
    for info in state.cases.values():
        row = cases.get(info.id)
        if info.decided and info.billed_known and row is not None \
                and (row.expected_minor > 0 or row.deductible_minor > 0):
            decided_by_amount.setdefault((info.person_id, info.billed), []).append(info)

    def twin_decided(info: chain.CaseInfo) -> bool:
        if not info.billed_known:
            return False
        return any(other.id != info.id and chain.same_receipt(state, info, other)
                   for other in decided_by_amount.get((info.person_id, info.billed), []))

    def receipt(case_id: UUID | None, **known: Any) -> OverviewReceipt:
        since: date = known.pop("since", today)
        case = cases.get(case_id) if case_id else None
        info = state.cases.get(case_id) if case_id else None
        if case is None or info is None:
            return OverviewReceipt(status="no_case", **known)
        statement = statement_of.get(case.id)
        link = evidence.get(statement.key) if statement is not None else None
        decided = info.decided
        return OverviewReceipt(
            case_id=case_id,
            billed_minor=case.billed_minor if case.billed_source != "unknown" else None,
            approved_minor=case.expected_minor if decided else 0,
            received_minor=case.reimbursed_minor,
            deductible_minor=case.deductible_minor if decided else 0,
            noncovered_minor=case.noncovered_minor if decided else 0,
            status=_receipt_status(case, decided, case_id in in_question,
                                   duplicate_of_paid(case) if decided else twin_decided(info)),
            waiting_days=None if decided else max((today - since).days, 0),
            automatic=info.auto_managed or bool(link and link[0] == "auto"),
            evidence=link[1] if link else None,
            statement_number=statement.reference if statement is not None else None,
            statement_document_id=statement.document_id if statement is not None else None,
            statement_item_index=statement.item_index if statement is not None else None,
            statement_date=statement.day if statement is not None else None,
            statement_billed_minor=statement.billed if statement is not None else None,
            bookings=bookings.get(case.id, []),
            patient_name=case.patient_name,
            reviewed_at=case.reviewed_at,
            review_note=case.review_note,
            **known,
        )

    submissions: dict[UUID, OverviewSubmission] = {}
    seen_cases: set[UUID] = set()
    for position in state.positions:
        if position.document_type != "submission_receipt" or position.day.year != year:
            continue
        info_of = photo_info.get(position.document_id, {})
        group = submissions.setdefault(position.document_id, OverviewSubmission(
            document_id=position.document_id, reference=position.reference,
            submitted_on=position.day, receipts=[],
            photo_pages=info_of.get("pages", []),
            regroupable=bool(info_of.get("pages")),
            grouped_by_hand=bool(info_of.get("by_hand"))))
        number = (position.list_index or 0) + 1
        case = cases.get(position.case_id) if position.case_id else None
        label = case.provider_name if case is not None else f"Beleg {number}"
        group.receipts.append(receipt(
            position.case_id, document_id=position.document_id,
            item_index=position.item_index, page_number=position.item.get("page_number"),
            pages=_pages(position.item), read_billed_minor=position.billed,
            grouping=info_of.get("reasons", {}).get(tuple(_pages(position.item)), []),
            label=label, receipt_kind=_kind(position.kind), since=position.day,
            submitted_on=position.day, submission_reference=position.reference,
        ))
        if position.case_id:
            seen_cases.add(position.case_id)
    without = OverviewSubmission(receipts=[])
    for case_id, case in cases.items():
        info = state.cases.get(case_id)
        if case_id in seen_cases or case.invoice_date.year != year or info is None:
            continue
        statement = statement_of.get(case_id)
        without.receipts.append(receipt(
            case_id, label=case.provider_name,
            receipt_kind=statement.kind if statement is not None else None,
            since=case.invoice_date,
        ))
    groups = sorted(submissions.values(), key=lambda group: group.submitted_on or today,
                    reverse=True)
    if without.receipts:
        groups.append(without)

    reviews = await _check_reviews(session, household_id)
    for group in groups:
        for item in group.receipts:
            item.checks = _checks(item, has_receipt=group.document_id is not None,
                                  reviews=reviews.get(item.case_id, {}) if item.case_id else {})

    totals = ReimbursementOverview(year=year)
    for group in groups:
        for item in group.receipts:
            if item.status == "duplicate":
                # Der Beleg zaehlt schon beim anderen Vorgang: hier in keiner Summe.
                totals.duplicate_count += 1
                totals.duplicate_minor += item.billed_minor or 0
                continue
            group.billed_minor += item.billed_minor or 0
            group.approved_minor += item.approved_minor
            group.received_minor += item.received_minor
            if item.status == "no_case":
                continue
            totals.approved_minor += item.approved_minor
            totals.received_minor += item.received_minor
            totals.in_transit_minor += max(item.approved_minor - item.received_minor, 0)
            if item.billed_minor is None:
                totals.unknown_amount_count += 1
                continue
            totals.submitted_minor += item.billed_minor
            if item.status in {"waiting", "open_match"}:
                totals.pending_minor += item.billed_minor
            else:
                totals.own_share_minor += max(item.billed_minor - item.approved_minor, 0)
                totals.deductible_minor += item.deductible_minor
    totals.open_minor = totals.pending_minor + totals.in_transit_minor
    counts = (await session.execute(text(
        "select count(*) filter (where processing_status = 'needs_review') as review, "
        "count(*) filter (where processing_status in ('queued', 'processing')) as processing "
        "from reimbursement_documents where household_id = :household_id"
    ), {"household_id": str(household_id)})).one()
    totals.review_count = int(counts.review)
    totals.processing_count = int(counts.processing)
    totals.suggestion_count = len(open_suggestions)
    totals.submissions = groups
    totals.patient_hints = patient_hints(state)
    return totals


def _check(key: Any, status: Any, signature: str, detail: str,
           expected: int | None = None, actual: int | None = None,
           review: Any = None) -> OverviewCheck:
    lapsed = review is not None and review.signature != signature
    return OverviewCheck(
        key=key, status=status, expected_minor=expected, actual_minor=actual, detail=detail,
        signature=signature,
        review=OverviewCheckReview(verdict=review.verdict, note=review.note,
                                   reviewed_at=review.reviewed_at, lapsed=lapsed)
        if review is not None else None,
    )


def _receipt_check(item: OverviewReceipt, has_receipt: bool, review: Any) -> OverviewCheck:
    """Beleg = Abrechnung: Betrag laut Belegfotos gegen den Rechnungsbetrag der Abrechnung."""
    read, stated = item.read_billed_minor, item.statement_billed_minor
    signature = f"rs:{read}:{stated}:{item.statement_document_id}:{item.statement_item_index}"
    key = "receipt_statement"
    if not has_receipt:
        return _check(key, "missing", signature, "Kein Beleg aus einer Einreichung.",
                      None, stated, review)
    if item.statement_document_id is None:
        return _check(key, "open", signature, "Noch keine Leistungsabrechnung.",
                      read, None, review)
    if read is None:
        return _check(key, "unreadable", signature, "Betrag auf den Belegfotos nicht lesbar.",
                      None, stated, review)
    if stated is None:
        return _check(key, "unreadable", signature,
                      "Rechnungsbetrag in der Abrechnung nicht lesbar.", read, None, review)
    if read == stated:
        return _check(key, "passed", signature,
                      f"Beleg {_money(read)} = Abrechnung {_money(stated)}", read, stated, review)
    return _check(key, "deviation", signature,
                  f"Beleg {_money(read)}, Abrechnung {_money(stated)}", read, stated, review)


def _covered_check(item: OverviewReceipt, decided: bool, review: Any) -> OverviewCheck:
    """Voll uebernommen: erstattungsfaehig (Erstattung plus Selbstbehalt) = angefragt."""
    billed = item.billed_minor
    covered = item.approved_minor + item.deductible_minor
    signature = (f"cv:{billed}:{item.approved_minor}:{item.deductible_minor}:"
                 f"{item.noncovered_minor}")
    key = "covered"
    if not decided:
        return _check(key, "open", signature, "Noch keine Leistungsabrechnung.", review=review)
    if item.status == "duplicate":
        return _check(key, "na", signature, "Doppelt eingereicht, nicht abgerechnet.",
                      review=review)
    if billed is None:
        return _check(key, "unreadable", signature, "Angefragter Betrag unbekannt.",
                      None, covered, review)
    if covered >= billed:
        detail = (f"Voll übernommen, davon {_money(item.deductible_minor)} Selbstbehalt"
                  if item.deductible_minor else "Voll übernommen.")
        return _check(key, "passed", signature, detail, billed, covered, review)
    if covered == 0:
        return _check(key, "deviation", signature, "Nicht erstattet.", billed, covered, review)
    return _check(key, "deviation", signature, f"Gekürzt um {_money(billed - covered)}",
                  billed, covered, review)


def _bank_check(item: OverviewReceipt, decided: bool, review: Any) -> OverviewCheck:
    """Konto = Erstattung: was auf dem Konto ankam, gegen die Erstattung laut Abrechnung."""
    booked = sorted(str(booking.transaction_id) for booking in item.bookings)
    signature = f"bk:{item.approved_minor}:{item.received_minor}:{','.join(booked)}"
    key = "bank"
    if not decided:
        return _check(key, "open", signature, "Erst nach der Abrechnung.", review=review)
    if item.status == "duplicate" or item.approved_minor == 0:
        return _check(key, "na", signature, "Nichts zu erstatten.", review=review)
    if item.received_minor == 0 and not item.bookings:
        return _check(key, "missing", signature, "Noch kein Eingang auf dem Konto.",
                      item.approved_minor, None, review)
    if item.received_minor == item.approved_minor:
        dates = ", ".join(booking.booked_on.strftime("%d.%m.%Y") for booking in item.bookings)
        where = f" am {dates}" if dates else ", ohne zugeordnete Buchung"
        return _check(key, "passed", signature, f"Eingang {_money(item.received_minor)}{where}",
                      item.approved_minor, item.received_minor, review)
    return _check(key, "deviation", signature,
                  f"Erstattet {_money(item.approved_minor)}, "
                  f"auf dem Konto {_money(item.received_minor)}",
                  item.approved_minor, item.received_minor, review)


def _checks(item: OverviewReceipt, *, has_receipt: bool, reviews: dict[str, Any]
            ) -> list[OverviewCheck]:
    """Die drei Pruefpunkte einer Zeile nach festen Regeln, dazu dein Urteil.

    Die Regel sagt, was die Werte ergeben; geurteilt wird von Hand. "offen" heisst:
    noch nichts zu pruefen (Abrechnung fehlt), "fehlt": ein Nachweis, der da sein
    muesste, ist nicht da - beides ist nie 0.
    """
    if item.status == "no_case":
        return [_check(key, "na", "", "Noch kein Vorgang.")
                for key in ("receipt_statement", "covered", "bank")]
    decided = item.status not in {"waiting", "open_match"}
    return [
        _receipt_check(item, has_receipt, reviews.get("receipt_statement")),
        _covered_check(item, decided, reviews.get("covered")),
        _bank_check(item, decided, reviews.get("bank")),
    ]


async def _check_reviews(session: AsyncSession, household_id: UUID) -> dict[UUID, dict[str, Any]]:
    rows = (await session.execute(text(
        "select case_id, check_key, verdict, note, signature, reviewed_at "
        "from reimbursement_check_reviews where household_id = :household_id"
    ), {"household_id": str(household_id)})).all()
    found: dict[UUID, dict[str, Any]] = {}
    for row in rows:
        found.setdefault(UUID(str(row.case_id)), {})[str(row.check_key)] = row
    return found


async def set_check_reviews(
    session: AsyncSession, household_id: UUID, user_id: UUID, case_id: UUID,
    payload: CaseChecksUpdate,
) -> None:
    """Urteile je Pruefpunkt speichern oder zuruecknehmen; auf Wunsch den Fall abhaken.

    Die Signatur ist die der Werte, die beurteilt wurden: aendern sie sich spaeter,
    zeigt die Matrix das Urteil als entfallen.
    """
    case = await reimbursement_service.get_case(session, household_id, case_id)
    await require_manage(session, case.person_id)
    for review in payload.reviews:
        if review.verdict is None:
            await session.execute(text(
                "delete from reimbursement_check_reviews where household_id = :household_id "
                "and case_id = :case_id and check_key = :key"
            ), {"household_id": str(household_id), "case_id": str(case_id), "key": review.key})
            continue
        note = (review.note or "").strip() or None
        if review.verdict == "finding" and note is None:
            raise HTTPException(status_code=422, detail="check_finding_note_required")
        await session.execute(text(
            "insert into reimbursement_check_reviews (household_id, case_id, insured_person_id, "
            "check_key, verdict, note, rule_status, signature, reviewed_by) values "
            "(:household_id, :case_id, :person_id, :key, :verdict, :note, :status, :signature, "
            ":user_id) on conflict (household_id, case_id, check_key) do update set "
            "verdict = excluded.verdict, note = excluded.note, rule_status = "
            "excluded.rule_status, signature = excluded.signature, reviewed_by = "
            "excluded.reviewed_by, reviewed_at = now()"
        ), {"household_id": str(household_id), "case_id": str(case_id),
            "person_id": str(case.person_id), "key": review.key, "verdict": review.verdict,
            "note": note, "status": review.rule_status or "unbekannt",
            "signature": review.signature,
            "user_id": str(user_id)})
    if payload.close_case:
        await reimbursement_service.set_review(
            session, household_id, case_id, user_id,
            CaseReview(checked=True, note=case.review_note))


def _pages(item: dict[str, Any]) -> list[int]:
    """Die Seiten eines Belegs; aeltere Lesungen kennen nur die erste."""
    pages = item.get("pages")
    if isinstance(pages, list) and pages:
        return sorted({page for page in pages if isinstance(page, int)})
    page = item.get("page_number")
    return [page] if isinstance(page, int) else []


async def _photo_info(session: AsyncSession, household_id: UUID) -> dict[UUID, dict[str, Any]]:
    """Je Einreichung: Seiten der gelesenen Fotos, Gruende der Zusammenfassung, von Hand?"""
    rows = (await session.execute(text(
        "select distinct on (e.document_id) e.document_id, e.confirmation_source, "
        "e.field_evidence->'_receipt_photos' as photos, "
        "e.field_evidence->'_receipt_groups' as groups "
        "from document_extractions e "
        "join reimbursement_documents d on d.id = e.document_id "
        "where e.household_id = :household_id and e.confirmed_at is not null "
        "and d.document_type = 'submission_receipt' "
        "order by e.document_id, e.created_at desc"
    ), {"household_id": str(household_id)})).all()
    found: dict[UUID, dict[str, Any]] = {}
    for row in rows:
        photos = row.photos if isinstance(row.photos, list) else []
        reasons: dict[tuple[int, ...], list[str]] = {}
        for note in row.groups if isinstance(row.groups, list) else []:
            if isinstance(note, dict) and isinstance(note.get("pages"), list):
                reasons[tuple(sorted(page for page in note["pages"] if isinstance(page, int)))] = [
                    str(reason) for reason in note.get("reasons") or []]
        found[UUID(str(row.document_id))] = {
            "pages": sorted({page for item in photos if isinstance(item, dict)
                             for page in (item.get("pages") or [item.get("page_number")])
                             if isinstance(page, int)}),
            "reasons": reasons,
            "by_hand": row.confirmation_source == "user"
            and any(receipt_grouping.MANUAL_REASON in values for values in reasons.values()),
        }
    return found


async def _bookings(
    session: AsyncSession, household_id: UUID
) -> dict[UUID, list[OverviewBooking]]:
    """Die Kontoeingaenge je Vorgang, aelteste zuerst."""
    rows = (await session.execute(text(
        "select a.case_id, a.transaction_id, t.booked_date, a.amount_minor, t.payee_label "
        "from health_transaction_allocations a "
        "join transactions t on t.id = a.transaction_id "
        "where a.household_id = :household_id and a.allocation_type = 'reimbursement' "
        "order by t.booked_date, a.created_at"
    ), {"household_id": str(household_id)})).all()
    found: dict[UUID, list[OverviewBooking]] = {}
    for row in rows:
        found.setdefault(UUID(str(row.case_id)), []).append(OverviewBooking(
            transaction_id=row.transaction_id, booked_on=row.booked_date,
            amount_minor=int(row.amount_minor), payee=row.payee_label))
    return found


def patient_hints(state: chain.ChainState) -> list[PatientHint]:
    """Personen, deren Abrechnungen weitere Patienten nennen und die noch nicht gewaehlt haben."""
    hints = []
    for person_id, person in state.persons.items():
        if person.get("patients_kept") is not None:
            continue
        names: dict[str, str] = {}
        for position in state.positions:
            if position.person_id != person_id or not position.patient \
                    or position.document_type != "benefit_statement":
                continue
            patient = chain.other_patient(state, person_id, position.patient)
            if patient is None:
                continue
            names.setdefault(patient.casefold(), patient)
        if names:
            hints.append(PatientHint(person_id=person_id,
                                     person_name=str(person.get("display_name")),
                                     patients=sorted(names.values())))
    return hints


async def choose_patients(
    session: AsyncSession, household_id: UUID, user_id: UUID, person_id: UUID,
    payload: PatientChoice,
) -> PatientChoiceResult:
    """Die Antwort auf die Patientenkarte.

    keep: alles bleibt bei dieser Person, die Karte verschwindet. split: je
    Patient eine eigene Person (der Klickende verwaltet sie); die automatisch
    angelegten, unveraenderten Vorgaenge dieser Patienten werden zurueckgenommen
    und entstehen beim naechsten Lauf bei der neuen Person. Verschoben wird
    nichts - die Fremdschluessel haengen an der Person.
    """
    await require_manage(session, person_id)
    result = PatientChoiceResult()
    if payload.mode == "split":
        state = await chain.load_state(session, household_id)
        hint = next((hint for hint in patient_hints(state) if hint.person_id == person_id), None)
        # Eigene Personen nur fuer Namen, die sicher jemand anderes sind: bei
        # einem zu kurzen Anzeigenamen koennte sonst die Person sich selbst
        # noch einmal bekommen.
        owner_name = state.persons.get(person_id, {}).get("display_name")
        others = [name for name in (hint.patients if hint else [])
                  if reimbursement_service._person_name_match(name, owner_name) is False]
        hint = hint.model_copy(update={"patients": others}) if hint else None
        for name in hint.patients if hint else []:
            existing = [other for other_id, other in state.persons.items()
                        if reimbursement_service._person_name_match(
                            name, other.get("display_name")) is True]
            if not existing:
                created = await reimbursement_service.create_person(
                    session, household_id, user_id,
                    InsuredPersonCreate(display_name=name[:120]))  # fest: Spaltenlaenge
                result.created_person_ids.append(created.id)
        for case in list(state.cases.values()):
            if case.person_id != person_id or not case.removable or case.origin_key is None:
                continue
            origin = state.position(case.origin_key)
            patient = case.patient_name or (origin.patient if origin else None)
            if patient and hint and any(
                reimbursement_service._person_name_match(patient, name) is True
                for name in hint.patients
            ):
                await chain.delete_case(session, household_id, case.id)
                result.reverted_cases += 1
    await session.execute(text(
        "update health_insured_persons set patients_kept = :kept, updated_at = now() "
        "where household_id = :household_id and id = :id"
    ), {"kept": payload.mode == "keep", "household_id": str(household_id),
        "id": str(person_id)})
    return result
