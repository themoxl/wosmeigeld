"""Deterministische Duplikate im Haushalts-DMS - ohne KI.

Signale, immer im selben Bereich (allgemein bzw. dieselbe Person):
  * gleiche Datei (sha256)
  * gleicher Inhalt (content_digest: SHA-256 des normalisierten Seitentexts,
    bei der Verarbeitung berechnet; NULL bei zu wenig Text)
  * das Urteil von Erstattungen: Uebernahme mit Ergebnis duplicate (gleiche
    Datei schon als Beleg) oder eine Facette processing_status=duplicate
    (gleicher fachlicher Fingerabdruck)

Welches Dokument bleibt (in dieser Reihenfolge):
  1. das mit einer Facette, die kein Duplikat ist
  2. das mit Investition: Verknuepfungen, Wiedervorlagen, Akten von Nutzer
     oder Umzug, Nutzertitel, neue/alte Fassung
  3. das mit dem laengeren Text
  4. das aeltere

Markiert wird nur ein Dokument ohne Investition; sonst bleibt es beim Hinweis
possible_duplicate_of. Facetten fasst dieser Baustein nie an - bei zwei
echten Facetten entscheidet Erstattungen. Ein Paar, zu dem der Nutzer "Kein
Duplikat" gesagt hat, wird nie wieder markiert; ein schlichtes Rueckgaengig
(Dokument oder Lauf) ist kein solches Urteil - auf neue Anfrage markiert die
Ablage das Paar wieder.

Laeuft im Worker ohne RLS (darum nennt jede Abfrage den Haushalt) und in
der API unter RLS.
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

# Unter so vielen Zeichen normalisierten Texts ist ein Inhaltsabgleich zu
# unsicher (Deckblaetter, Fotos ohne Text).
DIGEST_MIN_CHARS = 200
_WORD = re.compile(r"\w+")


def content_digest(texts: Sequence[str]) -> str | None:
    """SHA-256 des normalisierten Gesamttexts: NFKC, casefold, nur Wortzeichen
    mit einfachem Abstand - unabhaengig von Zeilenumbruch, OCR-Leerraum und
    Satzzeichen."""
    folded = unicodedata.normalize("NFKC", "\n".join(texts)).casefold()
    normalized = " ".join(_WORD.findall(folded))
    if len(normalized) < DIGEST_MIN_CHARS:
        return None
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Verdict:
    """Ergebnis fuer ein Dokument: Duplikat von original_id (mark) oder nur
    ein Hinweis (mark False, weil das Dokument Investition hat)."""

    original_id: UUID
    mark: bool
    signal: str


# Kandidaten im selben Bereich: gleiche Datei, gleicher Inhalt oder das
# Urteil von Erstattungen. Nur fertige, nicht selbst als Duplikat markierte
# Dokumente; offene Gesundheitsvorschlaege bleiben aussen vor.
_CANDIDATES = """
with doc as (
  select d.id, d.household_id, d.sha256, d.content_digest, d.health_person_id,
         d.health_detection
  from household_documents d
  where d.household_id = :household_id and d.id = :document_id
),
verdict as (
  -- Uebernahme: dieselbe Datei liegt schon als Beleg dieser Person vor.
  select f.household_document_id as id, 'reimbursement' as signal
  from doc join reimbursement_documents f
    on f.household_id = doc.household_id
   and f.id::text = doc.health_detection->>'duplicate_of'
  where doc.health_detection->>'outcome' = 'duplicate'
  union all
  -- Facette mit gleichem fachlichem Fingerabdruck: das erste echte Original.
  select (select o.household_document_id from reimbursement_documents o
          where o.household_id = f.household_id and o.insured_person_id = f.insured_person_id
            and o.semantic_fingerprint = f.semantic_fingerprint and o.id <> f.id
            and o.processing_status <> 'duplicate' and o.household_document_id is not null
          order by o.created_at, o.id limit 1), 'reimbursement'
  from doc join reimbursement_documents f
    on f.household_id = doc.household_id and f.household_document_id = doc.id
  where f.processing_status = 'duplicate' and f.semantic_fingerprint is not null
)
select c.id, c.created_at,
  case when c.sha256 = doc.sha256 then 'sha256'
       when c.content_digest = doc.content_digest then 'content'
       else 'reimbursement' end as signal
from doc join household_documents c
  on c.household_id = doc.household_id and c.id <> doc.id
where c.status = 'ready' and c.duplicate_of_id is null
  and c.health_person_id is not distinct from doc.health_person_id
  and coalesce(c.health_detection->>'outcome', '') <> 'suggested'
  and (c.sha256 = doc.sha256
       or (doc.content_digest is not null and c.content_digest = doc.content_digest)
       or c.id in (select v.id from verdict v where v.id is not null))
  -- "Kein Duplikat": der Nutzer hat die Markierung des Paares ausdruecklich
  -- verworfen (in beide Richtungen). Ein schlichtes Rueckgaengig zaehlt nicht.
  and not exists (
    select 1 from household_document_ai_changes m
    join household_document_ai_changes r
      on r.household_id = m.household_id and r.reverts_change_id = m.id
    where m.household_id = doc.household_id and m.kind = 'duplicate_marked'
      and r.after->>'not_duplicate' = 'true'
      and ((m.document_id = doc.id and m.after->>'duplicate_of_id' = c.id::text)
        or (m.document_id = c.id and m.after->>'duplicate_of_id' = doc.id::text)))
order by c.created_at, c.id
"""

# Rangmerkmale je Dokument (fuer die Wahl, welches bleibt).
_RANKS = """
select d.id, d.created_at,
  exists (select 1 from reimbursement_documents f
          where f.household_id = d.household_id and f.household_document_id = d.id
            and f.processing_status <> 'duplicate') as real_facet,
  (exists (select 1 from household_document_links l
           where l.household_id = d.household_id and l.document_id = d.id)
   or exists (select 1 from household_document_reminders r
              where r.household_id = d.household_id and r.document_id = d.id)
   or exists (select 1 from household_document_collection_members m
              where m.household_id = d.household_id and m.document_id = d.id
                and m.origin in ('user', 'migration'))
   or d.title_source = 'user'
   or d.supersedes_id is not null
   or exists (select 1 from household_documents n
              where n.household_id = d.household_id and n.supersedes_id = d.id)) as invested,
  coalesce((select sum(char_length(p.text)) from household_document_pages p
            where p.household_id = d.household_id and p.document_id = d.id), 0) as text_length
from household_documents d
where d.household_id = :household_id and d.id = any(cast(:ids as uuid[]))
"""


async def find(session: AsyncSession, household_id: UUID, document_id: UUID) -> Verdict | None:
    """Ist dieses Dokument ein Duplikat? None, wenn es bleibt oder nichts passt."""
    params = {"household_id": str(household_id), "document_id": str(document_id)}
    candidates = (await session.execute(text(_CANDIDATES), params)).all()
    if not candidates:
        return None
    signals = {str(row.id): str(row.signal) for row in candidates}
    ids = [str(document_id), *signals]
    ranks = {
        str(row.id): row
        for row in (
            await session.execute(
                text(_RANKS), {"household_id": str(household_id), "ids": ids}
            )
        ).all()
    }
    me = ranks.get(str(document_id))
    if me is None:
        return None

    def key(row: Any) -> tuple[bool, bool, int, float, str]:
        # Hoeher ist besser; aelter gewinnt bei Gleichstand.
        return (
            bool(row.real_facet),
            bool(row.invested),
            int(row.text_length),
            -float(row.created_at.timestamp()),
            str(row.id),
        )

    keeper = max(ranks.values(), key=key)
    if str(keeper.id) == str(document_id):
        return None
    signal = signals.get(str(keeper.id), "sha256")
    # Zwei echte Facetten: Erstattungen entscheidet, hier nur ein Hinweis.
    mark = not bool(me.invested) and not bool(me.real_facet)
    return Verdict(UUID(str(keeper.id)), mark, signal)
