import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { PageEvidenceViewer, type EvidenceHighlight } from "../documents/PageEvidenceViewer";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import type {
  MatchSuggestion,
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
 * Selbstbehalt, erstattet, Quote, Abzug, auf dem Konto). Ein Klick zeigt den
 * Beleg und die Abrechnung daneben, mit der Fundstelle markiert; abgehakt und
 * vermerkt wird je Zeile. Bewusst ohne "Alles übernehmen": geprüft wird Zeile
 * für Zeile.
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

type Filter = "all" | "unchecked" | "deduction" | "open";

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

function quota(receipt: OverviewReceipt): number | null {
  if (!decided(receipt) || !receipt.billed_minor) return null;
  return Math.round((receipt.approved_minor / receipt.billed_minor) * 100);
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
  if (filter === "deduction" && !((deduction(receipt) ?? 0) < 0)) return false;
  if (filter === "open" && decided(receipt)) return false;
  if (!search) return true;
  const haystack = [
    receipt.label,
    receipt.patient_name,
    receipt.submission_reference,
    receipt.statement_number,
    receipt.review_note,
    row.groupLabel,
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
  const visible = useMemo(
    () => rows.filter((row) => matches(row, filter, search.trim())),
    [rows, filter, search],
  );
  const selected = rows.find((row) => row.key === selectedKey) ?? null;
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());

  const counts = useMemo(
    () => ({
      all: rows.length,
      unchecked: rows.filter((row) => !row.receipt.reviewed_at).length,
      deduction: rows.filter((row) => (deduction(row.receipt) ?? 0) < 0).length,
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
    };
    for (const { receipt } of visible) {
      sum.billed += receipt.billed_minor ?? 0;
      sum.received += receipt.received_minor;
      if (!decided(receipt)) continue;
      sum.decidedBilled += receipt.billed_minor ?? 0;
      sum.covered += covered(receipt);
      sum.deductible += receipt.deductible_minor;
      sum.approved += receipt.approved_minor;
      // Doppelt Eingereichtes ist kein Verlust: der andere Beleg wurde erstattet.
      if (receipt.status !== "duplicate") sum.deduction += deduction(receipt) ?? 0;
    }
    return sum;
  }, [visible]);

  const select = (key: string | null) => {
    setSelectedKey(key);
    if (key) rowRefs.current.get(key)?.focus();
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
    if (event.target instanceof HTMLInputElement) return;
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
      setSelectedKey(null);
    }
  };

  const filters: { id: Filter; label: string; count: number }[] = [
    { id: "all", label: "Alle", count: counts.all },
    { id: "unchecked", label: "Nicht geprüft", count: counts.unchecked },
    { id: "deduction", label: "Mit Abzug", count: counts.deduction },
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

      <dl className="reimbursement-matrix-totals">
        <div>
          <dt>Angefragt</dt>
          <dd>{money(overview.submitted_minor)}</dd>
        </div>
        <div>
          <dt>Erstattet</dt>
          <dd>{money(overview.approved_minor)}</dd>
        </div>
        <div>
          <dt>Eigenanteil</dt>
          <dd>{money(overview.own_share_minor)}</dd>
        </div>
        <div>
          <dt>Auf dem Konto</dt>
          <dd>{money(overview.received_minor)}</dd>
        </div>
        <div>
          <dt>Noch offen</dt>
          <dd>{money(overview.open_minor)}</dd>
        </div>
      </dl>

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
                  return [
                    header,
                    <tr
                      key={row.key}
                      ref={(node) => {
                        if (node) rowRefs.current.set(row.key, node);
                        else rowRefs.current.delete(row.key);
                      }}
                      tabIndex={
                        row.key === selectedKey || (!selectedKey && row === visible[0]) ? 0 : -1
                      }
                      aria-selected={row.key === selectedKey}
                      className={[
                        "reimbursement-matrix-row",
                        row.key === selectedKey ? "is-selected" : "",
                        receipt.reviewed_at ? "is-reviewed" : "",
                      ].join(" ")}
                      onClick={() => setSelectedKey(row.key)}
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
                            receipt.statement_number ? `Abr. ${receipt.statement_number}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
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
                        className={
                          minus && receipt.status !== "duplicate"
                            ? "is-money is-negative"
                            : "is-money"
                        }
                      >
                        {minus ? money(minus) : minus === 0 ? "0" : "–"}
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
                  <td className="is-money">{money(totals.billed)}</td>
                  <td className="is-money">{money(totals.covered)}</td>
                  <td className="is-money">{money(totals.deductible)}</td>
                  <td className="is-money">{money(totals.approved)}</td>
                  <td className="is-money">
                    {totals.decidedBilled
                      ? `${Math.round((totals.approved / totals.decidedBilled) * 100)} %`
                      : "–"}
                  </td>
                  <td className="is-money is-negative" title="Ohne doppelt eingereichte Belege">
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
              onClose={() => setSelectedKey(null)}
              onNext={() => select(nextUnchecked(selected.key))}
            />
          )}
        </div>
      )}
    </section>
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

type DetailView = "receipt" | "statement";

function MatrixDetail({
  row,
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
  const [view, setView] = useState<DetailView>(receipt.document_id ? "receipt" : "statement");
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

      <div className="reimbursement-matrix-views" role="group" aria-label="Dokument wählen">
        <button
          type="button"
          aria-pressed={view === "receipt"}
          disabled={!receipt.document_id}
          onClick={() => setView("receipt")}
        >
          Beleg{receipt.page_number ? ` (Seite ${receipt.page_number})` : ""}
        </button>
        <button
          type="button"
          aria-pressed={view === "statement"}
          disabled={!receipt.statement_document_id}
          onClick={() => setView("statement")}
        >
          Leistungsabrechnung{receipt.statement_number ? ` ${receipt.statement_number}` : ""}
        </button>
      </div>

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
      ) : (
        <p className="reimbursement-matrix-empty">
          {view === "statement"
            ? "Zu diesem Beleg liegt noch keine Leistungsabrechnung vor."
            : "Kein Dokument hinterlegt."}
        </p>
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
