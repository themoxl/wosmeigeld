import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Link } from "react-router-dom";
import { PageEvidenceViewer, type EvidenceHighlight } from "../documents/PageEvidenceViewer";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import type {
  MatchSuggestion,
  OverviewBooking,
  OverviewReceipt,
  ReceiptKind,
  ReceiptStatus,
  ReimbursementOverview,
  SuggestionDecision,
  SuggestionReject,
} from "../../lib/reimbursementsApi";
import type { FieldLocation } from "./EvidencePageViewer";
import "./reimbursementMatrix.css";

/**
 * Die Prüfmatrix der Erstattungen: eine Zeile je eingereichtem Beleg, die
 * Spalten so, wie die Leistungsabrechnung rechnet (angefragt, übernommen,
 * Selbstbehalt, erstattet, Quote, Abzug, auf dem Konto). Jede Zeile nennt ihre
 * Dokumente: die Seiten der Einreichung belegen „Angefragt“, die
 * Leistungsabrechnung „Übernommen“ und „Erstattet“, die Buchung „Auf Konto“.
 * Ein Klick zeigt das Dokument daneben, mit der Fundstelle markiert; abgehakt
 * und vermerkt wird je Zeile. Ein Abzug, den der Selbstbehalt erklärt, ist
 * lila, eine Kürzung der Kasse rot. Bewusst ohne "Alles übernehmen": geprüft
 * wird Zeile für Zeile.
 */

export interface MatrixDocument {
  mime_type: string;
  page_count: number | null;
  name: string;
}

export interface ReimbursementMatrixProps {
  overview: ReimbursementOverview;
  documents: ReadonlyMap<string, MatrixDocument>;
  suggestions?: MatchSuggestion[];
  formatDate: (value: string) => string;
  loadPage: (documentId: string, page: number) => Promise<Blob>;
  /** `field_evidence` der Auslese eines Dokuments (Fundstellen der Werte). */
  loadEvidence: (documentId: string) => Promise<Record<string, unknown>>;
  onReview: (caseId: string, checked: boolean, note: string | null) => Promise<void>;
  onAccept?: (decision: SuggestionDecision) => Promise<void>;
  onReject?: (reject: SuggestionReject) => Promise<void>;
  /** Zuordnung zur Leistungsabrechnung lösen (die Kette schlägt sie nicht wieder vor). */
  onUnlink?: (statement: StatementRef) => Promise<void>;
  onOpenCase?: (caseId: string) => void;
  onChoosePatients?: (personId: string, mode: "keep" | "split") => Promise<void>;
}

export interface StatementRef {
  document_id: string;
  item_index: number;
}

type Filter = "all" | "unchecked" | "cut" | "open";

type DetailView = "receipt" | "statement";

/** Wohin ein Dokument-Knopf einer Zeile führt; "bookings" ist der Kontoeingang. */
type DocumentTarget = DetailView | "bookings";

/** Was die Ansicht rechts zeigen soll, gesetzt über die Dokument-Knöpfe. */
interface DetailFocus {
  key: string;
  /** Gewähltes Dokument; null: das übliche (Beleg, sonst Abrechnung). */
  view: DetailView | null;
  /** Zählt die Klicks auf „Konto“: jeder holt den Kontoeingang ins Bild. */
  bookings: number;
}

interface MatrixRow {
  key: string;
  group: string;
  groupLabel: string;
  receipt: OverviewReceipt;
}

const KIND_LABELS: Record<ReceiptKind, string> = {
  pharmacy: "Apotheke",
  doctor: "Arzt",
  dentist: "Zahnarzt",
  hospital: "Krankenhaus",
  therapy: "Therapie",
  aid: "Hilfsmittel",
  vision: "Sehhilfe",
  other: "Sonstiges",
};

const UNDECIDED: ReadonlySet<ReceiptStatus> = new Set(["waiting", "open_match", "no_case"]);

function decided(receipt: OverviewReceipt): boolean {
  return !UNDECIDED.has(receipt.status);
}

/** Erstattungsfähig laut Abrechnung: Erstattung plus Selbstbehalt. */
function covered(receipt: OverviewReceipt): number {
  return receipt.approved_minor + receipt.deductible_minor;
}

/** Abzug gegenüber dem angefragten Betrag (≤ 0); null, solange nichts entschieden ist. */
function deduction(receipt: OverviewReceipt): number | null {
  if (!decided(receipt) || receipt.billed_minor === null) return null;
  return Math.min(receipt.approved_minor - receipt.billed_minor, 0);
}

/**
 * Wie der Abzug einer Zeile zu lesen ist: "own_share" erklärt der
 * Selbstbehalt laut Tarif ganz (kein Kürzungsgrund), "cut" hat die Kasse
 * gekürzt, "duplicate" zählt nicht (der andere Beleg ist erstattet). null:
 * kein Abzug.
 */
function deductionKind(receipt: OverviewReceipt): "own_share" | "cut" | "duplicate" | null {
  const minus = deduction(receipt);
  if (!minus) return null;
  if (receipt.status === "duplicate") return "duplicate";
  return receipt.deductible_minor > 0 && -minus <= receipt.deductible_minor ? "own_share" : "cut";
}

/** Der Teil des Abzugs, den der Selbstbehalt erklärt. */
function ownSharePart(receipt: OverviewReceipt): number {
  if (receipt.status === "duplicate") return 0;
  return Math.min(Math.abs(deduction(receipt) ?? 0), receipt.deductible_minor);
}

/** Farbe (`tone`), Erklärung und Vorlesetext der Abzug-Zelle; null ohne Abzug. */
function deductionText(
  receipt: OverviewReceipt,
  money: (value: number) => string,
): { label: string; tone: string; hint: string } | null {
  switch (deductionKind(receipt)) {
    case "own_share":
      return {
        label: "Selbstbehalt",
        tone: "own-share",
        hint: "Selbstbehalt laut Tarif – kein Kürzungsgrund",
      };
    case "cut": {
      const own = ownSharePart(receipt);
      const cut = Math.abs(deduction(receipt) ?? 0) - own;
      return {
        label: "gekürzt",
        tone: "negative",
        hint:
          own > 0
            ? `davon ${money(own)} Selbstbehalt, ${money(cut)} von der Kasse gekürzt`
            : "Von der Kasse gekürzt",
      };
    }
    case "duplicate":
      return {
        label: "zählt nicht",
        tone: "muted",
        hint: "Doppelt eingereicht – zählt nicht als Abzug",
      };
    default:
      return null;
  }
}

function quota(receipt: OverviewReceipt): number | null {
  if (!decided(receipt) || !receipt.billed_minor) return null;
  return Math.round((receipt.approved_minor / receipt.billed_minor) * 100);
}

/** Seiten eines Belegs in der Einreichung; fehlt die Liste, die erste Seite. */
function pagesOf(receipt: OverviewReceipt): number[] {
  if (receipt.pages.length > 0) return receipt.pages;
  return receipt.page_number ? [receipt.page_number] : [];
}

/** Seiten als Bereiche mit Halbgeviertstrich: [2, 3, 4, 6] → "2–4, 6". */
function pageRanges(pages: number[]): string {
  const ranges: [number, number][] = [];
  for (const page of [...new Set(pages)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && page === last[1] + 1) last[1] = page;
    else ranges.push([page, page]);
  }
  return ranges.map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`)).join(", ");
}

/** Seitenangabe eines Belegs: [3] → "S. 3", [2, 3, 4, 5, 6] → "S. 2–6", [2, 4] → "S. 2, 4". */
function pageLabel(pages: number[]): string {
  return pages.length > 0 ? `S. ${pageRanges(pages)}` : "";
}

/** Kontoeingänge eines Belegs in der Reihenfolge der Buchung. */
function bookingsOf(receipt: OverviewReceipt): OverviewBooking[] {
  return [...receipt.bookings].sort((a, b) => a.booked_on.localeCompare(b.booked_on));
}

/** Das Dokument, das die Ansicht ohne Wahl zeigt: der Beleg, sonst die Abrechnung. */
function defaultView(receipt: OverviewReceipt): DetailView {
  return receipt.document_id ? "receipt" : "statement";
}

/** Die Rechnung hinter den Kopfzahlen als Satz, damit sie nachprüfbar ist. */
function arithmeticText(overview: ReimbursementOverview, money: (value: number) => string) {
  const parts = [
    `Angefragt ${money(overview.submitted_minor)} = Erstattet ${money(overview.approved_minor)}` +
      ` + Eigenanteil ${money(overview.own_share_minor)}` +
      ` + noch ohne Abrechnung ${money(overview.pending_minor)}.`,
  ];
  const unknown = overview.unknown_amount_count;
  if (unknown === 1) {
    parts.push("1 Beleg mit unbekanntem Betrag ist nicht enthalten.");
  } else if (unknown > 1) {
    parts.push(`${unknown} Belege mit unbekanntem Betrag sind nicht enthalten.`);
  }
  const duplicates = overview.duplicate_count;
  const duplicateSum = money(overview.duplicate_minor);
  if (duplicates === 1) {
    parts.push(`1 doppelt eingereichter Beleg (${duplicateSum}) zählt nicht mit.`);
  } else if (duplicates > 1) {
    parts.push(`${duplicates} doppelt eingereichte Belege (${duplicateSum}) zählen nicht mit.`);
  }
  return parts.join(" ");
}

function statusText(receipt: OverviewReceipt): { label: string; tone: string; hint: string } {
  const share = quota(receipt);
  switch (receipt.status) {
    case "paid_out":
      return { label: "auf dem Konto", tone: "settled", hint: "Erstattung ist eingegangen." };
    case "reimbursed":
      return share !== null && share < 100
        ? { label: `${share} % erstattet`, tone: "partial", hint: "Teilweise erstattet." }
        : { label: "erstattet", tone: "expected", hint: "Bewilligt, Zahlung noch offen." };
    case "own_share":
      return { label: "Selbstbehalt", tone: "own", hint: "Fällt vollständig in den Selbstbehalt." };
    case "not_covered":
      return { label: "nicht erstattet", tone: "refused", hint: "Die Kasse erstattet nichts." };
    case "duplicate":
      return {
        label: "doppelt eingereicht",
        tone: "duplicate",
        hint: "Nicht abgerechnet, derselbe Betrag ist bei einem anderen Beleg schon erstattet.",
      };
    case "waiting":
      return {
        label: receipt.waiting_days ? `wartet seit ${receipt.waiting_days} Tagen` : "wartet",
        tone: "waiting",
        hint: "Noch keine Leistungsabrechnung dazu.",
      };
    case "open_match":
      return { label: "Zuordnung offen", tone: "open", hint: "Eine Abrechnung passt vielleicht." };
    default:
      return { label: "ohne Vorgang", tone: "waiting", hint: "Noch kein Vorgang angelegt." };
  }
}

function rowsOf(overview: ReimbursementOverview, formatDate: (value: string) => string) {
  const rows: MatrixRow[] = [];
  overview.submissions.forEach((group, groupIndex) => {
    const groupKey = group.document_id ?? `without-${groupIndex}`;
    const groupLabel = group.document_id
      ? [
          "Einreichung",
          group.reference,
          group.submitted_on ? `vom ${formatDate(group.submitted_on)}` : null,
        ]
          .filter(Boolean)
          .join(" ")
      : "Ohne Einreichung";
    group.receipts.forEach((receipt, index) => {
      rows.push({
        key: receipt.case_id ?? `${groupKey}:${receipt.item_index ?? index}`,
        group: groupKey,
        groupLabel,
        receipt,
      });
    });
  });
  return rows;
}

function matches(row: MatrixRow, filter: Filter, search: string): boolean {
  const receipt = row.receipt;
  if (filter === "unchecked" && receipt.reviewed_at) return false;
  if (filter === "cut" && deductionKind(receipt) !== "cut") return false;
  if (filter === "open" && decided(receipt)) return false;
  if (!search) return true;
  const haystack = [
    receipt.label,
    receipt.patient_name,
    receipt.submission_reference,
    receipt.statement_number,
    receipt.review_note,
    row.groupLabel,
    pageLabel(pagesOf(receipt)),
    ...receipt.bookings.map((booking) => booking.payee),
  ]
    .filter(Boolean)
    .join(" ")
    .toLocaleLowerCase("de-DE");
  return haystack.includes(search.toLocaleLowerCase("de-DE"));
}

/** Fundstelle eines Werts aus `field_evidence` (Worker-Format). */
function locationOf(evidence: Record<string, unknown> | null, keys: string[]) {
  for (const key of keys) {
    const entry = evidence?.[key] as { locations?: FieldLocation[] } | undefined;
    const found = entry?.locations?.[0];
    if (found) return found;
  }
  return null;
}

export function ReimbursementMatrix({
  overview,
  documents,
  suggestions = [],
  formatDate,
  loadPage,
  loadEvidence,
  onReview,
  onAccept,
  onReject,
  onUnlink,
  onOpenCase,
  onChoosePatients,
}: ReimbursementMatrixProps) {
  const money = (value: number) => formatMinorUnitsAsEuro(value, overview.currency);
  const rows = useMemo(() => rowsOf(overview, formatDate), [overview, formatDate]);
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [focus, setFocus] = useState<DetailFocus | null>(null);
  const visible = useMemo(
    () => rows.filter((row) => matches(row, filter, search.trim())),
    [rows, filter, search],
  );
  const selected = rows.find((row) => row.key === selectedKey) ?? null;
  const detailFocus = focus && focus.key === selectedKey ? focus : null;
  // Per Tab erreichbar ist eine Zeile (die gewählte, sonst die erste), die
  // übrigen über die Pfeiltasten.
  const tabKey = visible.some((row) => row.key === selectedKey)
    ? selectedKey
    : (visible[0]?.key ?? null);
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());

  const counts = useMemo(
    () => ({
      all: rows.length,
      unchecked: rows.filter((row) => !row.receipt.reviewed_at).length,
      cut: rows.filter((row) => deductionKind(row.receipt) === "cut").length,
      open: rows.filter((row) => !decided(row.receipt)).length,
    }),
    [rows],
  );
  const reviewed = rows.length - counts.unchecked;

  const totals = useMemo(() => {
    const sum = {
      billed: 0,
      decidedBilled: 0,
      covered: 0,
      deductible: 0,
      approved: 0,
      received: 0,
      deduction: 0,
      ownShare: 0,
      cut: false,
    };
    for (const { receipt } of visible) {
      // Doppelt Eingereichtes zählt in keiner Summe: der andere Beleg wurde erstattet.
      if (receipt.status === "duplicate") continue;
      sum.billed += receipt.billed_minor ?? 0;
      sum.received += receipt.received_minor;
      if (!decided(receipt)) continue;
      sum.decidedBilled += receipt.billed_minor ?? 0;
      sum.covered += covered(receipt);
      sum.deductible += receipt.deductible_minor;
      sum.approved += receipt.approved_minor;
      sum.deduction += deduction(receipt) ?? 0;
      sum.ownShare += ownSharePart(receipt);
      if (deductionKind(receipt) === "cut") sum.cut = true;
    }
    return sum;
  }, [visible]);

  /** Zeile wählen; eine andere Zeile zeigt zuerst ihr übliches Dokument. */
  const choose = (key: string | null) => {
    if (key !== selectedKey) setFocus(null);
    setSelectedKey(key);
  };

  const select = (key: string | null) => {
    choose(key);
    if (key) rowRefs.current.get(key)?.focus();
  };

  /** Dokument-Knopf: Zeile wählen und das Dokument zeigen; „Konto“ lässt die Ansicht stehen. */
  const openDocument = (key: string, target: DocumentTarget) => {
    setSelectedKey(key);
    setFocus((current) => {
      const base: DetailFocus = current?.key === key ? current : { key, view: null, bookings: 0 };
      return target === "bookings"
        ? { ...base, bookings: base.bookings + 1 }
        : { ...base, view: target };
    });
  };

  const nextUnchecked = (after: string | null): string | null => {
    const start = after ? visible.findIndex((row) => row.key === after) : -1;
    const ordered = [...visible.slice(start + 1), ...visible.slice(0, start + 1)];
    return ordered.find((row) => !row.receipt.reviewed_at && row.receipt.case_id)?.key ?? null;
  };

  const toggle = (row: MatrixRow) => {
    if (!row.receipt.case_id) return;
    void onReview(row.receipt.case_id, !row.receipt.reviewed_at, row.receipt.review_note);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTableSectionElement>) => {
    // Nur auf der Zeile selbst: Kästchen und Dokument-Knöpfe behalten ihre Tasten.
    if (!(event.target instanceof HTMLTableRowElement)) return;
    const index = visible.findIndex((row) => row.key === selectedKey);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = visible[Math.min(Math.max(index + step, 0), visible.length - 1)];
      if (next) select(next.key);
    } else if (event.key === " " && selected) {
      event.preventDefault();
      toggle(selected);
    } else if (event.key === "Escape") {
      choose(null);
    }
  };

  const filters: { id: Filter; label: string; count: number }[] = [
    { id: "all", label: "Alle", count: counts.all },
    { id: "unchecked", label: "Nicht geprüft", count: counts.unchecked },
    { id: "cut", label: "Gekürzt", count: counts.cut },
    { id: "open", label: "Noch offen", count: counts.open },
  ];

  return (
    <section className="reimbursement-matrix" aria-labelledby="reimbursement-matrix-title">
      <header className="reimbursement-matrix-header">
        <div>
          <h2 id="reimbursement-matrix-title">Prüfmatrix {overview.year}</h2>
          <p>
            Jede Zeile ist ein eingereichter Beleg. Anklicken zeigt Beleg und Abrechnung daneben.
          </p>
        </div>
        <div className="reimbursement-matrix-progress" aria-live="polite">
          <strong>
            {reviewed} von {rows.length} geprüft
          </strong>
          <span
            className="reimbursement-matrix-progress-bar"
            style={{
              ["--progress" as string]: `${rows.length ? (reviewed / rows.length) * 100 : 0}%`,
            }}
            aria-hidden="true"
          />
        </div>
      </header>

      {onChoosePatients &&
        overview.patient_hints.map((hint) => (
          <PatientHintCard key={hint.person_id} hint={hint} onChoose={onChoosePatients} />
        ))}

      <div className="reimbursement-matrix-summary">
        <dl className="reimbursement-matrix-totals">
          <div>
            <dt>Angefragt</dt>
            <dd>{money(overview.submitted_minor)}</dd>
            {overview.duplicate_count > 0 && (
              <dd className="reimbursement-matrix-totals-note">
                {overview.duplicate_count === 1
                  ? "ohne einen doppelt eingereichten"
                  : `ohne ${overview.duplicate_count} doppelt eingereichte`}
              </dd>
            )}
          </div>
          <div>
            <dt>Erstattet</dt>
            <dd>{money(overview.approved_minor)}</dd>
          </div>
          <div>
            <dt>Eigenanteil</dt>
            <dd>{money(overview.own_share_minor)}</dd>
            {overview.deductible_minor > 0 && (
              <dd className="reimbursement-matrix-totals-note is-own-share">
                davon Selbstbehalt {money(overview.deductible_minor)}
              </dd>
            )}
          </div>
          <div>
            <dt>Noch ohne Abrechnung</dt>
            <dd>{money(overview.pending_minor)}</dd>
          </div>
          <div>
            <dt>Auf dem Konto</dt>
            <dd>{money(overview.received_minor)}</dd>
            {overview.in_transit_minor > 0 && (
              <dd className="reimbursement-matrix-totals-note">
                unterwegs {money(overview.in_transit_minor)}
              </dd>
            )}
          </div>
        </dl>
        {rows.length > 0 && (
          <>
            <p className="reimbursement-matrix-arithmetic">{arithmeticText(overview, money)}</p>
            <p className="reimbursement-matrix-legend">
              <span className="is-own-share">Lila</span>: Selbstbehalt laut Tarif ·{" "}
              <span className="is-negative">Rot</span>: von der Kasse gekürzt
            </p>
          </>
        )}
      </div>

      <div className="reimbursement-matrix-toolbar">
        <div className="reimbursement-matrix-filters" role="group" aria-label="Zeilen filtern">
          {filters.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={filter === item.id}
              className={filter === item.id ? "is-active" : undefined}
              onClick={() => setFilter(item.id)}
            >
              {item.label} <span>{item.count}</span>
            </button>
          ))}
        </div>
        <input
          type="search"
          className="form-input"
          placeholder="Beleg, Patient, Nummer suchen …"
          aria-label="Prüfmatrix durchsuchen"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <button
          type="button"
          className="btn-secondary"
          disabled={counts.unchecked === 0}
          onClick={() => select(nextUnchecked(selectedKey))}
        >
          Nächsten ungeprüften zeigen
        </button>
      </div>

      {rows.length === 0 ? (
        <p className="reimbursement-matrix-empty">
          Für {overview.year} ist noch nichts eingereicht.
          {overview.processing_count > 0
            ? ` ${overview.processing_count} Belege werden gerade ausgewertet.`
            : ""}
        </p>
      ) : (
        <div className={selected ? "reimbursement-matrix-split" : undefined}>
          <div className="reimbursement-matrix-scroll">
            <table className="reimbursement-matrix-table" aria-label="Prüfmatrix">
              <thead>
                <tr>
                  <th scope="col" className="is-check" aria-label="Geprüft">
                    ✓
                  </th>
                  <th scope="col">Beleg</th>
                  <th scope="col" className="is-money">
                    Angefragt
                  </th>
                  <th scope="col" className="is-money">
                    Übernommen
                  </th>
                  <th scope="col" className="is-money">
                    Selbstbehalt
                  </th>
                  <th scope="col" className="is-money">
                    Erstattet
                  </th>
                  <th scope="col" className="is-money">
                    Quote
                  </th>
                  <th scope="col" className="is-money">
                    Abzug
                  </th>
                  <th scope="col" className="is-money">
                    Auf Konto
                  </th>
                  <th scope="col">Stand</th>
                </tr>
              </thead>
              <tbody onKeyDown={handleKeyDown}>
                {visible.length === 0 && (
                  <tr>
                    <td colSpan={10} className="reimbursement-matrix-empty">
                      Keine Zeile für diesen Filter.
                    </td>
                  </tr>
                )}
                {visible.map((row, index) => {
                  const receipt = row.receipt;
                  const status = statusText(receipt);
                  const minus = deduction(receipt);
                  const minusText = deductionText(receipt, money);
                  const share = quota(receipt);
                  const header =
                    row.group !== visible[index - 1]?.group ? (
                      <tr key={`group:${row.group}`} className="reimbursement-matrix-group">
                        <th colSpan={10} scope="colgroup">
                          {row.groupLabel}
                        </th>
                      </tr>
                    ) : null;
                  const isDecided = decided(receipt);
                  const isTabStop = row.key === tabKey;
                  return [
                    header,
                    <tr
                      key={row.key}
                      ref={(node) => {
                        if (node) rowRefs.current.set(row.key, node);
                        else rowRefs.current.delete(row.key);
                      }}
                      tabIndex={isTabStop ? 0 : -1}
                      aria-selected={row.key === selectedKey}
                      className={[
                        "reimbursement-matrix-row",
                        row.key === selectedKey ? "is-selected" : "",
                        receipt.reviewed_at ? "is-reviewed" : "",
                      ].join(" ")}
                      onClick={() => choose(row.key)}
                    >
                      <td className="is-check">
                        <input
                          type="checkbox"
                          checked={Boolean(receipt.reviewed_at)}
                          disabled={!receipt.case_id}
                          aria-label={`${receipt.label} geprüft`}
                          onClick={(event) => event.stopPropagation()}
                          onChange={() => toggle(row)}
                        />
                      </td>
                      <td className="reimbursement-matrix-receipt">
                        <strong>{receipt.label}</strong>
                        <span>
                          {[
                            receipt.receipt_kind ? KIND_LABELS[receipt.receipt_kind] : null,
                            receipt.patient_name,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                        <DocumentChips
                          receipt={receipt}
                          formatDate={formatDate}
                          tabbable={isTabStop}
                          onOpen={(target) => openDocument(row.key, target)}
                        />
                        {receipt.review_note && (
                          <em title={receipt.review_note}>„{receipt.review_note}“</em>
                        )}
                      </td>
                      <td className="is-money">
                        {receipt.billed_minor === null ? (
                          <span className="reimbursement-matrix-unknown">Betrag offen</span>
                        ) : (
                          money(receipt.billed_minor)
                        )}
                      </td>
                      <td className="is-money">{isDecided ? money(covered(receipt)) : "–"}</td>
                      <td className="is-money">
                        {isDecided && receipt.deductible_minor
                          ? money(receipt.deductible_minor)
                          : "–"}
                      </td>
                      <td className="is-money">
                        {isDecided ? money(receipt.approved_minor) : "–"}
                      </td>
                      <td className="is-money">{share === null ? "–" : `${share} %`}</td>
                      <td
                        className={minusText ? `is-money is-${minusText.tone}` : "is-money"}
                        title={minusText?.hint}
                      >
                        {minus ? money(minus) : minus === 0 ? "0" : "–"}
                        {minusText && (
                          <span className="reimbursement-matrix-visually-hidden">
                            , {minusText.label}
                          </span>
                        )}
                      </td>
                      <td className="is-money">
                        {receipt.received_minor ? money(receipt.received_minor) : "–"}
                      </td>
                      <td>
                        <span
                          className={`reimbursement-matrix-status is-${status.tone}`}
                          title={status.hint}
                        >
                          {status.label}
                        </span>
                        {receipt.automatic && receipt.evidence && (
                          <span
                            className="reimbursement-matrix-auto"
                            title={receipt.evidence ?? "Automatisch zugeordnet"}
                          >
                            automatisch
                          </span>
                        )}
                      </td>
                    </tr>,
                  ];
                })}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" colSpan={2}>
                    Summe ({visible.length} Zeilen)
                  </th>
                  <td className="is-money" title="Ohne doppelt eingereichte Belege">
                    {money(totals.billed)}
                  </td>
                  <td className="is-money">{money(totals.covered)}</td>
                  <td className="is-money">{money(totals.deductible)}</td>
                  <td className="is-money">{money(totals.approved)}</td>
                  <td className="is-money">
                    {totals.decidedBilled
                      ? `${Math.round((totals.approved / totals.decidedBilled) * 100)} %`
                      : "–"}
                  </td>
                  <td
                    className={
                      totals.cut
                        ? "is-money is-negative"
                        : totals.deduction < 0
                          ? "is-money is-own-share"
                          : "is-money"
                    }
                    title={
                      totals.ownShare > 0
                        ? `davon ${money(totals.ownShare)} Selbstbehalt`
                        : undefined
                    }
                  >
                    {money(totals.deduction)}
                  </td>
                  <td className="is-money">{money(totals.received)}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
          {selected && (
            <MatrixDetail
              key={selected.key}
              row={selected}
              view={detailFocus?.view ?? defaultView(selected.receipt)}
              onView={(view) => openDocument(selected.key, view)}
              bookingsCue={detailFocus?.bookings ?? 0}
              documents={documents}
              suggestions={suggestions}
              money={money}
              formatDate={formatDate}
              loadPage={loadPage}
              loadEvidence={loadEvidence}
              onReview={onReview}
              onAccept={onAccept}
              onReject={onReject}
              onUnlink={onUnlink}
              onOpenCase={onOpenCase}
              onClose={() => choose(null)}
              onNext={() => select(nextUnchecked(selected.key))}
            />
          )}
        </div>
      )}
    </section>
  );
}

/**
 * Die Dokumente einer Zeile als kleine Knöpfe: Seiten der Einreichung,
 * Leistungsabrechnung, Kontoeingang. Ein Klick zeigt das Dokument rechts.
 */
function DocumentChips({
  receipt,
  formatDate,
  tabbable,
  onOpen,
}: {
  receipt: OverviewReceipt;
  formatDate: (value: string) => string;
  /** Nur die per Tab erreichbare Zeile nimmt ihre Knöpfe in die Tab-Folge. */
  tabbable: boolean;
  onOpen: (target: DocumentTarget) => void;
}) {
  const chips: { target: DocumentTarget; text: string; hint: string }[] = [];
  if (receipt.document_id) {
    chips.push({
      target: "receipt",
      text: ["Einreichung", pageLabel(pagesOf(receipt))].filter(Boolean).join(" "),
      hint: "Belegfotos zeigen",
    });
  }
  if (receipt.statement_number || receipt.statement_document_id) {
    const date = receipt.statement_date ? formatDate(receipt.statement_date) : null;
    chips.push({
      target: "statement",
      text: ["Abrechnung", receipt.statement_number ?? date].filter(Boolean).join(" "),
      hint: "Leistungsabrechnung zeigen",
    });
  }
  const bookings = bookingsOf(receipt);
  const [first] = bookings;
  if (first) {
    const more = bookings.length > 1 ? ` +${bookings.length - 1}` : "";
    chips.push({
      target: "bookings",
      text: `Konto ${formatDate(first.booked_on)}${more}`,
      hint: "Kontoeingang zeigen",
    });
  }
  if (chips.length === 0) return null;
  return (
    <div className="reimbursement-matrix-chips">
      {chips.map((chip) => (
        <button
          key={chip.target}
          type="button"
          tabIndex={tabbable ? 0 : -1}
          title={chip.hint}
          onClick={(event) => {
            // Sonst wählte der Klick auch die Zeile und setzte das Dokument zurück.
            event.stopPropagation();
            onOpen(chip.target);
          }}
        >
          {chip.text}
        </button>
      ))}
    </div>
  );
}

function PatientHintCard({
  hint,
  onChoose,
}: {
  hint: ReimbursementOverview["patient_hints"][number];
  onChoose: (personId: string, mode: "keep" | "split") => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const choose = (mode: "keep" | "split") => {
    setBusy(true);
    void onChoose(hint.person_id, mode).finally(() => setBusy(false));
  };
  return (
    <aside className="reimbursement-matrix-hint" aria-label="Patienten in den Abrechnungen">
      <p>
        Abrechnungen nennen{" "}
        {hint.patients.length === 1
          ? "einen weiteren Patienten"
          : `${hint.patients.length} weitere Patienten`}{" "}
        ({hint.patients.join(", ")}). Alles liegt bei <strong>{hint.person_name}</strong>; der
        Patient steht an jeder Zeile.
      </p>
      <div>
        <button
          type="button"
          className="btn-primary"
          disabled={busy}
          onClick={() => choose("keep")}
        >
          Alles hier lassen
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={busy}
          onClick={() => choose("split")}
        >
          Je Patient eine Person
        </button>
      </div>
    </aside>
  );
}

function MatrixDetail({
  row,
  view,
  onView,
  bookingsCue,
  documents,
  suggestions,
  money,
  formatDate,
  loadPage,
  loadEvidence,
  onReview,
  onAccept,
  onReject,
  onUnlink,
  onOpenCase,
  onClose,
  onNext,
}: {
  row: MatrixRow;
  /** Das Dokument im Betrachter. */
  view: DetailView;
  onView: (view: DetailView) => void;
  /** Zählt hoch, wenn der Kontoeingang ins Bild soll; 0: nie verlangt. */
  bookingsCue: number;
  documents: ReadonlyMap<string, MatrixDocument>;
  suggestions: MatchSuggestion[];
  money: (value: number) => string;
  formatDate: (value: string) => string;
  loadPage: (documentId: string, page: number) => Promise<Blob>;
  loadEvidence: (documentId: string) => Promise<Record<string, unknown>>;
  onReview: (caseId: string, checked: boolean, note: string | null) => Promise<void>;
  onAccept?: (decision: SuggestionDecision) => Promise<void>;
  onReject?: (reject: SuggestionReject) => Promise<void>;
  onUnlink?: (statement: StatementRef) => Promise<void>;
  onOpenCase?: (caseId: string) => void;
  onClose: () => void;
  onNext: () => void;
}) {
  const receipt = row.receipt;
  const documentId = view === "receipt" ? receipt.document_id : receipt.statement_document_id;
  const document = documentId ? documents.get(documentId) : undefined;
  const [loaded, setLoaded] = useState<{
    id: string;
    evidence: Record<string, unknown>;
  } | null>(null);
  const evidence = loaded && loaded.id === documentId ? loaded.evidence : null;
  const [note, setNote] = useState(receipt.review_note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  // Lösen gibt es für Belege einer Einreichung, die an einer Abrechnung hängen.
  const statementRef: StatementRef | null =
    receipt.document_id && receipt.statement_document_id && receipt.statement_item_index !== null
      ? { document_id: receipt.statement_document_id, item_index: receipt.statement_item_index }
      : null;

  useEffect(() => {
    let alive = true;
    if (documentId) {
      loadEvidence(documentId)
        .then((value) => alive && setLoaded({ id: documentId, evidence: value }))
        .catch(() => alive && setLoaded({ id: documentId, evidence: {} }));
    }
    return () => {
      alive = false;
    };
  }, [documentId, loadEvidence]);

  const itemIndex = view === "receipt" ? receipt.item_index : receipt.statement_item_index;
  const keys =
    itemIndex !== null && itemIndex >= 0
      ? [`items.${itemIndex}.billed_minor`, `items.${itemIndex}.approved_minor`]
      : ["billed_minor", "approved_minor", "reimbursed_minor"];
  const location = locationOf(evidence, keys);
  const startPage = location?.page_number ?? (view === "receipt" ? receipt.page_number : null) ?? 1;
  // Neue Fundstelle (anderes Dokument, Auslese geladen): zur Seite springen -
  // beim Rendern statt im Effekt, damit keine falsche Seite aufblitzt.
  const [paging, setPaging] = useState({ start: startPage, page: startPage });
  let page = paging.page;
  if (paging.start !== startPage) {
    setPaging({ start: startPage, page: startPage });
    page = startPage;
  }
  const setPage = (next: number) => setPaging({ start: startPage, page: next });

  const highlights: EvidenceHighlight[] =
    location && location.page_number === page
      ? [{ key: "value", box: location.box, label: "Betrag im Original", tone: "ai", active: true }]
      : [];
  const load = useMemo(
    () => (number: number) => (documentId ? loadPage(documentId, number) : Promise.reject()),
    [documentId, loadPage],
  );

  const openSuggestions = receipt.case_id
    ? suggestions.filter(
        (item) =>
          item.kind === "link" &&
          item.candidates.some((candidate) => candidate.case_id === receipt.case_id),
      )
    : [];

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
  const caseId = receipt.case_id;
  const trimmed = note.trim() || null;
  const status = statusText(receipt);
  const pages = pagesOf(receipt);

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

      <MatrixDocuments
        receipt={receipt}
        view={view}
        onView={onView}
        bookingsCue={bookingsCue}
        documents={documents}
        money={money}
        formatDate={formatDate}
      />

      {view === "receipt" && pages.length > 1 && (
        <p className="reimbursement-matrix-why">
          {`Dieser Beleg umfasst Seite ${pageRanges(pages)} der Einreichung.`}
        </p>
      )}
      {documentId && document ? (
        <PageEvidenceViewer
          className="reimbursement-matrix-viewer"
          pageCount={document.mime_type === "application/pdf" ? (document.page_count ?? 1) : 1}
          page={page}
          onPage={setPage}
          loadPage={load}
          highlights={highlights}
          approximate={location?.method?.startsWith("vision") ?? false}
          allowZoom
          imageAlt={`${document.name}, Seite ${page}`}
          navLabel="Seiten"
          loadingText="Seite wird geladen …"
          loadErrorText="Die Seite konnte nicht geladen werden."
        />
      ) : documentId ? (
        <p className="reimbursement-matrix-empty">Kein Dokument hinterlegt.</p>
      ) : null}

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
            Vermerk
            <textarea
              className="form-input"
              rows={2}
              maxLength={1000}
              value={note}
              placeholder="z. B. aus Versehen doppelt eingereicht"
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <div>
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => run(() => onReview(caseId, true, trimmed), onNext)}
            >
              Abhaken und weiter
            </button>
            {receipt.reviewed_at ? (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => run(() => onReview(caseId, false, trimmed))}
              >
                Wieder öffnen
              </button>
            ) : (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || trimmed === (receipt.review_note ?? null)}
                onClick={() => run(() => onReview(caseId, false, trimmed))}
              >
                Nur Vermerk speichern
              </button>
            )}
            {onOpenCase && (
              <button type="button" className="btn-ghost" onClick={() => onOpenCase(caseId)}>
                Vorgang öffnen
              </button>
            )}
          </div>
          {receipt.reviewed_at && (
            <p className="reimbursement-matrix-why">Geprüft am {formatDate(receipt.reviewed_at)}</p>
          )}
          {error && (
            <p role="alert" className="reimbursement-matrix-error">
              {error}
            </p>
          )}
        </div>
      ) : (
        <p className="reimbursement-matrix-why">Ohne Vorgang lässt sich die Zeile nicht abhaken.</p>
      )}
    </aside>
  );
}

/**
 * Die Dokumente eines Belegs und was jedes belegt: die Belegfotos den
 * angefragten Betrag, die Leistungsabrechnung Übernommen und Erstattet, die
 * Buchung den Eingang auf dem Konto. Fehlt eines, steht da, warum.
 */
function MatrixDocuments({
  receipt,
  view,
  onView,
  bookingsCue,
  documents,
  money,
  formatDate,
}: {
  receipt: OverviewReceipt;
  view: DetailView;
  onView: (view: DetailView) => void;
  bookingsCue: number;
  documents: ReadonlyMap<string, MatrixDocument>;
  money: (value: number) => string;
  formatDate: (value: string) => string;
}) {
  const bookingsRef = useRef<HTMLLIElement>(null);
  // „Konto“ in der Zeile geklickt: den Kontoeingang ins Bild holen.
  useEffect(() => {
    if (bookingsCue > 0) bookingsRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [bookingsCue]);

  const pages = pagesOf(receipt);
  const bookings = bookingsOf(receipt);
  const isDecided = decided(receipt);
  const submission = receipt.document_id ? documents.get(receipt.document_id) : undefined;
  const statement = receipt.statement_document_id
    ? documents.get(receipt.statement_document_id)
    : undefined;
  const submissionLine =
    [
      "Einreichung",
      receipt.submission_reference,
      receipt.submitted_on ? `vom ${formatDate(receipt.submitted_on)}` : null,
    ]
      .filter(Boolean)
      .join(" ") + (pages.length > 0 ? `, ${pageLabel(pages)}` : "");
  const statementLine = [
    receipt.statement_number ? `Nr. ${receipt.statement_number}` : null,
    receipt.statement_date ? `vom ${formatDate(receipt.statement_date)}` : null,
  ]
    .filter(Boolean)
    .join(" ");
  const noBookings =
    receipt.received_minor > 0
      ? `${money(receipt.received_minor)} als eingegangen vermerkt, ohne zugeordnete Buchung.`
      : !isDecided
        ? "Erst nach der Abrechnung."
        : receipt.approved_minor > 0
          ? "Noch kein Eingang auf dem Konto gefunden."
          : "Nichts erstattet, kein Eingang zu erwarten.";

  return (
    <section className="reimbursement-matrix-documents" aria-label="Dokumente zu diesem Beleg">
      <h3>Dokumente zu diesem Beleg</h3>
      <ul>
        <li className={view === "receipt" && receipt.document_id ? "is-shown" : undefined}>
          <div className="reimbursement-matrix-document">
            <strong>Belegfotos</strong>
            {receipt.document_id ? (
              <>
                <span>{submissionLine}</span>
                {submission && <span>{submission.name}</span>}
                <span className="reimbursement-matrix-proves">
                  Belegt: Angefragt{" "}
                  {receipt.billed_minor === null ? "Betrag offen" : money(receipt.billed_minor)}
                </span>
              </>
            ) : (
              <span>Zu diesem Vorgang gibt es keine Einreichung.</span>
            )}
          </div>
          {receipt.document_id && (
            <ShowButton
              label="Belegfotos"
              pressed={view === "receipt"}
              onClick={() => onView("receipt")}
            />
          )}
        </li>
        <li
          className={view === "statement" && receipt.statement_document_id ? "is-shown" : undefined}
        >
          <div className="reimbursement-matrix-document">
            <strong>Leistungsabrechnung</strong>
            {receipt.statement_document_id || receipt.statement_number ? (
              <>
                {statementLine && <span>{statementLine}</span>}
                {statement && <span>{statement.name}</span>}
                {isDecided && (
                  <span className="reimbursement-matrix-proves">
                    Belegt: Übernommen {money(covered(receipt))}, Erstattet{" "}
                    {money(receipt.approved_minor)}
                    {receipt.deductible_minor > 0 && (
                      <>
                        ,{" "}
                        <span className="is-own-share">
                          Selbstbehalt {money(receipt.deductible_minor)}
                        </span>
                      </>
                    )}
                  </span>
                )}
              </>
            ) : (
              <span>
                {receipt.status === "duplicate"
                  ? "Keine eigene Abrechnung: der Beleg ist doppelt eingereicht."
                  : "Noch keine Leistungsabrechnung zu diesem Beleg."}
              </span>
            )}
          </div>
          {receipt.statement_document_id && (
            <ShowButton
              label="Leistungsabrechnung"
              pressed={view === "statement"}
              onClick={() => onView("statement")}
            />
          )}
        </li>
        <li ref={bookingsRef} className={bookingsCue > 0 ? "is-cued" : undefined}>
          <div className="reimbursement-matrix-document">
            <strong>Kontoeingang</strong>
            {bookings.length > 0 ? (
              <>
                <ul className="reimbursement-matrix-bookings">
                  {bookings.map((booking, index) => (
                    <li key={`${booking.transaction_id}:${index}`}>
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
                <span className="reimbursement-matrix-proves">
                  Belegt: Auf Konto{" "}
                  {money(bookings.reduce((sum, booking) => sum + booking.amount_minor, 0))}
                </span>
              </>
            ) : (
              <span>{noBookings}</span>
            )}
          </div>
        </li>
      </ul>
    </section>
  );
}

/** „Anzeigen“ eines Dokuments; gedrückt, solange es im Betrachter steht. */
function ShowButton({
  label,
  pressed,
  onClick,
}: {
  label: string;
  pressed: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" aria-pressed={pressed} onClick={onClick}>
      Anzeigen<span className="reimbursement-matrix-visually-hidden">: {label}</span>
    </button>
  );
}
