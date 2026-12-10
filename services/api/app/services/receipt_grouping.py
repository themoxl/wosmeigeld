"""Die Fotos einer App-Einreichung als Belege.

Die Versicherungs-App zaehlt unter "Dokumente" Fotos, nicht Belege: Vorder- und
Rueckseite eines Rezepts, Seite 1 und 2 einer Rechnung, dieselbe Rechnung
zweimal fotografiert. Als je eigener Beleg wartete jedes Foto auf eine eigene
Abrechnung, stuende als "doppelt eingereicht" da und zaehlte in der Summe
mehrfach. Hier entscheiden feste Regeln, welche Fotos ein Beleg sind; die
Auslese (Worker) liefert die gelesenen Werte je Foto und die Rolle des Fotos
(Rezept, Folgeseite). Wer es besser weiss, legt die Fotos von Hand zusammen
oder trennt sie (`regrouped`) - das gilt dann wie eine Handbestaetigung.

Reine Funktionen ohne Datenbank: Worker und API nutzen dieselben Regeln.
"""

from __future__ import annotations

import re
from datetime import date
from typing import Any

from app.services.reimbursement_autochain import GENERIC_PROVIDER_WORDS

PAGE_ROLES = frozenset({"invoice", "prescription", "continuation", "other"})
# Woerter, die keinen Aussteller unterscheiden: Titel, Rechtsform, Fuellwoerter.
_PROVIDER_FILLER = frozenset({
    "med", "dent", "dipl", "prof", "inh", "und", "fuer", "für", "der", "die", "das", "von",
    "mit", "herr", "frau", "pdf", "rechnung", "seite",
})
MANUAL_REASON = "von Hand zugeordnet"


def provider_tokens(name: Any) -> set[str]:
    """Unterscheidende Woerter eines Ausstellers ("ABC-Apotheke" -> {"abc"})."""
    if not isinstance(name, str):
        return set()
    return {word for word in re.findall(r"[^\W\d_]{3,}", name.casefold())
            if word not in GENERIC_PROVIDER_WORDS and word not in _PROVIDER_FILLER}


def plausible_provider(name: Any) -> bool:
    """Sieht der gelesene Aussteller nach einem Namen aus, nicht nach Aktenzeichen?"""
    if not isinstance(name, str) or ".pdf" in name.casefold():
        return False
    letters = len(re.findall(r"[^\W\d_]", name))
    return letters >= 4 and letters > len(re.findall(r"\d", name))


def receipt_number(item: dict[str, Any]) -> str | None:
    """Die Rechnungsnummer zum Vergleichen - nur, wenn sie wie eine aussieht."""
    value = item.get("invoice_number")
    if not isinstance(value, str):
        return None
    compact = re.sub(r"[^0-9A-Za-z]", "", value).upper()
    return compact if len(re.findall(r"\d", compact)) >= 4 else None


def days_apart(left: dict[str, Any], right: dict[str, Any]) -> bool:
    """Liegen die Belegdaten zweier Fotos weiter auseinander als Rezept und Kauf?"""
    try:
        first, second = (date.fromisoformat(str(item.get("invoice_date")))
                         for item in (left, right))
    except ValueError:
        return False
    return abs((first - second).days) > 60


def same_receipt_reason(
    left: dict[str, Any], right: dict[str, Any], roles: dict[int, str], adjacent: bool,
) -> str | None:
    """Warum zwei Fotos derselben Einreichung ein Beleg sind - oder None.

    `right` ist das spaetere Foto. Zwei verschiedene Belege eines Ausstellers
    erkennt man an zwei verschiedenen Rechnungsnummern; fehlt eine, zaehlt der
    gleiche Aussteller.
    """
    left_number, right_number = receipt_number(left), receipt_number(right)
    if left_number and left_number == right_number:
        return "gleiche Rechnungsnummer"
    left_amount, right_amount = left.get("billed_minor"), right.get("billed_minor")
    if left_amount is not None and left_amount == right_amount and left_amount > 0:
        return "gleicher Betrag"
    right_role = roles.get(right["page_number"])
    if adjacent and right_role == "continuation":
        return "Folgeseite"
    left_role = roles.get(left["page_number"])

    def prescribed(form_role: Any, other: dict[str, Any], other_role: Any) -> bool:
        # Das Rezept gehoert zur Quittung der Apotheke, nicht zu einer Arztrechnung.
        return form_role == "prescription" and other_role != "prescription" \
            and other.get("receipt_kind") == "pharmacy"

    if adjacent and (prescribed(left_role, right, right_role)
                     or prescribed(right_role, left, left_role)):
        return "Rezept zur Quittung"
    numbers_differ = bool(left_number and right_number and left_number != right_number)
    # Zwei Betraege eines Ausstellers sind nur dann ein Beleg, wenn es dieselbe
    # Zahl sein kann, verschieden gelesen; zwei Quittungen zweier Filialen sind
    # zwei Belege.
    amounts_fit = left_amount is None or right_amount is None or (
        abs(left_amount - right_amount) * 100 <= max(left_amount, right_amount) * 3)
    if amounts_fit and not numbers_differ and not days_apart(left, right) \
            and provider_tokens(left.get("provider_name")) \
            & provider_tokens(right.get("provider_name")):
        return "gleicher Aussteller"
    return None


def receipt_amount(
    members: list[dict[str, Any]], roles: dict[int, str]
) -> tuple[int | None, dict[str, Any] | None]:
    """Der Betrag eines Belegs aus mehreren Fotos - und das Foto, das ihn traegt.

    Was auf mehreren Fotos steht, ist die Summe (Anschreiben und letzte Seite,
    Rezept und Quittung). Sonst gilt der groesste Betrag: Zwischensummen und
    Einzelposten sind kleiner. Liegen alle Betraege eng beieinander, ist es eine
    Zahl, die die Texterkennung verschieden las - dann zaehlt das erste Foto,
    meist die Rechnung selbst. Der Apothekenaufdruck auf dem Rezept tritt hinter
    die Quittung zurueck.
    """
    read = [item for item in members if item.get("billed_minor") is not None]
    preferred = [item for item in read
                 if roles.get(item["page_number"]) != "prescription"] or read
    if not preferred:
        return None, None
    amounts = [int(item["billed_minor"]) for item in preferred]
    repeated = [amount for amount in set(amounts) if amounts.count(amount) > 1]
    if repeated:
        chosen = max(repeated)
    elif max(amounts) * 100 <= min(amounts) * 103:
        chosen = amounts[0]
    else:
        chosen = max(amounts)
    return chosen, next(item for item in preferred if item["billed_minor"] == chosen)


def merged_receipt(members: list[dict[str, Any]], roles: dict[int, str]) -> dict[str, Any]:
    """Ein Beleg aus seinen Fotos: Werte vom Foto mit dem Betrag, Luecken von den anderen."""
    members = sorted(members, key=lambda item: item["page_number"])
    pages = sorted({page for item in members
                    for page in (item.get("pages") or [item["page_number"]])})
    if len(members) == 1:
        return {**members[0], "pages": pages}
    amount, carrier = receipt_amount(members, roles)
    main: dict[str, Any] = carrier if carrier is not None else next(
        (item for item in members if roles.get(item["page_number"]) != "prescription"),
        members[0])
    others = [main] + [item for item in members if item is not main]
    ordered = sorted(others, key=lambda item: (
        item is not main, roles.get(item["page_number"]) == "prescription"))
    result = dict(main)
    for key in ("person_name", "invoice_date"):
        result[key] = next((item[key] for item in ordered if item.get(key)), None)
    result["invoice_number"] = next(
        (item["invoice_number"] for item in ordered if receipt_number(item)),
        main.get("invoice_number"),
    )
    result["provider_name"] = next(
        (item["provider_name"] for item in ordered
         if plausible_provider(item.get("provider_name"))),
        main.get("provider_name"),
    )
    result["receipt_kind"] = next(
        (item["receipt_kind"] for item in ordered
         if item.get("receipt_kind") not in {None, "other"}),
        main.get("receipt_kind"),
    )
    result["billed_minor"] = amount
    result["page_number"] = pages[0]
    result["pages"] = pages
    result["source_index"] = pages[0] - 2
    return result


def receipt_groups(
    items: list[dict[str, Any]], roles: dict[int, str]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Die Fotos einer App-Einreichung als Belege - und warum Fotos zusammengehoeren.

    Zusammen gehoert, was dieselbe Rechnungsnummer oder denselben Betrag
    traegt, eine Folgeseite, ein Rezept neben seiner Apothekenquittung und Fotos
    desselben Ausstellers ohne widersprechende Nummer. Ein Foto ganz ohne Betrag
    (Rezept, Anlage) haengt sich an das Foto davor, steht es vorn, an das danach.
    """
    photos = sorted((item for item in items if isinstance(item.get("page_number"), int)),
                    key=lambda item: item["page_number"])
    rest = [item for item in items if not isinstance(item.get("page_number"), int)]
    if len(photos) < 2:
        return [merged_receipt([item], roles) for item in photos] + rest, []
    parent = list(range(len(photos)))
    reasons: dict[int, list[str]] = {}

    def root(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def join(left: int, right: int, reason: str) -> None:
        a, b = root(left), root(right)
        if a == b:
            return
        parent[max(a, b)] = min(a, b)
        reasons.setdefault(min(a, b), []).extend(
            [reason, *reasons.pop(max(a, b), [])])

    for right in range(1, len(photos)):
        for left in range(right):
            reason = same_receipt_reason(photos[left], photos[right], roles,
                                         adjacent=right == left + 1)
            if reason:
                join(left, right, reason)

    def groups() -> list[list[int]]:
        found: dict[int, list[int]] = {}
        for index in range(len(photos)):
            found.setdefault(root(index), []).append(index)
        return sorted(found.values(), key=lambda members: members[0])

    def kinds(members: list[int]) -> set[Any]:
        return {photos[index].get("receipt_kind") for index in members}

    while True:
        ordered = groups()
        silent = next((position for position, members in enumerate(ordered)
                       if all(photos[index].get("billed_minor") is None for index in members)),
                      None)
        if silent is None or len(ordered) < 2:
            break
        before = ordered[silent - 1] if silent > 0 else None
        after = ordered[silent + 1] if silent + 1 < len(ordered) else None
        # Ein Arztblatt ohne Betrag vor einer Apothekenquittung ist ihr Rezept.
        prescribes = after is not None and "doctor" in kinds(ordered[silent]) \
            and "pharmacy" in kinds(after)
        target = after if before is None or prescribes else before
        if target is None:
            break
        join(target[0], ordered[silent][0], "Foto ohne Betrag")
    receipts = [merged_receipt([photos[index] for index in members], roles)
                for members in groups()]
    notes = [{"pages": receipt["pages"],
              "reasons": list(dict.fromkeys(reasons.get(members[0], [])))}
             for receipt, members in zip(receipts, groups(), strict=True)
             if len(receipt["pages"]) > 1]
    return receipts + rest, notes


def photo_pages(photos: list[dict[str, Any]]) -> list[int]:
    """Alle Seiten der gelesenen Fotos, aufsteigend."""
    return sorted({page for item in photos
                   for page in (item.get("pages") or [item.get("page_number")])
                   if isinstance(page, int)})


def regrouped(
    photos: list[dict[str, Any]], roles: dict[int, str], groups: list[list[int]]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Belege nach einer Zuordnung von Hand: je Gruppe von Seiten ein Beleg.

    Die Gruppen muessen die Seiten der Fotos genau einmal abdecken; ein Foto,
    das schon mehrere Seiten umfasst, laesst sich nicht teilen. ValueError,
    wenn die Zuordnung nicht passt.
    """
    by_page: dict[int, dict[str, Any]] = {}
    for item in photos:
        for page in item.get("pages") or [item.get("page_number")]:
            if isinstance(page, int):
                by_page[page] = item
    wanted = [page for group in groups for page in group]
    if not groups or any(not group for group in groups) \
            or sorted(wanted) != sorted(by_page) or len(set(wanted)) != len(wanted):
        raise ValueError("receipt_groups_invalid")
    receipts: list[dict[str, Any]] = []
    for group in groups:
        members: list[dict[str, Any]] = []
        for page in sorted(group):
            item = by_page[page]
            if not any(member is item for member in members):
                members.append(item)
        covered = {page for item in members
                   for page in (item.get("pages") or [item["page_number"]])}
        if covered != set(group):
            raise ValueError("receipt_groups_invalid")
        receipts.append(merged_receipt(members, roles))
    receipts.sort(key=lambda item: item["page_number"])
    notes = [{"pages": receipt["pages"], "reasons": [MANUAL_REASON]} for receipt in receipts]
    return receipts, notes
