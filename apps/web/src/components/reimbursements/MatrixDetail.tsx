import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { PageEvidenceViewer, type EvidenceHighlight } from "../documents/PageEvidenceViewer";
import type {
  CheckKey,
  CheckReviewInput,
  MatchSuggestion,
  SuggestionDecision,
  SuggestionReject,
} from "../../lib/reimbursementsApi";
import { EvidenceCrop } from "./EvidenceCrop";
import { ReceiptRegroupEditor } from "./ReceiptRegroupEditor";
import {
  bookingsOf,
  CHECK_KEYS,
  CHECK_LABELS,
  CHECK_STATUS,
  checkOf,
  checkSides,
  closingReviews,
  evidenceTarget,
  groupingText,
  judgeable,
  locationOf,
  pageRanges,
  pagesOf,
  ROLE_NAMES,
  showRole,
  sourceLabel,
  sourceReason,
  sourceShort,
  sourceState,
  sourceTitle,
  statusText,
  VALUE_LABELS,
  type CheckPoint,
  type CheckSide,
  type MatrixDocument,
  type MatrixRow,
  type ShowTarget,
  type StatementRef,
  type ValueKey,
} from "./matrixModel";

/**
 * Detailansicht der Prüfmatrix: die Prüfpunkte eines Falls. Oben die Quellen
 * (Beleg, Abrechnung, Konto), darunter je Prüfpunkt das Regel-Ergebnis, die
 * beiden verglichenen Werte als Ausschnitt und das Urteil des Prüfers
 * (Passt / Feststellung). Der Betrachter zeigt die ganze Seite mit der
 * Fundstelle. Tastatur außerhalb von Eingabefeldern: J = Passt,
 * N = Feststellung, ←/→ = voriger/nächster offener Prüfpunkt, Esc schließt.
 */

export interface CheckReviewOptions {
  /** Den Fall zugleich abschließen. */
  closeCase?: boolean;
}

export interface MatrixDetailProps {
  row: MatrixRow;
  /** Der gewählte Prüfpunkt. */
  check: CheckKey;
  /** Was der Betrachter zeigt; null: die erste Seite des Prüfpunkts. */
  show: ShowTarget | null;
  /** Zählt hoch, wenn der Kontoeingang ins Bild soll. */
  bankCue: number;
  documents: ReadonlyMap<string, MatrixDocument>;
  suggestions: MatchSuggestion[];
  money: (value: number) => string;
  formatDate: (value: string) => string;
  loadPage: (documentId: string, page: number) => Promise<Blob>;
  loadEvidence: (documentId: string) => Promise<Record<string, unknown>>;
  onCheck: (check: CheckKey) => void;
  onShow: (target: ShowTarget) => void;
  /** Voriger (-1) / nächster (1) offener Prüfpunkt in der Matrix. */
  onStep: (direction: 1 | -1) => void;
  /** Nach einem Urteil weiter: "check" überspringt den Punkt, "case" den ganzen Fall. */
  onAdvance: (from: CheckPoint, scope: "check" | "case") => void;
  onCheckReview: (
    caseId: string,
    reviews: CheckReviewInput[],
    options?: CheckReviewOptions,
  ) => Promise<void>;
  onReview: (caseId: string, checked: boolean, note: string | null) => Promise<void>;
  onAccept?: (decision: SuggestionDecision) => Promise<void>;
  onReject?: (reject: SuggestionReject) => Promise<void>;
  onUnlink?: (statement: StatementRef) => Promise<void>;
  onOpenCase?: (caseId: string) => void;
  onRegroup?: (documentId: string, groups: number[][]) => Promise<void>;
  onClose: () => void;
}

/** Fokus in einem Eingabefeld: dort gehören die Tasten dem Feld. */
function typing(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(target.closest("input, textarea, select, [contenteditable='true']"))
  );
}

export function MatrixDetail({
  row,
  check,
  show,
  bankCue,
  documents,
  suggestions,
  money,
  formatDate,
  loadPage,
  loadEvidence,
  onCheck,
  onShow,
  onStep,
  onAdvance,
  onCheckReview,
  onReview,
  onAccept,
  onReject,
  onUnlink,
  onOpenCase,
  onRegroup,
  onClose,
}: MatrixDetailProps) {
  const receipt = row.receipt;
  const caseId = receipt.case_id;
  const receiptDoc = receipt.document_id;
  const statementDoc = receipt.statement_document_id;
  const [evidence, setEvidence] = useState<Record<string, Record<string, unknown>>>({});
  const [caseNote, setCaseNote] = useState(receipt.review_note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [regrouping, setRegrouping] = useState(false);
  const noteRef = useRef<HTMLInputElement>(null);
  const bankRef = useRef<HTMLElement>(null);

  // Fundstellen beider Dokumente: Ausschnitte und Betrachter brauchen sie zugleich.
  useEffect(() => {
    let alive = true;
    for (const id of [receiptDoc, statementDoc]) {
      if (!id) continue;
      loadEvidence(id)
        .then((value) => alive && setEvidence((current) => ({ ...current, [id]: value })))
        .catch(() => alive && setEvidence((current) => ({ ...current, [id]: {} })));
    }
    return () => {
      alive = false;
    };
  }, [receiptDoc, statementDoc, loadEvidence]);

  const loaders = useMemo(
    () => ({
      receipt: receiptDoc ? (page: number) => loadPage(receiptDoc, page) : null,
      statement: statementDoc ? (page: number) => loadPage(statementDoc, page) : null,
    }),
    [receiptDoc, statementDoc, loadPage],
  );

  /** Fundstelle eines Werts: Dokument, Seite und (falls gelesen) Kasten. */
  const locate = (value: ValueKey) => {
    const target = evidenceTarget(receipt, value);
    if (!target?.documentId) return null;
    const location = locationOf(evidence[target.documentId], target.keys);
    return { role: target.role, location, page: location?.page_number ?? target.fallbackPage };
  };

  const current = checkOf(receipt, check);
  const sides = checkSides(receipt, check);
  const firstDocumentSide = sides.find(
    (side): side is Extract<CheckSide, { kind: "value" }> =>
      side.kind === "value" && locate(side.value) !== null,
  );
  const target: ShowTarget | null =
    show ??
    (firstDocumentSide
      ? {
          role: locate(firstDocumentSide.value)?.role ?? "statement",
          value: firstDocumentSide.value,
          page: null,
        }
      : receiptDoc
        ? showRole("receipt")
        : statementDoc
          ? showRole("statement")
          : receipt.bookings.length > 0
            ? { role: "bank" }
            : null);

  // Betrachter: Seite der Fundstelle (oder die verlangte), bei neuem Ziel neu.
  const viewerDoc =
    target && target.role !== "bank"
      ? target.role === "receipt"
        ? receiptDoc
        : statementDoc
      : null;
  const viewerMeta = viewerDoc ? documents.get(viewerDoc) : undefined;
  const viewerLoad =
    target?.role === "receipt"
      ? loaders.receipt
      : target?.role === "statement"
        ? loaders.statement
        : null;
  const located = target && target.role !== "bank" ? locate(target.value) : null;
  const startPage = target && target.role !== "bank" ? (target.page ?? located?.page ?? 1) : 1;
  const pagingKey = `${viewerDoc ?? ""}:${startPage}`;
  const [paging, setPaging] = useState({ key: pagingKey, page: startPage });
  let page = paging.page;
  if (paging.key !== pagingKey) {
    setPaging({ key: pagingKey, page: startPage });
    page = startPage;
  }
  const highlights: EvidenceHighlight[] =
    target && target.role !== "bank" && located?.location?.page_number === page
      ? [
          {
            key: "value",
            box: located.location.box,
            label: `${VALUE_LABELS[target.value]} im Original`,
            tone: "ai",
            active: true,
          },
        ]
      : [];

  // „Konto“ gewählt: den Kontoeingang ins Bild holen.
  useEffect(() => {
    if (bankCue > 0) bankRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [bankCue]);

  // Prüfvermerk je Prüfpunkt; beim Wechsel der gespeicherte Vermerk.
  const savedNote = current?.review?.note ?? "";
  const [draft, setDraft] = useState({ check, note: savedNote, finding: false });
  let note = draft.note;
  let findingRequested = draft.finding;
  if (draft.check !== check) {
    setDraft({ check, note: savedNote, finding: false });
    note = savedNote;
    findingRequested = false;
  }
  const noteMissing = findingRequested && !note.trim();

  const run = (action: () => Promise<void>, then?: () => void) => {
    setBusy(true);
    setError(null);
    action()
      .then(() => then?.())
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "Das hat nicht geklappt."),
      )
      .finally(() => setBusy(false));
  };

  const judge = (verdict: "ok" | "finding") => {
    if (!caseId || !judgeable(current) || busy) return;
    const text = note.trim() || null;
    if (verdict === "finding" && !text) {
      // Eine Feststellung braucht einen Vermerk: erst schreiben, dann speichern.
      setDraft({ check, note, finding: true });
      noteRef.current?.focus();
      return;
    }
    const point = { key: row.key, check };
    run(
      () =>
        onCheckReview(caseId, [
          {
            key: check,
            verdict,
            note: text,
            rule_status: current.status,
            signature: current.signature,
          },
        ]),
      () => onAdvance(point, "check"),
    );
  };

  const withdraw = () => {
    if (!caseId || !current) return;
    run(() =>
      onCheckReview(caseId, [
        {
          key: check,
          verdict: null,
          note: null,
          rule_status: current.status,
          signature: current.signature,
        },
      ]),
    );
  };

  const caseNoteText = caseNote.trim() || null;
  const closeCase = () => {
    if (!caseId) return;
    const point = { key: row.key, check };
    run(
      async () => {
        await onCheckReview(caseId, closingReviews(receipt), { closeCase: true });
        if (caseNoteText !== (receipt.review_note ?? null)) {
          await onReview(caseId, true, caseNoteText);
        }
      },
      () => onAdvance(point, "case"),
    );
  };

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (typing(event.target)) return;
    const key = event.key;
    if (key === "j" || key === "J") {
      event.preventDefault();
      judge("ok");
    } else if (key === "n" || key === "N") {
      event.preventDefault();
      judge("finding");
    } else if (key === "ArrowLeft" || key === "ArrowRight") {
      event.preventDefault();
      onStep(key === "ArrowRight" ? 1 : -1);
    } else if (key === "Escape") {
      onClose();
    }
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKey(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, []);

  // Lösen gibt es für Belege einer Einreichung, die an einer Abrechnung hängen.
  const statementRef: StatementRef | null =
    receiptDoc && statementDoc && receipt.statement_item_index !== null
      ? { document_id: statementDoc, item_index: receipt.statement_item_index }
      : null;
  const openSuggestions = caseId
    ? suggestions.filter(
        (item) =>
          item.kind === "link" && item.candidates.some((candidate) => candidate.case_id === caseId),
      )
    : [];
  const status = statusText(receipt);
  const rule = current ? CHECK_STATUS[current.status] : CHECK_STATUS.na;
  const index = CHECK_KEYS.indexOf(check);
  const previous = CHECK_KEYS[(index + CHECK_KEYS.length - 1) % CHECK_KEYS.length] ?? check;
  const next = CHECK_KEYS[(index + 1) % CHECK_KEYS.length] ?? check;
  const pages = pagesOf(receipt);
  const grouping = groupingText(receipt);
  const review = current?.review ?? null;

  const renderSide = (side: CheckSide) => {
    const amount = side.amount === null ? "Betrag unbekannt" : money(side.amount);
    if (side.kind === "bank") {
      const bookings = bookingsOf(receipt);
      return (
        <button
          type="button"
          className={
            target?.role === "bank"
              ? "reimbursement-crop is-bank is-active"
              : "reimbursement-crop is-bank"
          }
          onClick={() => onShow({ role: "bank" })}
        >
          <span className="reimbursement-crop-title">Buchung: {amount}</span>
          {bookings.length > 0 ? (
            bookings.map((booking, position) => (
              <span
                key={`${booking.transaction_id}:${position}`}
                className="reimbursement-crop-line"
              >
                {[formatDate(booking.booked_on), booking.payee, money(booking.amount_minor)]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            ))
          ) : (
            <span className="reimbursement-crop-unknown">
              {sourceReason(receipt, "bank", money)}
            </span>
          )}
        </button>
      );
    }
    const found = locate(side.value);
    const load = found ? (found.role === "receipt" ? loaders.receipt : loaders.statement) : null;
    if (!found || !load) {
      const role = evidenceTarget(receipt, side.value)?.role ?? "statement";
      return (
        <p className="reimbursement-crop is-missing">
          <span className="reimbursement-crop-title">
            {role === "receipt" ? "Foto" : "Abrechnung"}: {amount}
          </span>
          <span className="reimbursement-crop-unknown">{sourceReason(receipt, role, money)}</span>
        </p>
      );
    }
    const label = found.role === "receipt" ? "Foto" : "Abrechnung";
    return (
      <EvidenceCrop
        title={`${label} S. ${found.page}: ${amount}`}
        page={found.page}
        box={found.location?.box ?? null}
        loadPage={load}
        active={target?.role === found.role && page === found.page}
        onShowPage={(shownPage) => onShow({ role: found.role, value: side.value, page: shownPage })}
      />
    );
  };

  return (
    <aside className="reimbursement-matrix-detail" aria-label={`Prüfung: ${receipt.label}`}>
      <header>
        <div>
          <strong>{receipt.label}</strong>
          <span>
            {row.groupLabel}
            {receipt.patient_name ? ` · ${receipt.patient_name}` : ""}
          </span>
        </div>
        <button
          type="button"
          className="btn-ghost"
          onClick={onClose}
          aria-label="Ansicht schließen"
        >
          ×
        </button>
      </header>

      <p className={`reimbursement-matrix-status is-${status.tone}`}>{status.hint}</p>
      {receipt.evidence && (
        <p className="reimbursement-matrix-why">Zugeordnet: {receipt.evidence}</p>
      )}
      {onUnlink && statementRef && (
        <div className="reimbursement-matrix-unlink">
          {confirmUnlink ? (
            <>
              <p>
                Zuordnung zur Leistungsabrechnung
                {receipt.statement_number ? ` ${receipt.statement_number}` : ""} lösen? Die
                Abrechnung sucht sich dann einen anderen Beleg oder wird ein eigener Vorgang.
              </p>
              <div>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() =>
                    run(
                      () => onUnlink(statementRef),
                      () => setConfirmUnlink(false),
                    )
                  }
                >
                  Lösen
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={busy}
                  onClick={() => setConfirmUnlink(false)}
                >
                  Abbrechen
                </button>
              </div>
            </>
          ) : (
            <button type="button" className="btn-ghost" onClick={() => setConfirmUnlink(true)}>
              Zuordnung lösen
            </button>
          )}
        </div>
      )}

      <div className="reimbursement-matrix-sources" role="group" aria-label="Quellen">
        <span className="reimbursement-matrix-sources-title">Quellen</span>
        {(["receipt", "statement", "bank"] as const).map((role) =>
          sourceState(receipt, role) === "present" ? (
            <button
              key={role}
              type="button"
              aria-pressed={target?.role === role}
              title={sourceTitle(receipt, role, money, formatDate, documents)}
              onClick={() => onShow(showRole(role))}
            >
              {ROLE_NAMES[role]} {sourceLabel(receipt, role, formatDate)}
            </button>
          ) : (
            <span
              key={role}
              className={`reimbursement-matrix-source is-${sourceState(receipt, role)}`}
              title={sourceReason(receipt, role, money)}
            >
              {ROLE_NAMES[role]}: {sourceShort(receipt, role)}
            </span>
          ),
        )}
      </div>
      {row.submission && receiptDoc && (
        <div className="reimbursement-matrix-grouping">
          {grouping && <span>{grouping}</span>}
          {onRegroup && (
            <button
              type="button"
              className="btn-ghost"
              aria-expanded={regrouping}
              onClick={() => setRegrouping((open) => !open)}
            >
              Fotos neu zuordnen
            </button>
          )}
        </div>
      )}
      {regrouping &&
        row.submission &&
        receiptDoc &&
        onRegroup &&
        (row.submission.regroupable ? (
          <ReceiptRegroupEditor
            submission={row.submission}
            onShowPage={(shownPage) =>
              onShow({ role: "receipt", value: "billed", page: shownPage })
            }
            onSave={(groups) => onRegroup(receiptDoc, groups).then(() => setRegrouping(false))}
            onCancel={() => setRegrouping(false)}
          />
        ) : (
          <p className="reimbursement-matrix-why">
            Für eine neue Zuordnung erst ‚Neu auswerten‘ (Dokument öffnen).
          </p>
        ))}

      <section className="reimbursement-matrix-point" aria-label="Prüfpunkt im Fall">
        <div className="reimbursement-matrix-navigator">
          <button
            type="button"
            className="btn-ghost"
            aria-label={`Voriger Prüfpunkt: ${CHECK_LABELS[previous].label}`}
            onClick={() => onCheck(previous)}
          >
            ‹
          </button>
          <h3>{CHECK_LABELS[check].label}</h3>
          <button
            type="button"
            className="btn-ghost"
            aria-label={`Nächster Prüfpunkt: ${CHECK_LABELS[next].label}`}
            onClick={() => onCheck(next)}
          >
            ›
          </button>
          <span>
            Prüfpunkt {index + 1} von {CHECK_KEYS.length}
          </span>
        </div>
        <p className={`reimbursement-matrix-rule-detail is-${rule.tone}`}>
          <strong>
            {rule.text}
            {rule.spoken ? ` ${rule.spoken}` : ""}
          </strong>
          {current?.detail ? ` – ${current.detail}` : ""}
        </p>
        <div className="reimbursement-matrix-sides">
          {sides.map((side) => (
            <div key={side.kind === "value" ? side.value : "bank"}>
              <span className="reimbursement-matrix-side-caption">{side.caption}</span>
              {renderSide(side)}
            </div>
          ))}
        </div>

        {judgeable(current) && caseId ? (
          <div className="reimbursement-matrix-judge">
            {review && (
              <p
                className={
                  review.lapsed
                    ? "reimbursement-matrix-why is-lapsed"
                    : review.verdict === "finding"
                      ? "reimbursement-matrix-why is-finding"
                      : "reimbursement-matrix-why"
                }
              >
                {review.lapsed
                  ? "Urteil entfällt: die Werte haben sich seit dem Urteil geändert."
                  : review.verdict === "ok"
                    ? `Bestätigt am ${formatDate(review.reviewed_at)}`
                    : `Feststellung vom ${formatDate(review.reviewed_at)}`}
                {review.note ? ` – „${review.note}“` : ""}
              </p>
            )}
            <div>
              <button
                type="button"
                className="btn-primary"
                aria-keyshortcuts="J"
                disabled={busy}
                onClick={() => judge("ok")}
              >
                Passt (J)
              </button>
              <button
                type="button"
                className="btn-secondary"
                aria-keyshortcuts="N"
                disabled={busy}
                onClick={() => judge("finding")}
              >
                Feststellung (N)
              </button>
              {review && (
                <button type="button" className="btn-ghost" disabled={busy} onClick={withdraw}>
                  Urteil zurücknehmen
                </button>
              )}
            </div>
            <label>
              Prüfvermerk{findingRequested ? " (Pflicht bei Feststellung)" : ""}
              <input
                ref={noteRef}
                type="text"
                className="form-input"
                maxLength={1000}
                value={note}
                aria-invalid={noteMissing}
                placeholder="z. B. Betrag auf dem Foto falsch gelesen"
                onChange={(event) =>
                  setDraft({ check, note: event.target.value, finding: findingRequested })
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter" && findingRequested) {
                    event.preventDefault();
                    judge("finding");
                  }
                }}
              />
            </label>
            {noteMissing && (
              <p role="alert" className="reimbursement-matrix-error">
                Eine Feststellung braucht einen Prüfvermerk. Schreiben, dann Enter.
              </p>
            )}
          </div>
        ) : (
          <p className="reimbursement-matrix-why">
            {current?.status === "open"
              ? "Noch nicht prüfbar – dafür braucht es kein Urteil."
              : "Trifft hier nicht zu – dafür braucht es kein Urteil."}
          </p>
        )}
        {error && (
          <p role="alert" className="reimbursement-matrix-error">
            {error}
          </p>
        )}
      </section>

      {target?.role === "bank" ? (
        <section
          ref={bankRef}
          className="reimbursement-matrix-bank is-cued"
          aria-label="Kontoeingang"
        >
          <h3>Kontoeingang</h3>
          {receipt.bookings.length > 0 ? (
            <ul>
              {bookingsOf(receipt).map((booking, position) => (
                <li key={`${booking.transaction_id}:${position}`}>
                  <span>
                    {[formatDate(booking.booked_on), booking.payee, money(booking.amount_minor)]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  <Link
                    to={`/buchungen?transaction_id=${encodeURIComponent(booking.transaction_id)}`}
                  >
                    Buchung öffnen
                    <span className="reimbursement-matrix-visually-hidden">
                      : {booking.payee ?? "Kontoeingang"} vom {formatDate(booking.booked_on)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="reimbursement-matrix-why">{sourceReason(receipt, "bank", money)}</p>
          )}
        </section>
      ) : (
        <>
          {target?.role === "receipt" && pages.length > 1 && (
            <p className="reimbursement-matrix-why">
              {`Dieser Beleg umfasst Seite ${pageRanges(pages)} der Einreichung.`}
            </p>
          )}
          {viewerDoc && viewerMeta && viewerLoad ? (
            <PageEvidenceViewer
              className="reimbursement-matrix-viewer"
              pageCount={
                viewerMeta.mime_type === "application/pdf" ? (viewerMeta.page_count ?? 1) : 1
              }
              page={page}
              onPage={(nextPage) => setPaging({ key: pagingKey, page: nextPage })}
              loadPage={viewerLoad}
              highlights={highlights}
              approximate={located?.location?.method?.startsWith("vision") ?? false}
              allowZoom
              imageAlt={`${viewerMeta.name}, Seite ${page}`}
              navLabel="Seiten"
              loadingText="Seite wird geladen …"
              loadErrorText="Die Seite konnte nicht geladen werden."
            />
          ) : viewerDoc ? (
            <p className="reimbursement-matrix-empty">Kein Dokument hinterlegt.</p>
          ) : null}
        </>
      )}

      {openSuggestions.map((suggestion) => (
        <div
          key={`${suggestion.document_id}:${suggestion.item_index}`}
          className="reimbursement-matrix-match"
        >
          <p>
            Passt die Leistungsabrechnung
            {suggestion.statement_number ? ` ${suggestion.statement_number}` : ""} vom{" "}
            {formatDate(suggestion.statement_date)}
            {suggestion.billed_minor !== null ? ` über ${money(suggestion.billed_minor)}` : ""} zu
            diesem Beleg?
          </p>
          <div>
            {onAccept && caseId && (
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() =>
                  run(() =>
                    onAccept({
                      kind: "link",
                      document_id: suggestion.document_id,
                      item_index: suggestion.item_index,
                      case_id: caseId,
                    }),
                  )
                }
              >
                Passt
              </button>
            )}
            {onReject && caseId && (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() =>
                  run(() =>
                    onReject({
                      kind: "link",
                      document_id: suggestion.document_id,
                      item_index: suggestion.item_index,
                      case_id: caseId,
                    }),
                  )
                }
              >
                Passt nicht
              </button>
            )}
          </div>
        </div>
      ))}

      {caseId ? (
        <div className="reimbursement-matrix-review">
          <label>
            Vermerk zum Fall
            <textarea
              className="form-input"
              rows={2}
              maxLength={1000}
              value={caseNote}
              placeholder="z. B. aus Versehen doppelt eingereicht"
              onChange={(event) => setCaseNote(event.target.value)}
            />
          </label>
          <div>
            {receipt.reviewed_at ? (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => run(() => onReview(caseId, false, caseNoteText))}
              >
                Wieder öffnen
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busy}
                  title="Alle offenen Prüfpunkte bestätigen (Feststellungen bleiben) und den Fall abschließen"
                  onClick={closeCase}
                >
                  Fall ✓
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy || caseNoteText === (receipt.review_note ?? null)}
                  onClick={() => run(() => onReview(caseId, false, caseNoteText))}
                >
                  Nur Vermerk speichern
                </button>
              </>
            )}
            {onOpenCase && (
              <button type="button" className="btn-ghost" onClick={() => onOpenCase(caseId)}>
                Vorgang öffnen
              </button>
            )}
          </div>
          {receipt.reviewed_at && (
            <p className="reimbursement-matrix-why">
              Abgeschlossen am {formatDate(receipt.reviewed_at)}
            </p>
          )}
        </div>
      ) : (
        <p className="reimbursement-matrix-why">
          Ohne Vorgang lässt sich der Fall nicht abschließen.
        </p>
      )}
    </aside>
  );
}
