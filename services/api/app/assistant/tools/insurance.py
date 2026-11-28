"""Thea-Werkzeuge: Versicherungen, nur lesend.

Dieselben Dienste wie api/v1/routes/insurance.py, keine zweite Rechenregel:

  insurance_policies  build_summary (GET /summary), build_tasks (GET /tasks)
                      und list_policies (GET /policies) - Kennzahlen,
                      Aufgaben und Policen in einem Werkzeug, weil jede
                      Werkzeugdefinition Platz im Kontext kleiner Modelle kostet
  insurance_policy    get_policy_detail (GET /policies/{id}), premium_history
                      (GET .../premium-history), list_notices
                      (GET .../premium-notices), list_claims der Police
  insurance_claims    list_claims (GET /claims), mit id get_claim
                      (GET /claims/{id}) - Liste und Detail in einem Werkzeug

Fristen kommen fertig gerechnet aus den Diensten (insurance_deadline_service,
Paragraph 40 und 92/111 VVG). Leitsatz der Dienste gilt auch hier: ein
angenommenes Datum (certainty 'assumed') hat keinen Countdown - days_left ist
dort null.

Gesundheitsnahe Policen (is_health_scoped) sieht nur, wer fuer die Person
freigegeben ist (RLS insurance_policies_read); Schadenfaelle auf solchen
Policen gibt es nicht (Trigger), die laufen ueber das Erstattungsmodul.
"""

from typing import Any, Final, get_args
from uuid import UUID

from fastapi import HTTPException

from app.assistant import links
from app.assistant.tools.args import (
    bool_arg,
    check_keys,
    choice_arg,
    text_arg,
    uuid_arg,
)
from app.assistant.tools.base import (
    ToolArgs,
    ToolContext,
    ToolLink,
    ToolRejected,
    ToolReply,
    ToolSpec,
    object_schema,
    plain,
    records,
    table_of,
)
from app.schemas.insurance import (
    ClaimStatus,
    InsuranceClaim,
    InsurancePolicy,
    PolicyStatus,
    SpecialTerminationWindow,
)
from app.services import (
    insurance_claim_service,
    insurance_premium_service,
    insurance_service,
)

# Ab dieser Groesse traegt eine Liste keine Einzelverweise mehr (docs/THEA.md 4.1).
LINK_ROWS_MAX: Final = 5
# Zeitraum des Beitragsverlaufs - die Voreinstellung der Route (years=5).
_HISTORY_YEARS: Final = 5

_POLICY_STATUSES: Final[tuple[str, ...]] = get_args(PolicyStatus)
_CLAIM_STATUSES: Final[tuple[str, ...]] = get_args(ClaimStatus)


def policy_title(policy: InsurancePolicy) -> str:
    if policy.label and policy.label.strip():
        return policy.label.strip()
    return f"{policy.line_label} ({policy.insurer_name})"


def policy_link(policy: InsurancePolicy) -> ToolLink:
    return links.insurance_policy(policy.id, policy_title(policy))


def claim_link(claim: InsuranceClaim) -> ToolLink:
    return links.insurance_claim(claim.id, claim.title)


def _percent(basis_points: int | None) -> float | None:
    return round(basis_points / 100, 2) if basis_points is not None else None


# ---------------------------------------------------------------- Policen


def _policy_row(policy: InsurancePolicy) -> dict[str, Any]:
    premium = policy.premium
    deadline = policy.deadline
    return {
        "id": policy.id,
        "title": policy_title(policy),
        "insurer_name": policy.insurer_name,
        "line_label": policy.line_label,
        "risk_field": policy.risk_field,
        "status": policy.status,
        "policy_number": policy.policy_number,
        "premium_kind": premium.kind,
        "premium_minor": (
            premium.contract_amount_minor
            if premium.kind == "contract"
            else premium.external_premium_minor
        ),
        "premium_frequency": (
            premium.contract_frequency if premium.kind == "contract" else premium.external_frequency
        ),
        "yearly_in_fixed_costs_minor": premium.yearly_in_fixed_costs_minor,
        "premium_payer": premium.premium_payer,
        "contract_id": premium.contract_id,
        "main_due_on": policy.main_due_on,
        "main_due_source": policy.main_due_source,
        "cancel_action_on": deadline.recommended_action_on,
        "cancel_received_by": deadline.safe_service_on,
        "term_ends_on": deadline.term_ends_on,
        "deadline_certainty": deadline.certainty,
        "days_left": deadline.days_left,
        "next_task": policy.next_task,
        "is_health_scoped": policy.is_health_scoped,
    }


async def _policies(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("status", "search", "include_ended"))
    status = choice_arg(args, "status", _POLICY_STATUSES)
    search = text_arg(args, "search")
    include_ended = bool_arg(args, "include_ended", default=False)
    overview = await insurance_service.build_summary(
        ctx.session, ctx.household_id, today=ctx.today
    )
    tasks = await insurance_service.build_tasks(ctx.session, ctx.household_id, today=ctx.today)
    policies = await insurance_service.list_policies(
        ctx.session,
        ctx.household_id,
        today=ctx.today,
        policy_status=status,
        search=search,
        include_ended=include_ended,
    )
    summary = {
        **overview.model_dump(),
        "tasks": records(tasks),
        "listed_count": len(policies),
    }
    return ToolReply(
        text=(
            "Kennzahlen und Aufgaben für alle Policen; Tabelle = Policen (gefiltert). "
            "cancel_action_on = Kündigung spätestens abschicken, cancel_received_by = "
            "spätester Zugang, term_ends_on = Vertragsende bei Kündigung. "
            "deadline_certainty assumed = angenommene Frist (ohne Countdown)."
        ),
        summary=plain(summary),
        table=table_of(records([_policy_row(item) for item in policies])),
        links=(
            tuple(policy_link(item) for item in policies)
            if len(policies) <= LINK_ROWS_MAX
            else (links.insurance_home(),)
        ),
    )


def _window(window: SpecialTerminationWindow) -> dict[str, Any]:
    return {
        "state": window.state,
        "action_on": window.recommended_action_on,
        "received_by": window.safe_service_on,
        "earliest_effect_on": window.earliest_effect_on,
        "days_left": window.days_left,
        "basis": window.basis,
    }


async def _policy(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("id",))
    policy_id = uuid_arg(args, "id", source="insurance_policies")
    try:
        detail, _etag = await insurance_service.get_policy_detail(
            ctx.session, ctx.household_id, policy_id, today=ctx.today
        )
    except HTTPException:
        raise ToolRejected(
            f"Eine Police {policy_id} gibt es nicht oder sie ist für dich nicht freigegeben. "
            "Gültige IDs liefert insurance_policies."
        ) from None
    history = await insurance_premium_service.premium_history(
        ctx.session, ctx.household_id, policy_id, today=ctx.today, years=_HISTORY_YEARS
    )
    notices = await insurance_premium_service.list_notices(
        ctx.session, ctx.household_id, policy_id, today=ctx.today
    )
    claims = await insurance_claim_service.list_claims(
        ctx.session, ctx.household_id, today=ctx.today, policy_id=policy_id
    )
    policy = detail.policy
    premium = policy.premium
    summary = {
        **_policy_row(policy),
        "line_purpose": policy.line_purpose_short,
        "tariff_name": policy.tariff_name,
        "starts_on": policy.starts_on,
        "ends_on": policy.ends_on,
        "notice_terms": {
            "anchor": policy.notice_anchor,
            "notice_period_months": policy.notice_period_months,
            "source": policy.notice_terms_source,
            "deadline_kind": policy.deadline_kind,
            "min_term_months": policy.min_term_months,
            "renewal_term_months": policy.renewal_term_months,
            "service_channel": policy.service_channel,
            "recipient_state": policy.recipient_state,
            "deadline_legal_on": policy.deadline.deadline_legal_on,
            "deadline_reason": policy.deadline.reason,
            "safe_service_holiday": policy.deadline.safe_service_holiday,
        },
        "cancelled_on": policy.cancelled_on,
        "cancellation_reason": policy.cancellation_reason,
        "dormant_until": policy.dormant_until,
        "waiting_period_days": policy.waiting_period_days,
        "sum_insured_minor": policy.sum_insured_minor,
        "deductible_minor": policy.deductible_minor,
        "claims_phone": policy.claims_phone,
        "note": policy.note,
        "contract": (
            {
                "id": premium.contract_id,
                "name": premium.contract_name,
                "amount_minor": premium.contract_amount_minor,
                "frequency": premium.contract_frequency,
            }
            if premium.contract_id
            else None
        ),
        "premium_payer_note": premium.premium_payer_note,
        "completeness_missing": detail.completeness_missing,
        "premium_yearly_first_minor": history.yearly_first_minor,
        "premium_yearly_current_minor": history.yearly_current_minor,
        "premium_increase_percent": _percent(history.total_increase_bp),
        "premium_notices": [
            {
                "id": notice.id,
                "received_on": notice.received_on,
                "effective_on": notice.effective_on,
                "old_amount_minor": notice.old_amount_minor,
                "new_amount_minor": notice.new_amount_minor,
                "frequency": notice.frequency,
                "change_percent": _percent(notice.delta_bp),
                "reason": notice.reason,
                "confirmed": notice.confirmed_at is not None,
                "acknowledged": notice.acknowledged_at is not None,
                "special_termination": _window(notice.special_termination),
            }
            for notice in notices
        ],
        "claims": [
            {
                "id": claim.id,
                "title": claim.title,
                "status": claim.status,
                "occurred_on": claim.occurred_on,
                "open_minor": claim.open_minor,
            }
            for claim in claims
        ],
    }
    steps = records(history.steps, drop=("policy_id", "notice_id"))
    policy_links: list[ToolLink] = [policy_link(policy)]
    if premium.contract_id:
        policy_links.append(links.contract(premium.contract_id, premium.contract_name))
    if len(claims) <= LINK_ROWS_MAX:
        policy_links += [claim_link(claim) for claim in claims]
    return ToolReply(
        text=(
            "Police mit Kündigungsbedingungen (notice_terms), Frist, Beitragsanpassungen "
            "samt Sonderkündigungsfenster und Schadenfällen; Tabelle = Beitragsverlauf "
            "(Stufen mit gültig ab/bis, Jahresbeitrag und Änderung)."
        ),
        summary=plain(summary),
        table=table_of(steps),
        links=links.dedupe(policy_links),
    )


# ---------------------------------------------------------------- Schadenfaelle


def _claim_row(claim: InsuranceClaim) -> dict[str, Any]:
    window = claim.special_termination
    return {
        "id": claim.id,
        "title": claim.title,
        "policy_id": claim.policy_id,
        "policy_label": claim.policy_label,
        "insurer_name": claim.insurer_name,
        "line_label": claim.line_label,
        "object_label": claim.object_label,
        "claim_number": claim.claim_number,
        "occurred_on": claim.occurred_on,
        "reported_on": claim.reported_on,
        "status": claim.status,
        "decision": claim.decision,
        "decided_on": claim.decided_on,
        "claimed_minor": claim.claimed_minor,
        "approved_minor": claim.approved_minor,
        "deductible_minor": claim.deductible_minor,
        "settled_minor": claim.settled_minor,
        "open_minor": claim.open_minor,
        "next_action": claim.next_action,
        "next_action_due": claim.next_action_due,
        "termination_state": window.state,
        "termination_basis": window.termination_basis,
        "termination_action_on": window.recommended_action_on,
        "termination_days_left": window.days_left,
        "termination_needs_anchor": window.needs_anchor,
    }


async def _claim_detail(ctx: ToolContext, claim_id: UUID) -> ToolReply:
    try:
        claim = await insurance_claim_service.get_claim(
            ctx.session, ctx.household_id, claim_id, today=ctx.today
        )
    except HTTPException:
        raise ToolRejected(
            f"Einen Schadenfall {claim_id} gibt es in diesem Haushalt nicht. Gültige IDs "
            "liefert insurance_claims."
        ) from None
    window = claim.special_termination
    suggestion = window.suggestion
    summary = {
        **_claim_row(claim),
        "location": claim.location,
        "description": claim.description,
        "police_reference": claim.police_reference,
        "reduction_reason": claim.reduction_reason,
        "paid_to_third_party": claim.paid_to_third_party,
        "special_termination": {
            "state": window.state,
            "basis": window.termination_basis,
            "law": window.law,
            "anchor_on": window.anchor_on,
            "anchor_reason": window.anchor_reason,
            "anchor_certainty": window.anchor_certainty,
            "deadline_legal_on": window.deadline_legal_on,
            "received_by": window.safe_service_on,
            "action_on": window.recommended_action_on,
            "days_left": window.days_left,
            "effect_options": window.effect_options,
            "latest_effect_on": window.latest_effect_on,
            "needs_anchor": window.needs_anchor,
            "rationale": window.rationale,
            "anchor_suggestion": (
                {
                    "negotiations_closed_on": suggestion.negotiations_closed_on,
                    "reason": suggestion.reason,
                    "certainty": suggestion.certainty,
                    "rationale": suggestion.rationale,
                }
                if suggestion
                else None
            ),
        },
        "timeline": [
            {
                "occurred_on": event.occurred_on,
                "from_status": event.from_status,
                "to_status": event.to_status,
            }
            for event in claim.events
        ],
    }
    payments = [
        {
            "booked_on": payment.booked_on,
            "direction": payment.direction,
            "kind": payment.kind,
            "amount_minor": payment.amount_minor,
            "transaction_id": payment.transaction_id,
            "payee_label": payment.transaction_payee_label,
            "note": payment.note,
        }
        for payment in claim.payments
    ]
    claim_links: list[ToolLink] = [claim_link(claim)]
    if claim.policy_id:
        claim_links.append(
            links.insurance_policy(claim.policy_id, claim.policy_label or claim.insurer_name)
        )
    return ToolReply(
        text=(
            "Schadenfall mit Sonderkündigungsrecht nach dem Versicherungsfall "
            "(special_termination; open_undetermined = Recht besteht, Ende hängt am "
            "Abschluss der Verhandlungen) und Zeitstrahl; Tabelle = Zahlungen."
        ),
        summary=plain(summary),
        table=table_of(records(payments)),
        links=links.dedupe(claim_links),
    )


async def _claims(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("id", "status", "policy_id", "include_closed"))
    if args.get("id") is not None:
        if any(args.get(key) is not None for key in ("status", "policy_id", "include_closed")):
            raise ToolRejected("Mit 'id' keine weiteren Argumente angeben.")
        return await _claim_detail(ctx, uuid_arg(args, "id", source="insurance_claims"))
    status = choice_arg(args, "status", _CLAIM_STATUSES)
    policy_id = (
        uuid_arg(args, "policy_id", source="insurance_policies")
        if args.get("policy_id") is not None
        else None
    )
    include_closed = bool_arg(args, "include_closed", default=True)
    try:
        claims = await insurance_claim_service.list_claims(
            ctx.session,
            ctx.household_id,
            today=ctx.today,
            policy_id=policy_id,
            claim_status=status,
            include_closed=include_closed,
        )
    except HTTPException:
        raise ToolRejected(
            f"Eine Police {policy_id} gibt es nicht oder sie ist für dich nicht freigegeben. "
            "Gültige IDs liefert insurance_policies."
        ) from None
    by_status: dict[str, int] = {}
    for claim in claims:
        by_status[claim.status] = by_status.get(claim.status, 0) + 1
    summary = {
        "count": len(claims),
        "by_status": by_status,
        "open_minor": sum(claim.open_minor for claim in claims),
        "settled_minor": sum(claim.settled_minor for claim in claims),
    }
    return ToolReply(
        summary=plain(summary),
        table=table_of(records([_claim_row(claim) for claim in claims])),
        links=(
            tuple(claim_link(claim) for claim in claims) if len(claims) <= LINK_ROWS_MAX else ()
        ),
    )


# ---------------------------------------------------------------- Definitionen

TOOLS: Final[tuple[ToolSpec, ...]] = (
    ToolSpec(
        name="insurance_policies",
        description=(
            "Versicherungen: Kennzahlen (Beiträge in Fixkosten, von anderen bezahlt, "
            "nächste Frist), offene Aufgaben und die Policen mit Sparte, Beitrag, "
            "Hauptfälligkeit und Kündigungsfrist. Euro. Argumente: status, search, "
            "include_ended (auch beendete)."
        ),
        parameters=object_schema(
            {
                "status": {"type": "string", "enum": list(_POLICY_STATUSES)},
                "search": {"type": "string"},
                "include_ended": {"type": "boolean"},
            }
        ),
        handler=_policies,
    ),
    ToolSpec(
        name="insurance_policy",
        description=(
            "Eine Police im Detail: Kündigungsbedingungen und -frist, verknüpfter Vertrag, "
            "Beitragsverlauf (Tabelle), Beitragsanpassungen mit Sonderkündigungsfenster "
            "(§ 40 VVG), Schadenfälle. Argument id (aus insurance_policies)."
        ),
        parameters=object_schema(
            {"id": {"type": "string", "description": "Policen-ID"}}, required=("id",)
        ),
        handler=_policy,
    ),
    ToolSpec(
        name="insurance_claims",
        description=(
            "Schadenfälle (ohne Gesundheitskosten) mit Status, Forderung, Anerkennung, "
            "Zahlungseingang, offenem Betrag, nächstem Schritt und Sonderkündigungsrecht "
            "(§ 92/§ 111 VVG). Mit id: ein Fall im Detail mit Zahlungen und Zeitstrahl. "
            "Argumente: id oder status, policy_id, include_closed (Standard true)."
        ),
        parameters=object_schema(
            {
                "id": {"type": "string", "description": "Schadenfall-ID"},
                "status": {"type": "string", "enum": list(_CLAIM_STATUSES)},
                "policy_id": {"type": "string"},
                "include_closed": {"type": "boolean"},
            }
        ),
        handler=_claims,
    ),
)


def is_live(policy: InsurancePolicy) -> bool:
    """Lebt die Police (Frist, Aufgabe, Beitrag)? Dieselbe Menge wie
    insurance_service._LIVE_STATUSES."""
    return policy.status in insurance_service._LIVE_STATUSES
