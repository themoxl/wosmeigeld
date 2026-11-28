"""Thea-Werkzeug `review_inbox`: was in der Review-Inbox wartet, nur lesend.

Dieselbe Funktion wie GET /v1/review (rules_service.get_review_inbox). Die
Route liest nur - die schreibenden Review-Pfade (Annehmen, Korrigieren,
Dubletten aufloesen) liegen in eigenen POST-Routen und werden hier nicht
beruehrt. Die Anzahlen sind genau die der Inbox (auch dort, wo die Inbox
eine Liste deckelt, z. B. Importdubletten); je Abschnitt gehen nur die ersten
Eintraege mit kurzem Grund an das Modell. Bearbeitet wird in der Inbox selbst
(Verweis /review).
"""

from typing import Any, Final

from app.assistant import links
from app.assistant.tools.args import check_keys
from app.assistant.tools.base import (
    ToolArgs,
    ToolContext,
    ToolReply,
    ToolSpec,
    object_schema,
    plain,
    records,
    table_of,
)
from app.schemas.review import ReviewInboxResponse
from app.services.rules_service import get_review_inbox

# Eintraege je Abschnitt, die das Modell sieht. Die Anzahl steht immer ganz.
FIRST_PER_SECTION: Final = 5

_DIRECTION: Final = {"expense": "Ausgabe", "income": "Einnahme"}

# (Schluessel, Bezeichnung) in der Reihenfolge der Inbox.
SECTIONS: Final = (
    ("unclassified", "Buchungen ohne Kategorie"),
    ("booked_duplicates", "Doppelte Buchungen im Bestand"),
    ("possible_duplicates", "Importzeilen, die schon gebucht sein könnten"),
    ("transfer_candidates", "Mögliche Umbuchungen aus dem Import"),
    ("contract_suggestions", "Erkannte Verträge"),
    ("contract_duplicates", "Doppelt geführte Verträge"),
    ("contract_ended_checks", "Verträge ohne erwartete Zahlung"),
    ("contract_amount_change_checks", "Verträge mit geändertem Betrag"),
)


def _counts(inbox: ReviewInboxResponse) -> dict[str, int]:
    return {
        "unclassified": inbox.unclassified_open_count,
        "booked_duplicates": inbox.booked_duplicate_count,
        "possible_duplicates": len(inbox.possible_duplicates),
        "transfer_candidates": len(inbox.transfer_candidates),
        "contract_suggestions": len(inbox.contract_suggestions),
        "contract_duplicates": len(inbox.contract_duplicate_suggestions),
        "contract_ended_checks": len(inbox.contract_ended_checks),
        "contract_amount_change_checks": len(inbox.contract_amount_change_checks),
    }


def _row(section: str, **values: Any) -> dict[str, Any]:
    return {
        "section": section,
        "item_id": values.get("item_id"),
        "other_id": values.get("other_id"),
        "date": values.get("date"),
        "title": values.get("title"),
        "amount_minor": values.get("amount_minor"),
        "previous_amount_minor": values.get("previous_amount_minor"),
        "reason": values.get("reason"),
    }


def _rows(inbox: ReviewInboxResponse) -> list[dict[str, Any]]:
    first = FIRST_PER_SECTION
    rows: list[dict[str, Any]] = []
    for unclassified in inbox.unclassified[:first]:
        rows.append(
            _row(
                "unclassified",
                item_id=unclassified.transaction_id,
                date=unclassified.booked_date,
                title=unclassified.payee_label or unclassified.purpose,
                amount_minor=unclassified.amount_minor,
                reason="ohne Kategorie",
            )
        )
    for pair in inbox.booked_duplicates[:first]:
        rows.append(
            _row(
                "booked_duplicates",
                item_id=pair.first.transaction_id,
                other_id=pair.second.transaction_id,
                date=pair.first.booked_date,
                title=pair.first.payee_label,
                amount_minor=pair.first.amount_minor,
                reason=(
                    "gleiche Buchung zweimal im Bestand"
                    if pair.match == "duplicate_exact"
                    else "vermutlich zweimal gebucht"
                ),
            )
        )
    for duplicate in inbox.possible_duplicates[:first]:
        rows.append(
            _row(
                "possible_duplicates",
                item_id=duplicate.import_row_id,
                other_id=duplicate.duplicate_of_transaction_id,
                date=duplicate.booked_date,
                title=duplicate.payee_raw,
                amount_minor=duplicate.amount_minor,
                reason="Importzeile gleicht einer gebuchten Buchung",
            )
        )
    for transfer in inbox.transfer_candidates[:first]:
        rows.append(
            _row(
                "transfer_candidates",
                item_id=transfer.import_row_id,
                other_id=transfer.candidate_transaction_id,
                date=transfer.booked_date,
                title=transfer.payee_label,
                amount_minor=transfer.amount_minor,
                reason="Gegenbuchung auf eigenem Konto gefunden",
            )
        )
    for suggestion in inbox.contract_suggestions[:first]:
        rows.append(
            _row(
                "contract_suggestions",
                item_id=suggestion.source_transaction_id,
                date=suggestion.last_date,
                title=suggestion.display_name,
                amount_minor=suggestion.amount_minor,
                reason=(
                    f"wiederkehrend ({_DIRECTION.get(suggestion.direction, suggestion.direction)}, "
                    f"{suggestion.frequency}, {suggestion.occurrences_count} Zahlungen)"
                    + (", unsicher" if suggestion.is_uncertain else "")
                ),
            )
        )
    for pair_contract in inbox.contract_duplicate_suggestions[:first]:
        rows.append(
            _row(
                "contract_duplicates",
                item_id=pair_contract.target_id,
                other_id=pair_contract.source_ids[0] if pair_contract.source_ids else None,
                title=pair_contract.payee_label,
                reason="älterer und neuerer Eintrag für vermutlich denselben Vertrag",
            )
        )
    for ended in inbox.contract_ended_checks[:first]:
        rows.append(
            _row(
                "contract_ended_checks",
                item_id=ended.contract_id,
                date=ended.last_seen_date,
                title=ended.name,
                amount_minor=ended.amount_minor,
                reason=f"Zahlung {ended.missed_periods}-mal ausgeblieben - läuft er noch?",
            )
        )
    for change in inbox.contract_amount_change_checks[:first]:
        rows.append(
            _row(
                "contract_amount_change_checks",
                item_id=change.contract_id,
                date=change.occurred_on,
                title=change.name,
                amount_minor=change.new_amount_minor,
                previous_amount_minor=change.old_amount_minor,
                reason="Betrag hat sich geändert - stimmt das?",
            )
        )
    return rows


async def _review_inbox(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ())
    inbox = await get_review_inbox(
        ctx.session, ctx.household_id, unclassified_limit=FIRST_PER_SECTION
    )
    counts = _counts(inbox)
    summary = {
        "total_count": inbox.total_count,
        "sections": [
            {"section": key, "label": label, "count": counts[key]} for key, label in SECTIONS
        ],
    }
    return ToolReply(
        text=(
            f"Review-Inbox: Anzahl je Abschnitt, Tabelle = die ersten {FIRST_PER_SECTION} "
            "Einträge je Abschnitt. Buchungsbeträge mit Vorzeichen, Vertragsbeträge positiv. "
            "Bearbeiten nur in der Inbox."
        ),
        summary=plain(summary),
        table=table_of(records(_rows(inbox))),
        links=(links.review_inbox(),),
    )


TOOLS: Final[tuple[ToolSpec, ...]] = (
    ToolSpec(
        name="review_inbox",
        description=(
            "Review-Inbox: wie viele Prüfungen je Abschnitt offen sind (ohne Kategorie, "
            "Dubletten, Umbuchungen, erkannte/doppelte Verträge, ausbleibende Zahlungen, "
            "Betragsänderungen) und die ersten Einträge mit kurzem Grund. Keine Argumente."
        ),
        parameters=object_schema(),
        handler=_review_inbox,
    ),
)
