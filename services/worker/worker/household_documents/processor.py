"""Verarbeitung eines Haushaltsdokuments.

Ablauf je Dokument:

1. Datei aus der Ablage (HOUSEHOLD_DOCUMENTS_*).
2. Lesen mit der Pipeline der Gesundheitsbelege (worker.health_documents):
   Textebene (PyMuPDF), sonst OCR (Tesseract), sonst Bildlesung - die nur,
   wenn die KI im Haushalt an ist UND das Modell Bilder liest. Dieselben
   Bedingungen wie dort, weil es derselbe Code ist.
3. Dokumenttyp: zuerst die Stichwortregeln (rules.py); ist die Regel unsicher
   und die KI an, entscheidet das Modell. Eine Nutzerangabe gewinnt immer.
4. Gesundheitsbeleg? (health_detection.py, ohne KI). Ein sicherer Treffer
   wird als Erstattungsbeleg uebernommen, ein unsicherer vorgeschlagen
   (health_bridge.py) - in derselben Transaktion wie der Status ready, damit
   der Text nie als allgemeines Dokument sichtbar ist. Gesundheitsbelege gehen
   nicht an das Vertragsfeld-Modell; ihre Auslese macht die PKV-Pipeline.
5. Vertragsfelder nur bei contract, price_change, policy und nur mit KI
   (worker/ai/household_document_fields.py). Ohne KI: Status ready mit Text,
   Felder ausdruecklich leer, keine Fehlermeldung.
6. Fundstellen: Suche des Zitats bzw. Werts in den gelesenen Woertern
   (evidence.py) - Koordinaten des Modells werden nie uebernommen.

Der Worker verbindet sich ohne RLS (worker/db.py); jede Anweisung filtert
deshalb ausdruecklich nach household_id.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import datetime
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any
from uuid import UUID

from app import llm
from app.core.config import get_settings
from app.llm import reasons
from app.schemas.household_document import CONTRACT_FIELD_KEYS, FIELD_DOC_TYPES, ContractFields
from app.services import household_document_duplicates as duplicates
from app.services.household_document_storage import (
    HouseholdDocumentStorage,
    HouseholdDocumentStorageError,
)
from pydantic import ValidationError
from sqlalchemy import Row, text
from sqlalchemy.ext.asyncio import AsyncSession

from worker.ai import household_document_fields as model_fields
from worker.health_documents import reading
from worker.health_documents.processor import _ModelContext, _read_pages
from worker.household_documents import evidence, health_bridge, rules

logger = logging.getLogger(__name__)

# Ab dieser Textlaenge wird der Inhaltsvektor ohne Positionen gespeichert
# (strip): ein tsvector darf hoechstens 1 MB gross sein, und mehrere hundert
# Seiten Bedingungswerk kaemen sonst in die Naehe. Treffer findet die Suche
# weiterhin, nur die Naehe der Woerter zaehlt fuer die Rangfolge nicht mehr.
_STRIP_POSITIONS_FROM = 400_000
# Bricht ein Worker mitten im Dokument weg (Neustart, Zeitlimit des Actors von
# zwei Stunden), bliebe es fuer immer auf 'processing'.
_STALE_PROCESSING = "3 hours"
# Ein 'pending'-Dokument, dessen Nachricht verloren ging (Redis beim Hochladen
# nicht erreichbar), wird nach dieser Zeit erneut eingereiht.
_STALE_PENDING = "10 minutes"
_KNOWN_ERRORS = frozenset({"ocr_unavailable", "ocr_failed", "storage_object_missing"})
_NULLISH = frozenset({"", "null", "none", "nil", "n/a", "-", "--", "unbekannt", "nicht bekannt"})
_INTERVAL_WORDS = {
    "monthly": "monthly",
    "monatlich": "monthly",
    "quarterly": "quarterly",
    "vierteljaehrlich": "quarterly",
    "vierteljährlich": "quarterly",
    "quartalsweise": "quarterly",
    "half_yearly": "half_yearly",
    "halbjaehrlich": "half_yearly",
    "halbjährlich": "half_yearly",
    "semiannual": "half_yearly",
    "yearly": "yearly",
    "jaehrlich": "yearly",
    "jährlich": "yearly",
    "annual": "yearly",
}


async def _report(stage: str, message: str) -> None:
    logger.debug("Haushaltsdokument: %s (%s)", message, stage)


async def _not_cancelled() -> bool:
    return False


async def _model_context(session: AsyncSession, household_id: UUID) -> _ModelContext | None:
    """KI-Anbindung - None nur, wenn die KI im Haushalt aus ist (bewusste Wahl,
    kein Fehlschlag). Dann spricht llm.resolve_target keinen Server an."""
    settings = await llm.load_settings(session, household_id)
    found = await llm.resolve_target(settings)
    if found.reason_code == reasons.AI_DISABLED:
        return None
    return _ModelContext(
        settings=settings,
        scope=llm.CallScope(
            session=session,
            household_id=household_id,
            stage=model_fields.LLM_STAGE,
            prompt_version=model_fields.EXTRACTOR_VERSION,
        ),
        target=found.target,
        unavailable=(found.reason_code or reasons.MODEL_UNAVAILABLE)
        if found.target is None
        else None,
    )


# ---------------------------------------------------------------- Felder pruefen


def _amount(value: Any) -> tuple[int, bool]:
    """Betrag in Cent und ob die Einheit angenommen wurde (Euro statt Cent)."""
    if isinstance(value, bool):
        raise ValueError("bool")
    if isinstance(value, int):
        return value, False
    if isinstance(value, float):
        if value.is_integer():
            return int(value), False
        return int((Decimal(str(value)) * 100).quantize(Decimal(1), ROUND_HALF_UP)), True
    compact = re.sub(r"[^0-9,.-]", "", str(value))
    if "," in compact:
        compact = compact.replace(".", "").replace(",", ".")
    try:
        euros = Decimal(compact)
    except InvalidOperation as exc:
        raise ValueError("amount") from exc
    return int((euros * 100).quantize(Decimal(1), ROUND_HALF_UP)), True


def _date(value: Any) -> str:
    raw = str(value).strip()
    for pattern in ("%Y-%m-%d", "%d.%m.%Y", "%d.%m.%y"):
        try:
            return datetime.strptime(raw, pattern).date().isoformat()
        except ValueError:
            continue
    raise ValueError("date")


def _integer(value: Any) -> int:
    if isinstance(value, bool):
        raise ValueError("bool")
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    match = re.fullmatch(r"\s*(\d+)\s*", str(value))
    if match is None:
        raise ValueError("integer")
    return int(match.group(1))


def _coerce(key: str, value: Any, warnings: list[str]) -> Any:
    if key == "amount_minor":
        amount, assumed = _amount(value)
        if assumed:
            warnings.append("amount_unit_assumed")
        return amount
    if key in {"start_date", "price_guarantee_until", "next_cancellation_date"}:
        return _date(value)
    if key in {"minimum_term_months", "notice_period_days"}:
        return _integer(value)
    if key == "interval":
        interval = _INTERVAL_WORDS.get(str(value).strip().casefold())
        if interval is None:
            raise ValueError("interval")
        return interval
    cleaned = " ".join(str(value).split())
    if not cleaned:
        raise ValueError("empty")
    return cleaned


def _nullish(value: Any) -> Any:
    if isinstance(value, str) and value.strip().casefold() in _NULLISH:
        return None
    return value


def clean_fields(raw: dict[str, Any]) -> tuple[dict[str, Any], dict[str, str | None], list[str]]:
    """Modellfelder -> geprueftes Feldobjekt, Zitate, Warnungen.

    Jedes Feld wird einzeln gegen ContractFields geprueft: ein unbrauchbarer
    Wert wird null (field_invalid:<feld>) und reisst die anderen nicht mit.
    """
    values: dict[str, Any] = dict.fromkeys(CONTRACT_FIELD_KEYS)
    quotes: dict[str, str | None] = dict.fromkeys(CONTRACT_FIELD_KEYS)
    warnings: list[str] = []
    for key in CONTRACT_FIELD_KEYS:
        entry = raw.get(key)
        if isinstance(entry, dict):
            value, quote = entry.get("value"), entry.get("quote")
        else:
            value, quote = entry, None
        value = _nullish(value)
        if value is None:
            continue
        try:
            coerced = _coerce(key, value, warnings)
            checked = ContractFields.model_validate({key: coerced}).model_dump(mode="json")[key]
        except (ValueError, TypeError, ValidationError):
            warnings.append(f"field_invalid:{key}")
            continue
        values[key] = checked
        quote = _nullish(quote)
        if quote is not None:
            quotes[key] = " ".join(str(quote).split()) or None
    return values, quotes, warnings


def empty_fields() -> dict[str, Any]:
    return dict.fromkeys(CONTRACT_FIELD_KEYS)


# ---------------------------------------------------------------- Lauf


async def _claim(session: AsyncSession, document_id: UUID) -> Row[Any] | None:
    row = (
        await session.execute(
            text(
                "update household_documents set status = 'processing', error = null "
                "where id = :id and status = 'pending' "
                "returning id, household_id, storage_key, mime_type, doc_type, doc_type_source, "
                "health_person_id, health_detection, uploaded_by, original_filename, title"
            ),
            {"id": str(document_id)},
        )
    ).first()
    await session.commit()
    return row


async def _fail(session: AsyncSession, row: Row[Any], code: str) -> None:
    # Nur den eigenen Lauf beenden (status = 'processing'): hat ein zweiter
    # Lauf das Dokument inzwischen fertig gemacht, bleibt es fertig.
    await session.execute(
        text(
            "update household_documents set status = 'failed', error = :code, "
            "processed_at = now() where id = :id and household_id = :household_id "
            "and status = 'processing'"
        ),
        {"code": code, "id": str(row.id), "household_id": str(row.household_id)},
    )


async def _store_pages(
    session: AsyncSession, household_id: UUID, document_id: UUID, pages: list[reading.PageReading]
) -> None:
    params = {"household_id": str(household_id), "document_id": str(document_id)}
    await session.execute(
        text(
            "delete from household_document_pages "
            "where document_id = :document_id and household_id = :household_id"
        ),
        params,
    )
    await session.execute(
        text(
            "insert into household_document_pages (household_id, document_id, page_number, "
            "method, rotation, width, height, text, words, warnings) values (:household_id, "
            ":document_id, :page_number, :method, :rotation, :width, :height, :text, "
            "cast(:words as jsonb), cast(:warnings as jsonb))"
        ),
        [
            {
                **params,
                "page_number": page.number,
                "method": page.method,
                "rotation": page.rotation if page.rotation in (0, 90, 180, 270) else 0,
                "width": page.width or None,
                "height": page.height or None,
                "text": evidence.page_text(page),
                "words": json.dumps(evidence.words_payload(page), ensure_ascii=False),
                "warnings": json.dumps(page.warnings, ensure_ascii=False),
            }
            for page in pages
        ],
    )


async def _run(session: AsyncSession, row: Row[Any]) -> health_bridge.Applied | None:
    """Liest und bewertet das Dokument. Liefert das Ergebnis der
    Gesundheitserkennung, falls sie lief."""
    household_id = UUID(str(row.household_id))
    document_id = UUID(str(row.id))
    content = await HouseholdDocumentStorage(get_settings()).get(str(row.storage_key))
    context = await _model_context(session, household_id)
    pages, read_warnings = await _read_pages(
        content, str(row.mime_type), context, _report, _not_cancelled
    )
    texts = [evidence.page_text(page) for page in pages]
    full_text = "\n\n".join(texts)

    user_type = str(row.doc_type) if row.doc_type_source == "user" and row.doc_type else None
    guess = rules.classify(full_text)
    final_type = user_type or (guess.doc_type if guess.confident else None)
    warnings: list[str] = list(read_warnings)

    # Ein Upload aus Erstattungen traegt den Marker schon; sonst entscheidet
    # die Erkennung. Beides vor dem Modellaufruf: ein Gesundheitsbeleg geht
    # nicht an das Vertragsfeld-Modell.
    detection = None
    if health_bridge.should_detect(row.health_person_id, row.health_detection):
        detection = health_bridge.detect(
            texts,
            await health_bridge.load_context(session, household_id),
            filename=str(row.original_filename or ""),
            title=str(row.title or ""),
            page_count=len(pages),
            user_doc_type=user_type,
            # Hochgeladen in eine Quellakte fuer Erstattungen?
            designated=await health_bridge.in_source_folder(session, household_id, document_id),
        )
    health_document = row.health_person_id is not None or (
        detection is not None and detection.is_health
    )

    reply: model_fields.ModelReply | None = None
    ai_on = context is not None
    if (
        context is not None
        and not health_document
        and (final_type is None or final_type in FIELD_DOC_TYPES)
    ):
        if context.target is None:
            reply = model_fields.ModelReply(None, reason=context.unavailable)
        else:
            reply = await model_fields.ask_model(
                context.settings, context.target, context.scope, pages, known_type=final_type
            )

    guess_type, guess_source = guess.doc_type or "other", "rule"
    if final_type is None and reply is not None and reply.doc_type is not None:
        guess_type, guess_source = reply.doc_type, "model"
    elif guess.confident and reply is not None and reply.doc_type not in {None, guess.doc_type}:
        # Regel sicher, Modell anderer Meinung: die Regel bleibt, die Pruefung
        # bekommt den Hinweis.
        warnings.append(f"doc_type_conflict:{guess.doc_type}/{reply.doc_type}")
    effective_type = user_type or guess_type

    values = empty_fields() if effective_type in FIELD_DOC_TYPES else {}
    evidence_map: dict[str, Any] = {"_pages": evidence.page_summaries(pages)}
    model_name = reply.model_name if reply is not None else None
    if health_document:
        values = {}
        status, reason = "skipped", "health_document"
    elif not ai_on:
        status, reason = "skipped", reasons.AI_DISABLED
    elif effective_type not in FIELD_DOC_TYPES:
        status, reason = "skipped", "not_applicable"
    elif reply is None or reply.reason is not None:
        status = "failed"
        reason = (reply.reason if reply else None) or reasons.MODEL_OUTPUT_UNUSABLE
        warnings.append(reason)
    else:
        status, reason = "proposed", None
        values, quotes, field_warnings = clean_fields(reply.fields)
        evidence_map, evidence_warnings = evidence.build_field_evidence(
            values, quotes, pages, source="ai"
        )
        warnings.extend(field_warnings + evidence_warnings)
    if reply is not None and reply.partial:
        warnings.append(f"model_input_partial:{reply.pages_sent}/{reply.pages_total}")

    document_date = rules.guess_document_date(texts[0] if texts else "")
    await _store_pages(session, household_id, document_id, pages)
    # Gleicher Inhalt = deterministisches Duplikat (household_document_duplicates).
    digest = duplicates.content_digest(texts)
    await session.execute(
        text(
            "update household_documents set status = 'ready', error = null, "
            "page_count = :page_count, processed_at = now(), "
            "content_vector = case when length(:text) > :strip_from "
            "  then strip(to_tsvector('german', :text)) else to_tsvector('german', :text) end, "
            "doc_type = case when doc_type_source = 'user' then doc_type else :doc_type end, "
            "doc_type_source = case when doc_type_source = 'user' then doc_type_source "
            "  else :doc_type_source end, "
            "document_date_source = case when document_date is null "
            "  and cast(:document_date as date) is not null then 'rule' "
            "  else document_date_source end, "
            "document_date = coalesce(document_date, :document_date), "
            "content_digest = :digest "
            "where id = :id and household_id = :household_id"
        ),
        {
            "digest": digest,
            "page_count": len(pages),
            "text": full_text,
            "strip_from": _STRIP_POSITIONS_FROM,
            "doc_type": guess_type,
            "doc_type_source": guess_source,
            "document_date": document_date,
            "id": str(document_id),
            "household_id": str(household_id),
        },
    )
    await session.execute(
        text(
            "insert into household_document_extractions (household_id, document_id, "
            "extractor_version, status, reason, doc_type_guess, doc_type_source, model_name, "
            "fields, field_evidence, warnings) values (:household_id, :document_id, "
            ":extractor_version, :status, :reason, :doc_type_guess, :doc_type_source, "
            ":model_name, cast(:fields as jsonb), cast(:evidence as jsonb), "
            "cast(:warnings as jsonb))"
        ),
        {
            "household_id": str(household_id),
            "document_id": str(document_id),
            "extractor_version": model_fields.EXTRACTOR_VERSION,
            "status": status,
            "reason": reason,
            "doc_type_guess": guess_type,
            "doc_type_source": guess_source,
            "model_name": model_name,
            "fields": json.dumps(values, ensure_ascii=False),
            "evidence": json.dumps(evidence_map, ensure_ascii=False),
            "warnings": json.dumps(list(dict.fromkeys(warnings)), ensure_ascii=False),
        },
    )
    if detection is None:
        return None
    return await health_bridge.apply(
        session,
        household_id=household_id,
        document_id=document_id,
        uploaded_by=UUID(str(row.uploaded_by)) if row.uploaded_by else None,
        detection=detection,
    )


def _wake_ai_queue(household_id: UUID) -> None:
    """Weckt die KI-Warteschlange fuer die eben eingereihte PKV-Auslese.
    Klappt das nicht, weckt recover_ai_task_queues sie binnen einer Minute."""
    try:
        from worker.actors import drain_ai_task_queue

        drain_ai_task_queue.send(str(household_id))
    except Exception:
        logger.warning("KI-Warteschlange nicht sofort geweckt", exc_info=True)


async def process_document(session: AsyncSession, document_id: UUID) -> str:
    """Verarbeitet ein Dokument im Status 'pending'. Gibt das Ergebnis zurueck:
    'ready', 'failed' oder 'skipped' (nicht wartend - schon verarbeitet, schon
    in Arbeit oder geloescht)."""
    row = await _claim(session, document_id)
    if row is None:
        return "skipped"
    try:
        applied = await _run(session, row)
        await session.commit()
        if applied is not None and applied.task_enqueued:
            _wake_ai_queue(UUID(str(row.household_id)))
        return "ready"
    except Exception as exc:
        await session.rollback()
        if isinstance(exc, FileNotFoundError):
            code = "storage_object_missing"
        elif isinstance(exc, HouseholdDocumentStorageError):
            code = "storage_unavailable"
        elif isinstance(exc, RuntimeError) and str(exc) in _KNOWN_ERRORS:
            code = str(exc)
        else:
            code = "processing_failed"
        # Kein Dokumentinhalt im Log - nur Kennung, Code und Ausnahmeart.
        logger.warning(
            "Haushaltsdokument %s nicht verarbeitet: %s (%s)",
            document_id,
            code,
            type(exc).__name__,
            exc_info=code == "processing_failed",
        )
        await _fail(session, row, code)
        await session.commit()
        return "failed"


async def recover_stale(session: AsyncSession) -> list[UUID]:
    """Beendet haengende Verarbeitungen und nennt wartende Dokumente, deren
    Nachricht verloren gegangen ist (zum erneuten Einreihen)."""
    await session.execute(
        text(
            "update household_documents set status = 'failed', error = 'processing_interrupted', "
            "processed_at = now() where status = 'processing' "
            f"and updated_at < now() - interval '{_STALE_PROCESSING}'"
        )
    )
    rows = (
        await session.execute(
            text(
                "update household_documents set updated_at = now() where status = 'pending' "
                f"and updated_at < now() - interval '{_STALE_PENDING}' returning id"
            )
        )
    ).all()
    return [UUID(str(row.id)) for row in rows]


async def empty_storage_trash(session: AsyncSession, *, batch: int = 500) -> int:
    """Loescht Dateien geloeschter Dokumente aus der Ablage.

    Nur Schluessel, auf die keine Zeile mehr zeigt: ein per Sicherung wieder
    eingespielter Datensatz traegt denselben Schluessel und behaelt seine Datei.
    Ein Fehlschlag der Ablage laesst den Eintrag fuer den naechsten Lauf stehen.
    """
    await session.execute(
        text(
            "delete from household_document_storage_trash t where exists ("
            "select 1 from household_documents d where d.storage_key = t.storage_key)"
        )
    )
    keys = [
        str(row.storage_key)
        for row in (
            await session.execute(
                text(
                    "select storage_key from household_document_storage_trash "
                    "order by deleted_at limit :batch"
                ),
                {"batch": batch},
            )
        ).all()
    ]
    storage = HouseholdDocumentStorage(get_settings())
    removed: list[str] = []
    for key in keys:
        try:
            await storage.delete(key)
        except HouseholdDocumentStorageError:
            logger.warning("Datei eines geloeschten Haushaltsdokuments bleibt vorerst liegen")
            continue
        removed.append(key)
    if removed:
        await session.execute(
            text("delete from household_document_storage_trash where storage_key = any(:keys)"),
            {"keys": removed},
        )
    return len(removed)
