"""Thea-Werkzeug `open_payments`: was der Haushalt noch bezahlen muss, nur lesend.

Liest dieselbe Liste wie Geld › Offene Zahlungen (open_payment_service) - kein
zweiter Rechner fuer Faelligkeiten. Der Code sortiert und summiert, das Modell
liest vor. Buchungsvorschlaege nennt das Werkzeug, bestaetigen kann nur ein
Mensch in der App.
"""

from typing import Any, Final

from app.assistant import links
from app.assistant.tools.args import check_keys
from app.assistant.tools.base import (
    ToolArgs,
    ToolContext,
    ToolRejected,
    ToolReply,
    ToolSpec,
    object_schema,
    plain,
    records,
    table_of,
)
from app.services import open_payment_service

# Ab so vielen Zeilen keine Einzelverweise mehr unter der Antwort.
LINK_ROWS_MAX: Final = 5
_STATES: Final = ("open", "done")


def _record(item: Any) -> dict[str, Any]:
    match = item.match
    return {
        "payment_id": str(item.id),
        "due_state": item.due_state,
        "creditor": item.creditor_name,
        "title": item.title,
        "amount_minor": item.amount_minor,
        "currency": item.currency,
        "due_date": item.due_date,
        "days_until_due": item.days_until_due,
        "kind": item.kind,
        "is_reminder": item.is_reminder,
        "reviewed": item.reviewed_at is not None,
        "status": item.status,
        "paid_on": item.paid_on,
        "suggested_booking": (
            {"booked_date": match.booked_date, "amount_minor": match.amount_minor,
             "payee": match.payee}
            if match is not None and match.status == "suggested"
            else None
        ),
        "source": item.source,
    }


async def _open_payments(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, {"state"})
    state = str(args.get("state") or "open")
    if state not in _STATES:
        raise ToolRejected("state ist open oder done.")
    listing = await open_payment_service.list_payments(
        ctx.session, ctx.household_id, can_edit=False
    )
    wanted = [
        item for item in listing.items
        if (item.status == "open") == (state == "open")
    ]
    summary = listing.summary.model_dump()
    summary["paperless_connected"] = listing.paperless.connected
    summary["paperless_pending"] = listing.paperless.pending_count
    rows = [_record(item) for item in wanted]
    return ToolReply(
        text=(
            "Offene Zahlungen, vom Code nach Dringlichkeit sortiert: due_state overdue = "
            "überfällig, due_soon = Frist in 7 Tagen, no_due_date = ohne Frist, later, "
            "expected = Lastschrift (nichts zu tun). days_until_due negativ = überfällig. "
            "suggested_booking = vom Abgleich gefundene Abbuchung, noch nicht bestätigt - "
            "bestätigen kann nur ein Mensch in der App. reviewed = Haken 'geprüft'. "
            "state=done listet bezahlte und erledigte der letzten 180 Tage."
        ),
        summary=plain(summary),
        table=table_of(records(rows)),
        links=(
            links.dedupe([links.open_payment(item.id, item.creditor_name or item.title)
                          for item in wanted])
            if 0 < len(wanted) <= LINK_ROWS_MAX
            else (links.open_payments_home(),)
        ),
    )


TOOLS: Final[tuple[ToolSpec, ...]] = (
    ToolSpec(
        name="open_payments",
        description=(
            "Was noch zu bezahlen ist (Geld › Offene Zahlungen): Rechnungen, Bescheide, "
            "Mahnungen, erwartete Lastschriften - je Zeile Empfänger, Betrag, Frist, Resttage, "
            "ob geprüft und ob eine passende Abbuchung gefunden wurde; dazu Summen "
            "(offen, überfällig, diese Woche). Argument state: open (Standard) oder done."
        ),
        parameters=object_schema({"state": {"type": "string", "enum": list(_STATES)}}),
        handler=_open_payments,
    ),
)
