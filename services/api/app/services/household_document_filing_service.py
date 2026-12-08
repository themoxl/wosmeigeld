"""Ablagevorschlaege aus der vorhandenen Erkennung, ohne weiteren KI-Aufruf.

Die Vorschlaege sind rein lesend. Ein Dokument oder eine Verknuepfung aendert
sich erst mit einer ausdruecklichen Nutzerentscheidung beim Ablegen.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from datetime import timedelta
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.household_document import (
    DOCUMENT_TAG_LIMIT,
    FIELD_DOC_TYPES,
    HouseholdDocument,
    HouseholdDocumentFilingCollectionSuggestion,
    HouseholdDocumentFilingHealthSuggestion,
    HouseholdDocumentFilingLinkSuggestion,
    HouseholdDocumentFilingSuggestions,
    HouseholdDocumentHealthCandidate,
    normalize_document_tags,
)
from app.services import household_document_queries as queries
from app.services.household_document_automation_service import rule_match_sql

_TAG_BY_TYPE = {
    "contract": "Verträge",
    "price_change": "Preisanpassungen",
    "policy": "Versicherung",
    "invoice": "Belege",
    "receipt": "Belege",
    "statement": "Bank",
    "tax": "Steuern",
    "payslip": "Einkommen",
    "utility_bill": "Versorgung",
}
_TITLE_BY_TYPE = {
    "contract": "Vertrag",
    "price_change": "Preisanpassung",
    "policy": "Versicherungspolice",
}

# Ein Betrag allein ist kein Beleg fuer die Zuordnung. Nur ein eindeutiger,
# ausdruecklich als Endbetrag bezeichneter EUR-Betrag und ein klarer
# Zahlungsempfaenger im gelesenen Dokument erzeugen einen Vorschlag.
_INVOICE_TYPES = frozenset({"invoice", "receipt", "utility_bill"})
_MAX_INVOICE_PAGES = 20
_MAX_INVOICE_PAGE_CHARS = 24_000
_TOTAL_LABEL = re.compile(
    r"^[ \t]*(?:rechnungs(?:gesamt)?betrag|gesamtbetrag|endbetrag|zu zahlen|"
    r"zahlbetrag|bruttobetrag|gesamtsumme|amount due|invoice total|total due|total amount|total)"
    r"(?:[ \t]+(?:brutto|\(brutto\)))?[ \t]*[:=]?[ \t]*"
    r"(?P<before>EUR|€)?[ \t]*"
    r"(?P<amount>(?:\d{1,3}(?:[. \u00a0]\d{3}){1,2}|\d{1,9}),\d{2}|\d{1,9}\.\d{2})"
    r"[ \t]*(?P<after>EUR|€)?[ \t]*$",
    re.IGNORECASE | re.MULTILINE,
)
_GENERIC_PAYEES = frozenset(
    {
        "paypal",
        "visa",
        "mastercard",
        "sepa",
        "zahlung",
        "karte",
        "bar",
        "stripe",
        "sumup",
        "apple pay",
        "google pay",
        "amex",
        "überweisung",
        "ec karte",
        "cash",
    }
)


def invoice_total_minor(content: str) -> int | None:
    """Expliziter, widerspruchsfreier Endbetrag in Cent; keine Schätzung."""
    amounts: set[int] = set()
    for match in _TOTAL_LABEL.finditer(content.replace("\r\n", "\n").replace("\r", "\n")):
        if not (match["before"] or match["after"]):
            continue
        raw = match["amount"]
        if "," in raw:
            whole, fraction = raw.replace(".", "").replace(" ", "").replace("\u00a0", "").split(",")
        else:
            whole, fraction = raw.split(".")
        amounts.add(int(whole) * 100 + int(fraction))
    if len(amounts) != 1:
        return None
    amount = amounts.pop()
    return amount if amount > 0 else None


def _normalized_words(value: str) -> str:
    return " ".join(re.sub(r"[^\w]+|_", " ", value.casefold()).split())


def payee_in_document(payee: str | None, normalized_content: str) -> bool:
    name = _normalized_words(payee or "")
    return (
        len(name) >= 4 and name not in _GENERIC_PAYEES and f" {name} " in f" {normalized_content} "
    )


async def _transaction_match(
    session: AsyncSession, household_id: UUID, document: HouseholdDocument
) -> HouseholdDocumentFilingLinkSuggestion | None:
    if (
        document.document_date is None
        or document.page_count is None
        or document.page_count > _MAX_INVOICE_PAGES
    ):
        return None
    pages = (
        await session.execute(
            text(
                "select left(text, :max_chars) as page_text from household_document_pages "
                "where household_id = :household_id and document_id = :document_id "
                "order by page_number limit :max_pages"
            ),
            {
                "household_id": str(household_id),
                "document_id": str(document.id),
                "max_chars": _MAX_INVOICE_PAGE_CHARS + 1,
                "max_pages": _MAX_INVOICE_PAGES + 1,
            },
        )
    ).all()
    if len(pages) != document.page_count or any(
        len(row.page_text or "") > _MAX_INVOICE_PAGE_CHARS for row in pages
    ):
        # Nicht ohne Weiteres mehrere Rechnungen/abgeschnittene Seiten deuten.
        return None
    content = "\n".join(row.page_text or "" for row in pages)
    amount = invoice_total_minor(content)
    if amount is None:
        return None
    rows = (
        await session.execute(
            text(
                "select t.id, t.booked_date, t.payee_label, p.name as payee_name "
                "from transactions t left join payees p on p.id = t.payee_id "
                "and p.household_id = t.household_id "
                "where t.household_id = :household_id and t.currency = 'EUR' "
                "and t.amount_minor = :amount and not t.is_archived and not t.is_transfer "
                "and t.status = 'booked' and t.booked_date between :from_date and :to_date "
                "and not exists (select 1 from household_document_links l "
                "where l.household_id = t.household_id and l.document_id = :document_id "
                "and l.entity_type = 'transaction') order by t.id limit 101"
            ),
            {
                "household_id": str(household_id),
                "document_id": str(document.id),
                "amount": -amount,
                "from_date": document.document_date - timedelta(days=2),
                "to_date": document.document_date + timedelta(days=45),
            },
        )
    ).all()
    if len(rows) > 100:
        return None
    normalized = _normalized_words(content)
    matches = [
        row
        for row in rows
        if any(payee_in_document(name, normalized) for name in (row.payee_name, row.payee_label))
    ]
    if len(matches) != 1:
        return None
    match = matches[0]
    label = match.payee_name or match.payee_label or "Buchung"
    return HouseholdDocumentFilingLinkSuggestion(
        entity_type="transaction",
        entity_id=match.id,
        entity_label=(
            f"{label} · {match.booked_date:%d.%m.%Y} · {amount // 100},{amount % 100:02d} €"
        ),
        reason="invoice_match",
    )


async def _collection_suggestions(
    session: AsyncSession, household_id: UUID, document: HouseholdDocument, extra_tags: list[str]
) -> tuple[list[HouseholdDocumentFilingCollectionSuggestion], list[str]]:
    # Nur vorhandene, manuelle Akten, keine Neuanlage und kein weiterer Modellaufruf.
    # Eine Aktenbezeichnung muss als Tag oder echte Suchphrase vorkommen. Zuordnungen
    # bleiben ausdruecklich optional; Begriffe im Volltext sind nur ein Hinweis.
    rows = (
        await session.execute(
            text(
                "with matched_rules as (select r.collection_id, r.add_tags from "
                "household_document_automation_rules r join household_documents d "
                "on d.household_id = r.household_id and d.id = :document_id "
                "where r.household_id = :household_id and r.active and "
                f"{rule_match_sql()}), candidates as (select c.id, c.name, case "
                "when exists (select 1 from matched_rules r where r.collection_id = c.id) "
                "then 'rule' "
                "when lower(btrim(c.name)) = any(cast(:tags as text[])) then 'tag' "
                "when numnode(phraseto_tsquery('german', c.name)) > 0 and "
                "to_tsvector('german', d.title || ' ' || d.original_filename) "
                "@@ phraseto_tsquery('german', c.name) then 'title' "
                "when numnode(phraseto_tsquery('german', c.name)) > 0 and "
                "d.search_vector @@ phraseto_tsquery('german', c.name) then 'text' end as reason "
                "from household_document_collections c join household_documents d "
                "on d.household_id = c.household_id and d.id = :document_id "
                "where c.household_id = :household_id and c.kind = 'manual' "
                "and not exists (select 1 from household_document_collection_members m "
                "where m.household_id = c.household_id and m.collection_id = c.id "
                "and m.document_id = d.id)), selected as (select id, name, reason from candidates "
                "where reason is not null order by case reason "
                "when 'rule' then 0 when 'tag' then 1 "
                "when 'title' then 2 else 3 end, lower(name), id limit 5) "
                "select id, name, reason, null::varchar(48)[] as rule_tags from selected "
                "union all select null::uuid, null::text, null::text, add_tags from matched_rules "
                "where cardinality(add_tags) > 0"
            ),
            {
                "household_id": str(household_id),
                "document_id": str(document.id),
                "tags": [value.strip().lower() for value in [*document.tags, *extra_tags]],
            },
        )
    ).all()
    suggestions = [
        HouseholdDocumentFilingCollectionSuggestion(
            collection_id=row.id, collection_name=row.name, reason=row.reason
        )
        for row in rows
        if row.id is not None
    ]
    # UNION ALL garantiert keine Reihenfolge. Regelvorschläge immer zuerst;
    # die Reihenfolge der restlichen Akten bleibt deterministisch.
    rank = {"rule": 0, "tag": 1, "title": 2, "text": 3}
    suggestions.sort(
        key=lambda item: (rank[item.reason], item.collection_name.lower(), item.collection_id)
    )
    learned_tags = [tag for row in rows if row.id is None for tag in row.rule_tags]
    existing = normalize_document_tags(document.tags)
    seen = {tag.lower() for tag in existing}
    additions = [
        tag
        for tag in normalize_document_tags([*extra_tags, *sorted(learned_tags, key=str.lower)])
        if tag.lower() not in seen
    ]
    return suggestions, additions[: max(0, DOCUMENT_TAG_LIMIT - len(existing))]


def reliable_field(extraction: Mapping[str, Any] | None, key: str) -> str | None:
    """Nur bestaetigte oder belegte Felder nutzen; keine ungestuetzten Modellwerte."""
    if extraction is None:
        return None
    if extraction["status"] == "confirmed":
        values = extraction["confirmed_fields"] or {}
    elif extraction["status"] == "proposed":
        values = extraction["fields"] or {}
        evidence = (extraction["field_evidence"] or {}).get(key, {})
        if (
            not isinstance(evidence, dict)
            or evidence.get("verified") is not True
            or evidence.get("quote_matches_value") is False
            or f"field_low_confidence:{key}" in (extraction["warnings"] or [])
        ):
            return None
    else:
        return None
    value = values.get(key)
    return (" ".join(value.split()) or None) if isinstance(value, str) else None


def _title(document: HouseholdDocument, provider: str | None) -> str | None:
    kind = _TITLE_BY_TYPE.get(document.doc_type or "")
    # Nur Dateinamen-Titel vorschlagen zu ersetzen, nie einen Nutzer-Titel.
    original = (document.original_filename.rsplit(".", 1)[0].strip() or "Dokument")[:200]
    if not provider or not kind or document.title != original:
        return None
    date_suffix = f" · {document.document_date:%d.%m.%Y}" if document.document_date else ""
    candidate = f"{provider} – {kind}{date_suffix}"[:200].strip()
    return candidate if candidate != document.title else None


async def _policy_match(
    session: AsyncSession,
    household_id: UUID,
    provider: str | None,
    number: str | None,
) -> HouseholdDocumentFilingLinkSuggestion | None:
    # Dieselbe Normalisierung wie policy_number_norm im Schema.
    number_norm = re.sub(r"[^A-Za-z0-9]", "", number or "").upper()
    if number and len(number_norm) < 5:
        return None
    if not number_norm and not provider:
        return None
    condition = (
        "policy_number_norm = :number"
        if number_norm
        else "lower(btrim(insurer_name)) = lower(:provider)"
    )
    params = {"household_id": str(household_id), "number": number_norm, "provider": provider}
    rows = (
        await session.execute(
            text(
                "select id, coalesce(label, insurer_name) as label, insurer_name "
                "from insurance_policies where household_id = :household_id "
                f"and status <> 'entered_in_error' and {condition} limit 2"
            ),
            params,
        )
    ).all()
    if len(rows) != 1:
        return None
    row = rows[0]
    # Bei einer bekannten, widersprechenden Anbieterangabe lieber keinen
    # Vorschlag zeigen als eine fremde Police mit zufaellig gleicher Nummer.
    if provider and provider.casefold() != str(row.insurer_name).strip().casefold():
        return None
    return HouseholdDocumentFilingLinkSuggestion(
        entity_type="insurance_policy",
        entity_id=row.id,
        entity_label=row.label,
        reason="policy_number" if number_norm else "provider",
    )


async def _contract_match(
    session: AsyncSession, household_id: UUID, provider: str | None
) -> HouseholdDocumentFilingLinkSuggestion | None:
    if not provider:
        return None
    rows = (
        await session.execute(
            text(
                "select id, name from contracts where household_id = :household_id "
                "and merged_into_id is null and status <> 'not_a_contract' "
                "and (lower(btrim(provider_label)) = lower(:provider) "
                "or lower(btrim(name)) = lower(:provider)) limit 2"
            ),
            {"household_id": str(household_id), "provider": provider},
        )
    ).all()
    if len(rows) != 1:
        return None
    return HouseholdDocumentFilingLinkSuggestion(
        entity_type="contract",
        entity_id=rows[0].id,
        entity_label=rows[0].name,
        reason="provider",
    )


async def _health_suggestion(
    session: AsyncSession, household_id: UUID, document: HouseholdDocument
) -> HouseholdDocumentFilingHealthSuggestion:
    # Nur Personen, deren Belege der Nutzer verwalten darf: die Zuordnung
    # scheitert sonst an der Schreib-Policy.
    rows = (
        await session.execute(
            text(
                "select id, display_name from health_insured_persons "
                "where household_id = :household_id and is_active "
                "and coalesce(health_can_manage_person(id), false) "
                "order by lower(display_name), id"
            ),
            {"household_id": str(household_id)},
        )
    ).all()
    candidates = [
        HouseholdDocumentHealthCandidate(person_id=row.id, display_name=row.display_name)
        for row in rows
    ]
    preferred = document.health_suggested_person_id
    if preferred not in {item.person_id for item in candidates}:
        preferred = candidates[0].person_id if len(candidates) == 1 else None
    return HouseholdDocumentFilingHealthSuggestion(
        person_id=preferred,
        candidates=candidates,
        document_type=document.health_document_type,
    )


async def suggest_filing(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> HouseholdDocumentFilingSuggestions:
    document = await queries.get_document(session, household_id, document_id)
    if document.status != "ready" or document.filed_at is not None:
        return HouseholdDocumentFilingSuggestions()
    if document.health_suggested and document.health_person_id is None:
        # Ein moeglicher Gesundheitsbeleg gehoert in die Erstattungen; Akten,
        # Schlagworte und Verknuepfungen des DMS schlagen wir dafuer nicht vor.
        return HouseholdDocumentFilingSuggestions(
            health_person=await _health_suggestion(session, household_id, document)
        )

    tag = _TAG_BY_TYPE.get(document.doc_type or "")
    tags = [tag] if tag and not document.tags else []
    collections, tags = await _collection_suggestions(session, household_id, document, tags)
    if document.doc_type not in FIELD_DOC_TYPES:
        link = (
            await _transaction_match(session, household_id, document)
            if document.doc_type in _INVOICE_TYPES
            else None
        )
        return HouseholdDocumentFilingSuggestions(tags=tags, link=link, collections=collections)

    latest = (
        await session.execute(
            text(
                "select status, fields, confirmed_fields, field_evidence, warnings "
                "from household_document_extractions where household_id = :household_id "
                "and document_id = :document_id order by created_at desc limit 1"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    extraction = dict(latest._mapping) if latest is not None else None
    provider = reliable_field(extraction, "provider")
    number = reliable_field(extraction, "contract_number")
    link = None
    if not document.link_count:
        if document.doc_type == "policy":
            link = await _policy_match(session, household_id, provider, number)
        elif document.doc_type == "price_change":
            if number:
                link = await _policy_match(session, household_id, provider, number)
            if link is None:
                link = await _contract_match(session, household_id, provider)
        else:
            link = await _contract_match(session, household_id, provider)
    return HouseholdDocumentFilingSuggestions(
        title=_title(document, provider), tags=tags, link=link, collections=collections
    )
