"""Thea-Werkzeug `deadlines`: Fristen und Termine im Fenster, nur lesend.

Der Code rechnet und sortiert, das Modell liest vor. Jede Quelle nimmt die
Rechnung des zustaendigen Dienstes - kein zweiter Fristenrechner:

  contract_cancellation      contract_service.compute_term_deadline (wie
                             /fixkosten und contract_summary), nur befristete
                             Vertraege ('fixed_term')
  contract_ends              eingetragenes Vertragsende (ends_on)
  insurance_cancellation     PolicyDeadline aus insurance_service (Handlungs-
                             datum recommended_action_on); 'assumed' ohne
                             Countdown wie in der Versicherungsansicht
  insurance_dormant_ends     Ende einer Ruhendstellung (Nachtlauf Schritt 7)
  insurance_task             Aufgaben aus build_tasks mit Datum
  premium_special_termination Sonderkuendigungsfenster nach Beitragserhoehung
                             (insurance_premium_service, Paragraph 40 VVG),
                             nur unquittierte - wie der Nachtlauf (Schritt 2a)
  claim_special_termination  Sonderkuendigung nach dem Schadenfall
                             (Paragraph 92/111 VVG, state 'open_until')
  claim_next_action          vorgemerkter naechster Schritt eines Schadenfalls
  claim_awaiting_response    gemeldet, seit 30 Tagen ohne Rueckmeldung
                             (Nachtlauf Schritt 5)
  reimbursement_next_action  naechster Schritt eines Erstattungsfalls
  invoice_payment_due        Zahlungsziel einer noch nicht bezahlten Rechnung
  reimbursement_decision_overdue  eingereicht, nach DECISION_WAIT_DAYS noch
                             kein Bescheid (reimbursement_chain_service)
  document_reminder          ausdruecklich bestaetigte/manuelle DMS-Erinnerung

Erinnerungen (naechster Schritt, Zahlungsziel, Wartezeit) erscheinen auch
ueberfaellig - sie sind offen, bis jemand handelt. Rechtliche Fristen nur ab
heute; eine verstrichene Kuendigungsfrist rollt der Rechner ohnehin weiter.

Eine Police mit berechenbarer Frist ersetzt die Kuendigungsfrist ihres
verknuepften Vertrags: zwei Rechner ergaeben sonst zwei Termine fuer dieselbe
Kuendigung (siehe contract_service.compute_term_deadline).
"""

from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any, Final
from uuid import UUID

from app.assistant import links
from app.assistant.text import defuse
from app.assistant.tools import insurance as insurance_tools
from app.assistant.tools import reimbursements as reimbursement_tools
from app.assistant.tools.args import check_keys, int_arg
from app.assistant.tools.base import (
    ToolArgs,
    ToolContext,
    ToolLink,
    ToolReply,
    ToolSpec,
    object_schema,
    plain,
    records,
    table_of,
)
from app.services import (
    contract_service,
    document_reminder_service,
    insurance_claim_service,
    insurance_premium_service,
    insurance_service,
    reimbursement_chain_service,
    reimbursement_service,
)

DEFAULT_DAYS: Final = 60
MAX_DAYS: Final = 365
# Schweigefrist eines gemeldeten Schadenfalls - derselbe Wert wie
# worker/insurance/scan.py `_CLAIM_SILENCE_DAYS` (ein Test haelt beide
# gleich).
CLAIM_SILENCE_DAYS: Final = 30
# Statusweg wie die Abfrage des Nachtlaufs (Schritt 5).
_CLAIM_AWAITING: Final = frozenset({"reported", "in_review", "info_requested"})
_CLAIM_CLOSED: Final = frozenset({"paid", "closed", "withdrawn"})
_UNPAID: Final = frozenset({"unknown", "unpaid", "partial"})
# Wie contract_service: gekuendigte laufen bis ends_on weiter.
_CONTRACT_STATUSES: Final = ["active", "paused", "cancelled"]


@dataclass
class _Row:
    kind: str
    title: str
    due_on: date
    days_left: int | None
    detail: str | None
    object_type: str
    object_id: UUID
    link: ToolLink
    certainty: str | None = None

    def record(self) -> dict[str, Any]:
        return {
            "due_on": self.due_on,
            "days_left": self.days_left,
            "kind": self.kind,
            "title": self.title,
            "certainty": self.certainty,
            "detail": self.detail,
            "object_type": self.object_type,
            "object_id": self.object_id,
        }


def _german(day: date | None) -> str:
    return f"{day:%d.%m.%Y}" if day else "unbekannt"


async def _insurance_rows(
    ctx: ToolContext, horizon: date, rows: list[_Row], undated: dict[str, int]
) -> tuple[set[UUID], set[UUID]]:
    """Policen, Beitragsanpassungen, Aufgaben. Liefert die laufenden Policen
    und die Vertraege, deren Kuendigungsfrist eine Police traegt."""
    today = ctx.today
    policies = await insurance_service.list_policies(ctx.session, ctx.household_id, today=today)
    covered: set[UUID] = set()
    live: set[UUID] = set()
    for policy in policies:
        if not insurance_tools.is_live(policy):
            continue
        live.add(policy.id)
        title = insurance_tools.policy_title(policy)
        link = insurance_tools.policy_link(policy)
        deadline = policy.deadline
        if deadline.certainty != "not_computable" and policy.premium.contract_id:
            covered.add(policy.premium.contract_id)
        action_on = deadline.recommended_action_on
        if deadline.certainty != "not_computable" and action_on and today <= action_on <= horizon:
            rows.append(
                _Row(
                    kind="insurance_cancellation",
                    title=title,
                    due_on=action_on,
                    days_left=deadline.days_left,
                    certainty=deadline.certainty,
                    detail=(
                        f"Kündigung abschicken; Zugang bis {_german(deadline.safe_service_on)}, "
                        f"wirksam zum {_german(deadline.term_ends_on)}"
                    ),
                    object_type="insurance_policy",
                    object_id=policy.id,
                    link=link,
                )
            )
        if policy.status == "dormant" and policy.dormant_until and policy.dormant_until <= horizon:
            rows.append(
                _Row(
                    kind="insurance_dormant_ends",
                    title=title,
                    due_on=policy.dormant_until,
                    days_left=(policy.dormant_until - today).days,
                    detail="Ruhendstellung endet",
                    object_type="insurance_policy",
                    object_id=policy.id,
                    link=link,
                )
            )
        notices = await insurance_premium_service.list_notices(
            ctx.session, ctx.household_id, policy.id, today=today
        )
        for notice in notices:
            window = notice.special_termination
            if (
                notice.acknowledged_at is None
                and window.state == "open"
                and window.recommended_action_on is not None
                and window.recommended_action_on <= horizon
            ):
                rows.append(
                    _Row(
                        kind="premium_special_termination",
                        title=title,
                        due_on=window.recommended_action_on,
                        days_left=window.days_left,
                        detail=(
                            f"Sonderkündigung nach Beitragserhöhung zum "
                            f"{_german(notice.effective_on)}; Zugang bis "
                            f"{_german(window.safe_service_on)}"
                        ),
                        object_type="insurance_policy",
                        object_id=policy.id,
                        link=link,
                    )
                )

    for task in await insurance_service.build_tasks(ctx.session, ctx.household_id, today=today):
        if task.due_on is None:
            undated["insurance_tasks"] = undated.get("insurance_tasks", 0) + 1
            continue
        if today <= task.due_on <= horizon:
            rows.append(
                _Row(
                    kind="insurance_task",
                    title=task.policy_label,
                    due_on=task.due_on,
                    days_left=(task.due_on - today).days,
                    detail=task.what,
                    object_type="insurance_policy",
                    object_id=task.policy_id,
                    link=links.insurance_policy(task.policy_id, task.policy_label),
                )
            )
    return live, covered


async def _claim_rows(
    ctx: ToolContext,
    horizon: date,
    live_policies: set[UUID],
    rows: list[_Row],
    undated: dict[str, int],
) -> None:
    today = ctx.today
    claims = await insurance_claim_service.list_claims(ctx.session, ctx.household_id, today=today)
    for claim in claims:
        link = insurance_tools.claim_link(claim)
        window = claim.special_termination
        # Wie der Nachtlauf (Schritt 2b): nur Fenster an einer laufenden Police -
        # bewusst auch bei bezahlten Faellen, die volle Zahlung setzt den Anker.
        if claim.policy_id in live_policies and window.termination_basis != "none":
            action_on = window.recommended_action_on
            if window.state == "open_until" and action_on and today <= action_on <= horizon:
                rows.append(
                    _Row(
                        kind="claim_special_termination",
                        title=claim.title,
                        due_on=action_on,
                        days_left=window.days_left,
                        detail=(
                            f"Sonderkündigung nach dem Schadenfall ({window.law or 'VVG'}); "
                            f"Zugang bis {_german(window.safe_service_on)}"
                        ),
                        object_type="insurance_claim",
                        object_id=claim.id,
                        link=link,
                    )
                )
            elif window.state == "open_undetermined":
                undated["claim_termination_open_undetermined"] = (
                    undated.get("claim_termination_open_undetermined", 0) + 1
                )
        if claim.status in _CLAIM_CLOSED:
            continue
        if claim.next_action_due is not None and claim.next_action_due <= horizon:
            rows.append(
                _Row(
                    kind="claim_next_action",
                    title=claim.title,
                    due_on=claim.next_action_due,
                    days_left=(claim.next_action_due - today).days,
                    detail=claim.next_action,
                    object_type="insurance_claim",
                    object_id=claim.id,
                    link=link,
                )
            )
        elif claim.status in _CLAIM_AWAITING and claim.reported_on is not None:
            due = claim.reported_on + timedelta(days=CLAIM_SILENCE_DAYS)
            if due <= horizon:
                rows.append(
                    _Row(
                        kind="claim_awaiting_response",
                        title=claim.title,
                        due_on=due,
                        days_left=(due - today).days,
                        detail=f"gemeldet am {_german(claim.reported_on)}, noch keine Entscheidung",
                        object_type="insurance_claim",
                        object_id=claim.id,
                        link=link,
                    )
                )


async def _contract_rows(
    ctx: ToolContext, days: int, horizon: date, covered: set[UUID], rows: list[_Row]
) -> None:
    today = ctx.today
    contracts = await contract_service.list_contracts(
        ctx.session, ctx.household_id, statuses=_CONTRACT_STATUSES
    )
    for contract in contracts:
        link = links.contract(contract.id, contract.name, income=contract.direction == "income")
        # Neu gerechnet auf ctx.today wie contract_service.build_summary - das
        # Feld am Vertrag steht auf dem Tag des Servers.
        deadline = contract_service.compute_term_deadline(contract, today)
        if (
            contract.id not in covered
            and deadline is not None
            and deadline.kind == "fixed_term"
            and 0 <= deadline.days_left <= days
        ):
            rows.append(
                _Row(
                    kind="contract_cancellation",
                    title=contract.name,
                    due_on=deadline.deadline_on,
                    days_left=deadline.days_left,
                    detail=(
                        "Kündigung muss bis dahin beim Anbieter sein; Laufzeit endet "
                        f"{_german(deadline.term_ends_on)}"
                    ),
                    object_type="contract",
                    object_id=contract.id,
                    link=link,
                )
            )
        if (
            contract.ends_on is not None
            and contract.status in ("active", "cancelled")
            and today <= contract.ends_on <= horizon
        ):
            rows.append(
                _Row(
                    kind="contract_ends",
                    title=contract.name,
                    due_on=contract.ends_on,
                    days_left=(contract.ends_on - today).days,
                    detail="Vertrag endet",
                    object_type="contract",
                    object_id=contract.id,
                    link=link,
                )
            )


async def _reimbursement_rows(ctx: ToolContext, horizon: date, rows: list[_Row]) -> None:
    today = ctx.today
    cases = [
        case
        for case in await reimbursement_service.list_cases(ctx.session, ctx.household_id)
        if case.overall_status != "reconciled"
    ]
    for case in cases:
        title = reimbursement_tools.case_label(case)
        link = reimbursement_tools.case_link(case)
        if case.next_action_due is not None and case.next_action_due <= horizon:
            rows.append(
                _Row(
                    kind="reimbursement_next_action",
                    title=title,
                    due_on=case.next_action_due,
                    days_left=(case.next_action_due - today).days,
                    detail=case.next_action,
                    object_type="reimbursement_case",
                    object_id=case.id,
                    link=link,
                )
            )
        if (
            case.due_date is not None
            and case.payment_status in _UNPAID
            and case.due_date <= horizon
        ):
            rows.append(
                _Row(
                    kind="invoice_payment_due",
                    title=title,
                    due_on=case.due_date,
                    days_left=(case.due_date - today).days,
                    detail=(
                        "Rechnung zahlen (Zahlung nicht erfasst)"
                        if case.payment_status == "unknown"
                        else "Rechnung zahlen"
                    ),
                    object_type="reimbursement_case",
                    object_id=case.id,
                    link=link,
                )
            )
    waiting = [case for case in cases if reimbursement_chain_service.waits_for_decision(case)]
    starts = await reimbursement_chain_service.submission_starts(
        ctx.session, ctx.household_id, waiting
    )
    threshold = reimbursement_chain_service.DECISION_WAIT_DAYS
    for case in waiting:
        start = starts[case.id]
        due = start.on + timedelta(days=threshold)
        if due <= horizon:
            rows.append(
                _Row(
                    kind="reimbursement_decision_overdue",
                    title=reimbursement_tools.case_label(case),
                    due_on=due,
                    days_left=(due - today).days,
                    detail=(
                        f"eingereicht am {_german(start.on)} ({start.basis}), noch kein Bescheid"
                    ),
                    object_type="reimbursement_case",
                    object_id=case.id,
                    link=reimbursement_tools.case_link(case),
                )
            )


async def _document_reminder_rows(ctx: ToolContext, horizon: date, rows: list[_Row]) -> int:
    """Nur offene, bestaetigte Erinnerungen. Kein roher OCR-Text im Fristenwerkzeug."""
    result = await document_reminder_service.list_reminders(
        ctx.session,
        ctx.household_id,
        today=ctx.today,
        status_filter="open",
        until=horizon,
    )
    for item in result.items:
        title = defuse(item.document_title)
        detail = defuse(item.title)
        if item.source_page is not None:
            detail += f" (bestätigte Fundstelle, Seite {item.source_page})"
        rows.append(
            _Row(
                kind="document_reminder",
                title=title,
                due_on=item.due_on,
                days_left=(item.due_on - ctx.today).days,
                certainty="user_confirmed",
                detail=detail,
                object_type="household_document",
                object_id=item.document_id,
                link=links.household_document(item.document_id, title),
            )
        )
    return max(0, result.total - len(result.items))


async def _deadlines(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("days",))
    days = int_arg(args, "days", default=DEFAULT_DAYS, minimum=1, maximum=MAX_DAYS)
    horizon = ctx.today + timedelta(days=days)
    rows: list[_Row] = []
    undated: dict[str, int] = {}

    live_policies, covered = await _insurance_rows(ctx, horizon, rows, undated)
    await _claim_rows(ctx, horizon, live_policies, rows, undated)
    await _contract_rows(ctx, days, horizon, covered, rows)
    await _reimbursement_rows(ctx, horizon, rows)
    reminder_omitted = await _document_reminder_rows(ctx, horizon, rows)

    rows.sort(key=lambda row: (row.due_on, row.kind, row.title))
    by_kind: dict[str, int] = {}
    for row in rows:
        by_kind[row.kind] = by_kind.get(row.kind, 0) + 1
    summary = {
        "today": ctx.today,
        "until": horizon,
        "days": days,
        "count": len(rows),
        "overdue_count": sum(1 for row in rows if row.due_on < ctx.today),
        "by_kind": by_kind,
        "without_date": undated,
        "decision_wait_days": reimbursement_chain_service.DECISION_WAIT_DAYS,
        **({"document_reminders_omitted": reminder_omitted} if reminder_omitted else {}),
    }
    return ToolReply(
        text=(
            "Fristen nach Datum, vom Code berechnet. days_left negativ = überfällig. "
            "certainty assumed = angenommene Versicherungsfrist (ohne Countdown). "
            "document_reminder = manuell angelegte/bestätigte DMS-Erinnerung, keine berechnete "
            "Rechtsfrist; document_reminders_omitted (falls vorhanden): weitere Erinnerungen. "
            "without_date: offene Punkte ohne Datum (Details: insurance_policies bzw. "
            "insurance_claims). object_id passt zum Detailwerkzeug des object_type."
        ),
        summary=plain(summary),
        table=table_of(records([row.record() for row in rows])),
        links=(
            links.dedupe([row.link for row in rows])
            if len(rows) <= reimbursement_tools.LINK_ROWS_MAX
            else ()
        ),
    )


TOOLS: Final[tuple[ToolSpec, ...]] = (
    ToolSpec(
        name="deadlines",
        description=(
            "Fristen und Termine der nächsten Tage, nach Datum sortiert: Kündigungs- und "
            "Ablauffristen von Verträgen und Versicherungen, Sonderkündigungsrechte "
            "(Beitragserhöhung, Schadenfall), Aufgaben, Erstattungen ohne Bescheid, "
            "Zahlungsziele und bestätigte DMS-Erinnerungen; je Zeile Art, Titel, Datum, Resttage. "
            "Argument days "
            f"(Standard {DEFAULT_DAYS}, höchstens {MAX_DAYS})."
        ),
        parameters=object_schema({"days": {"type": "integer", "minimum": 1, "maximum": MAX_DAYS}}),
        handler=_deadlines,
    ),
)
