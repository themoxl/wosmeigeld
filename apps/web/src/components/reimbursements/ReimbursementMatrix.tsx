import {
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import type {
  CheckKey,
  CheckReviewInput,
  MatchSuggestion,
  OverviewCheck,
  ReimbursementOverview,
  SuggestionDecision,
  SuggestionReject,
} from "../../lib/reimbursementsApi";
import { MatrixDetail, type CheckReviewOptions } from "./MatrixDetail";
import {
  arithmeticText,
  CHECK_KEYS,
  CHECK_LABELS,
  CHECK_STATUS,
  checkOf,
  checkProgress,
  closingReviews,
  covered,
  decided,
  deduction,
  deductionKind,
  deductionText,
  defaultCheck,
  evidenceTarget,
  groupingText,
  isOpen,
  KIND_LABELS,
  ownSharePart,
  pageLabel,
  pagesOf,
  quota,
  ROLE_NAMES,
  rowsOf,
  showRole,
  showValue,
  sourceLabel,
  sourceReason,
  sourceState,
  sourceTitle,
  statusText,
  stepOpen,
  VALUE_LABELS,
  verdictOf,
  type CheckPoint,
  type MatrixDocument,
  type MatrixRow,
  type ShowTarget,
  type SourceRole,
  type StatementRef,
  type ValueKey,
} from "./matrixModel";
import "./reimbursementMatrix.css";

export type { MatrixDocument, StatementRef } from "./matrixModel";
export type { CheckReviewOptions } from "./MatrixDetail";

/**
 * Die Prüfmatrix der Erstattungen, gebaut wie ein Prüfwerkzeug: eine Zeile je
 * Fall (eingereichter Beleg), die Spalten in Gruppen - Nachweise (welche
 * Dokumente es gibt), Werte (wie die Leistungsabrechnung rechnet) und
 * Prüfungen (drei Regeln je Fall, daneben das Urteil des Prüfers). Jede Zelle
 * führt zur Fundstelle in der Detailansicht. Ein Abzug, den der Selbstbehalt
 * erklärt, ist lila, eine Kürzung der Kasse rot. Bewusst ohne "Alles
 * übernehmen": geurteilt wird Prüfpunkt für Prüfpunkt; „Fall ✓“ bestätigt nur
 * die offenen Punkte eines Falls und überschreibt nie eine Feststellung.
 */

export interface ReimbursementMatrixProps {
  overview: ReimbursementOverview;
  documents: ReadonlyMap<string, MatrixDocument>;
  suggestions?: MatchSuggestion[];
  formatDate: (value: string) => string;
  loadPage: (documentId: string, page: number) => Promise<Blob>;
  /** `field_evidence` der Auslese eines Dokuments (Fundstellen der Werte). */
  loadEvidence: (documentId: string) => Promise<Record<string, unknown>>;
  /** Fall wieder öffnen oder den Vermerk zum Fall speichern. */
  onReview: (caseId: string, checked: boolean, note: string | null) => Promise<void>;
  /** Urteile zu Prüfpunkten speichern; `closeCase` schließt den Fall zugleich. */
  onCheckReview: (
    caseId: string,
    reviews: CheckReviewInput[],
    options?: CheckReviewOptions,
  ) => Promise<void>;
  onAccept?: (decision: SuggestionDecision) => Promise<void>;
  onReject?: (reject: SuggestionReject) => Promise<void>;
  /** Zuordnung zur Leistungsabrechnung lösen (die Kette schlägt sie nicht wieder vor). */
  onUnlink?: (statement: StatementRef) => Promise<void>;
  onOpenCase?: (caseId: string) => void;
  onChoosePatients?: (personId: string, mode: "keep" | "split") => Promise<void>;
  /** Fotos einer Einreichung von Hand zu Belegen zusammenstellen. */
  onRegroup?: (documentId: string, groups: number[][]) => Promise<void>;
}

type Filter = "all" | "todo" | "deviation" | "finding" | "open";

/** Was die Detailansicht zeigt, gesetzt über Zellen und Navigation. */
interface DetailFocus {
  key: string;
  /** Gewählter Prüfpunkt; null: der erste offene des Falls. */
  check: CheckKey | null;
  /** Was der Betrachter zeigt; null: die erste Seite des Prüfpunkts. */
  show: ShowTarget | null;
  /** Zählt jeden Wunsch nach dem Kontoeingang (holt ihn ins Bild). */
  bankCue: number;
}

/** Sichtbare Spaltengruppen; Werte getrennt für offene Detailansicht (dort standardmäßig aus). */
interface ColumnState {
  proofs: boolean;
  values: boolean;
  checks: boolean;
  valuesWithDetail: boolean;
}

const COLUMN_DEFAULTS: ColumnState = {
  proofs: true,
  values: true,
  checks: true,
  valuesWithDetail: false,
};

const COLUMNS_KEY = "finanzplaner:web:pruefmatrix-spalten";

function loadColumns(): ColumnState {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(COLUMNS_KEY) ?? "null");
    if (stored && typeof stored === "object") {
      const values = stored as Partial<Record<keyof ColumnState, unknown>>;
      const pick = (key: keyof ColumnState) => {
        const value = values[key];
        return typeof value === "boolean" ? value : COLUMN_DEFAULTS[key];
      };
      return {
        proofs: pick("proofs"),
        values: pick("values"),
        checks: pick("checks"),
        valuesWithDetail: pick("valuesWithDetail"),
      };
    }
  } catch {
    // Ohne lesbaren Speicher gelten die Vorgaben.
  }
  return COLUMN_DEFAULTS;
}

function saveColumns(columns: ColumnState) {
  try {
    window.localStorage.setItem(COLUMNS_KEY, JSON.stringify(columns));
  } catch {
    // Ohne Speicher gilt die Wahl nur bis zum Neuladen.
  }
}

function matches(row: MatrixRow, filter: Filter, search: string): boolean {
  const receipt = row.receipt;
  const checks = receipt.checks;
  if (filter === "todo" && !checks.some((check) => isOpen(check))) return false;
  if (filter === "deviation" && !checks.some((check) => check.status === "deviation")) {
    return false;
  }
  if (filter === "finding" && !checks.some((check) => verdictOf(check) === "finding")) {
    return false;
  }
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
    ...receipt.grouping,
  ]
    .filter(Boolean)
    .join(" ")
    .toLocaleLowerCase("de-DE");
  return haystack.includes(search.toLocaleLowerCase("de-DE"));
}

/** Das Urteil neben dem Regel-Ergebnis: bestätigt, Feststellung oder entfallen. */
function VerdictMark({ check }: { check: OverviewCheck }) {
  const review = check.review;
  if (!review) return null;
  if (review.lapsed) {
    return (
      <s
        className="reimbursement-matrix-verdict is-lapsed"
        title="Urteil entfällt: die Werte haben sich seit dem Urteil geändert."
      >
        · Urteil entfällt
      </s>
    );
  }
  return review.verdict === "ok" ? (
    <span className="reimbursement-matrix-verdict is-ok">· bestätigt</span>
  ) : (
    <span className="reimbursement-matrix-verdict is-finding">· Feststellung</span>
  );
}

const stop = (event: ReactMouseEvent) => event.stopPropagation();

export function ReimbursementMatrix({
  overview,
  documents,
  suggestions = [],
  formatDate,
  loadPage,
  loadEvidence,
  onReview,
  onCheckReview,
  onAccept,
  onReject,
  onUnlink,
  onOpenCase,
  onChoosePatients,
  onRegroup,
}: ReimbursementMatrixProps) {
  const money = (value: number) => formatMinorUnitsAsEuro(value, overview.currency);
  const rows = useMemo(() => rowsOf(overview, formatDate), [overview, formatDate]);
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [focus, setFocus] = useState<DetailFocus | null>(null);
  const [columns, setColumns] = useState(loadColumns);
  const [actionError, setActionError] = useState<string | null>(null);
  const visible = useMemo(
    () => rows.filter((row) => matches(row, filter, search.trim())),
    [rows, filter, search],
  );
  const selected = rows.find((row) => row.key === selectedKey) ?? null;
  const detailFocus = focus && focus.key === selectedKey ? focus : null;
  const detailCheck = selected ? (detailFocus?.check ?? defaultCheck(selected.receipt)) : null;
  const currentPoint: CheckPoint | null =
    selected && detailCheck ? { key: selected.key, check: detailCheck } : null;
  // Per Tab erreichbar ist eine Zeile (die gewählte, sonst die erste), die
  // übrigen über die Pfeiltasten; ihre Knöpfe nur in dieser Zeile.
  const tabKey = visible.some((row) => row.key === selectedKey)
    ? selectedKey
    : (visible[0]?.key ?? null);
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());

  const shown = {
    proofs: columns.proofs,
    values: selected ? columns.valuesWithDetail : columns.values,
    checks: columns.checks,
  };
  const twoRows = shown.proofs || shown.values || shown.checks;
  const columnCount = 3 + (shown.proofs ? 3 : 0) + (shown.values ? 7 : 0) + (shown.checks ? 3 : 0);

  const counts = useMemo(
    () => ({
      all: rows.length,
      todo: rows.filter((row) => row.receipt.checks.some((check) => isOpen(check))).length,
      deviation: rows.filter((row) =>
        row.receipt.checks.some((check) => check.status === "deviation"),
      ).length,
      finding: rows.filter((row) =>
        row.receipt.checks.some((check) => verdictOf(check) === "finding"),
      ).length,
      open: rows.filter((row) => !decided(row.receipt)).length,
    }),
    [rows],
  );
  const progress = useMemo(() => checkProgress(rows), [rows]);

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

  const toggleGroup = (group: "proofs" | "values" | "checks") => {
    const next =
      group === "values"
        ? selected
          ? { ...columns, valuesWithDetail: !columns.valuesWithDetail }
          : { ...columns, values: !columns.values }
        : { ...columns, [group]: !columns[group] };
    setColumns(next);
    saveColumns(next);
  };

  /** Zeile wählen; eine andere Zeile beginnt mit ihrem ersten offenen Prüfpunkt. */
  const choose = (key: string | null) => {
    if (key !== selectedKey) setFocus(null);
    setSelectedKey(key);
  };

  const select = (key: string | null) => {
    choose(key);
    if (key) rowRefs.current.get(key)?.focus();
  };

  /** Detailansicht einer Zeile mit Prüfpunkt und/oder Betrachter-Ziel öffnen. */
  const openAt = (key: string, patch: { check?: CheckKey; show?: ShowTarget | null }) => {
    setSelectedKey(key);
    setFocus((current) => {
      const base: DetailFocus =
        current?.key === key ? current : { key, check: null, show: null, bankCue: 0 };
      return {
        ...base,
        ...patch,
        bankCue: patch.show?.role === "bank" ? base.bankCue + 1 : base.bankCue,
      };
    });
  };

  const goTo = (point: CheckPoint | null) => {
    if (!point) return;
    openAt(point.key, { check: point.check, show: null });
    rowRefs.current.get(point.key)?.focus();
  };

  /** Haken: leerer Haken = „Fall ✓“, gesetzter = Fall wieder öffnen (Urteile bleiben). */
  const toggle = (row: MatrixRow) => {
    const caseId = row.receipt.case_id;
    if (!caseId) return;
    setActionError(null);
    const action = row.receipt.reviewed_at
      ? onReview(caseId, false, row.receipt.review_note)
      : onCheckReview(caseId, closingReviews(row.receipt), { closeCase: true });
    action.catch((reason: unknown) =>
      setActionError(reason instanceof Error ? reason.message : "Das hat nicht geklappt."),
    );
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTableSectionElement>) => {
    // Nur auf der Zeile selbst: Kästchen und Knöpfe in den Zellen behalten ihre Tasten.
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
    }
  };

  const filters: { id: Filter; label: string; count: number }[] = [
    { id: "all", label: "Alle", count: counts.all },
    { id: "todo", label: "Zu prüfen", count: counts.todo },
    { id: "deviation", label: "Abweichungen", count: counts.deviation },
    { id: "finding", label: "Feststellungen", count: counts.finding },
    { id: "open", label: "Ohne Abrechnung", count: counts.open },
  ];
  const groups: { id: "proofs" | "values" | "checks"; label: string }[] = [
    { id: "proofs", label: "Nachweise" },
    { id: "values", label: "Werte" },
    { id: "checks", label: "Prüfungen" },
  ];
  const nextOpen = stepOpen(visible, currentPoint, 1);

  const proofCell = (row: MatrixRow, role: SourceRole, tabIndex: number): ReactNode => {
    const receipt = row.receipt;
    const state = sourceState(receipt, role);
    if (state === "present") {
      const grouping = role === "receipt" ? groupingText(receipt) : null;
      return (
        <>
          <button
            type="button"
            className="reimbursement-matrix-proof"
            tabIndex={tabIndex}
            title={sourceTitle(receipt, role, money, formatDate, documents)}
            onClick={(event) => {
              stop(event);
              openAt(row.key, { show: showRole(role) });
            }}
          >
            {/* Leerzeichen außerhalb des versteckten Texts, sonst fehlt es im Namen. */}
            <span className="reimbursement-matrix-visually-hidden">{ROLE_NAMES[role]}</span>{" "}
            {sourceLabel(receipt, role, formatDate)}
          </button>
          {grouping && (
            <small className="reimbursement-matrix-grouping-note" title={grouping}>
              {grouping}
            </small>
          )}
        </>
      );
    }
    const reason = sourceReason(receipt, role, money);
    return state === "missing" ? (
      <span className="reimbursement-matrix-missing" title={reason}>
        fehlt
      </span>
    ) : (
      <span className="reimbursement-matrix-na" title={reason}>
        {role === "receipt" ? (
          "kein Beleg"
        ) : (
          <>
            – <span className="reimbursement-matrix-visually-hidden">trifft nicht zu</span>
          </>
        )}
      </span>
    );
  };

  /** Ein Wert als Knopf zur Fundstelle (ohne Dokument: nur der Text). */
  const valueCell = (row: MatrixRow, value: ValueKey, text: ReactNode, tabIndex: number) => {
    const receipt = row.receipt;
    const linked =
      value === "received"
        ? receipt.received_minor > 0 || receipt.bookings.length > 0
        : Boolean(evidenceTarget(receipt, value)?.documentId);
    if (!linked) return text;
    return (
      <button
        type="button"
        className="reimbursement-matrix-value"
        tabIndex={tabIndex}
        title={`${VALUE_LABELS[value]}: Fundstelle zeigen`}
        onClick={(event) => {
          stop(event);
          openAt(row.key, { show: showValue(receipt, value) });
        }}
      >
        {text}
      </button>
    );
  };

  const checkCell = (row: MatrixRow, key: CheckKey, tabIndex: number): ReactNode => {
    const check = checkOf(row.receipt, key);
    if (!check || check.status === "na") {
      return (
        <span className="reimbursement-matrix-rule is-na" title={check?.detail}>
          – <span className="reimbursement-matrix-visually-hidden">trifft nicht zu</span>
        </span>
      );
    }
    const rule = CHECK_STATUS[check.status];
    const current = currentPoint?.key === row.key && currentPoint.check === key;
    return (
      <button
        type="button"
        className={`reimbursement-matrix-rule is-${rule.tone}${current ? " is-current" : ""}`}
        tabIndex={tabIndex}
        title={check.detail}
        aria-current={current ? "true" : undefined}
        onClick={(event) => {
          stop(event);
          openAt(row.key, { check: key, show: null });
        }}
      >
        <span className="reimbursement-matrix-rule-result">{rule.text}</span>{" "}
        {rule.spoken && <span className="reimbursement-matrix-visually-hidden">{rule.spoken}</span>}{" "}
        <VerdictMark check={check} />
      </button>
    );
  };

  return (
    <section className="reimbursement-matrix" aria-labelledby="reimbursement-matrix-title">
      <header className="reimbursement-matrix-header">
        <div>
          <h2 id="reimbursement-matrix-title">Prüfmatrix {overview.year}</h2>
          <p>
            Jede Zeile ist ein Fall: Nachweise, Werte und drei Prüfpunkte. Ein Klick zeigt die
            Fundstelle daneben.
          </p>
        </div>
        <div className="reimbursement-matrix-progress" aria-live="polite">
          <strong>
            {progress.judged} von {progress.total} Prüfpunkten beurteilt
          </strong>
          <span
            className="reimbursement-matrix-progress-bar"
            style={{
              ["--progress" as string]: `${progress.total ? (progress.judged / progress.total) * 100 : 0}%`,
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
          disabled={nextOpen === null}
          onClick={() => goTo(nextOpen)}
        >
          Nächster offener Prüfpunkt
        </button>
        <div className="reimbursement-matrix-columns" role="group" aria-label="Spalten">
          {groups.map((group) => (
            <button
              key={group.id}
              type="button"
              aria-pressed={shown[group.id]}
              onClick={() => toggleGroup(group.id)}
            >
              {group.label}
            </button>
          ))}
        </div>
      </div>
      {actionError && (
        <p role="alert" className="reimbursement-matrix-error">
          {actionError}
        </p>
      )}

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
            <table
              className={`reimbursement-matrix-table${twoRows ? " has-groups" : ""}`}
              aria-label="Prüfmatrix"
            >
              <colgroup span={2} />
              {shown.proofs && <colgroup span={3} className="is-proofs" />}
              {shown.values && <colgroup span={7} className="is-values" />}
              {shown.checks && <colgroup span={3} className="is-checks" />}
              <colgroup span={1} />
              <thead>
                <tr>
                  <th
                    scope="col"
                    rowSpan={twoRows ? 2 : undefined}
                    className="is-check"
                    aria-label="Fall abgeschlossen"
                  >
                    ✓
                  </th>
                  <th scope="col" rowSpan={twoRows ? 2 : undefined}>
                    Fall
                  </th>
                  {shown.proofs && (
                    <th scope="colgroup" colSpan={3} className="is-group">
                      Nachweise
                    </th>
                  )}
                  {shown.values && (
                    <th scope="colgroup" colSpan={7} className="is-group">
                      Werte
                    </th>
                  )}
                  {shown.checks && (
                    <th scope="colgroup" colSpan={3} className="is-group">
                      Prüfungen
                    </th>
                  )}
                  <th scope="col" rowSpan={twoRows ? 2 : undefined}>
                    Stand
                  </th>
                </tr>
                {twoRows && (
                  <tr>
                    {shown.proofs &&
                      (["receipt", "statement", "bank"] as const).map((role) => (
                        <th key={role} scope="col">
                          {ROLE_NAMES[role]}
                        </th>
                      ))}
                    {shown.values &&
                      [
                        "Angefragt",
                        "Übernommen",
                        "Selbstbehalt",
                        "Erstattet",
                        "Quote",
                        "Abzug",
                        "Auf Konto",
                      ].map((label) => (
                        <th key={label} scope="col" className="is-money">
                          {label}
                        </th>
                      ))}
                    {shown.checks &&
                      CHECK_KEYS.map((key) => (
                        <th key={key} scope="col" title={CHECK_LABELS[key].label}>
                          {CHECK_LABELS[key].short}
                        </th>
                      ))}
                  </tr>
                )}
              </thead>
              <tbody onKeyDown={handleKeyDown}>
                {visible.length === 0 && (
                  <tr>
                    <td colSpan={columnCount} className="reimbursement-matrix-empty">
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
                  const isDecided = decided(receipt);
                  const tabIndex = row.key === tabKey ? 0 : -1;
                  const header =
                    row.group !== visible[index - 1]?.group ? (
                      <tr key={`group:${row.group}`} className="reimbursement-matrix-group">
                        <th colSpan={columnCount} scope="colgroup">
                          {row.groupLabel}
                        </th>
                      </tr>
                    ) : null;
                  return [
                    header,
                    <tr
                      key={row.key}
                      ref={(node) => {
                        if (node) rowRefs.current.set(row.key, node);
                        else rowRefs.current.delete(row.key);
                      }}
                      tabIndex={tabIndex}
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
                          aria-label={`${receipt.label}: Fall abgeschlossen`}
                          title={
                            receipt.reviewed_at
                              ? "Fall wieder öffnen (Urteile bleiben)"
                              : "Fall ✓: offene Prüfpunkte bestätigen und abschließen"
                          }
                          onClick={stop}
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
                        {receipt.review_note && (
                          <em title={receipt.review_note}>„{receipt.review_note}“</em>
                        )}
                      </td>
                      {shown.proofs &&
                        (["receipt", "statement", "bank"] as const).map((role) => (
                          <td key={role} className="is-proof">
                            {proofCell(row, role, tabIndex)}
                          </td>
                        ))}
                      {shown.values && (
                        <>
                          <td className="is-money">
                            {valueCell(
                              row,
                              "billed",
                              receipt.billed_minor === null ? (
                                <span className="reimbursement-matrix-unknown">Betrag offen</span>
                              ) : (
                                money(receipt.billed_minor)
                              ),
                              tabIndex,
                            )}
                          </td>
                          <td className="is-money">
                            {isDecided
                              ? valueCell(row, "covered", money(covered(receipt)), tabIndex)
                              : "–"}
                          </td>
                          <td className="is-money">
                            {isDecided && receipt.deductible_minor
                              ? valueCell(
                                  row,
                                  "deductible",
                                  money(receipt.deductible_minor),
                                  tabIndex,
                                )
                              : "–"}
                          </td>
                          <td className="is-money">
                            {isDecided
                              ? valueCell(row, "approved", money(receipt.approved_minor), tabIndex)
                              : "–"}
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
                            {receipt.received_minor
                              ? valueCell(row, "received", money(receipt.received_minor), tabIndex)
                              : "–"}
                          </td>
                        </>
                      )}
                      {shown.checks &&
                        CHECK_KEYS.map((key) => (
                          <td key={key} className="is-rule">
                            {checkCell(row, key, tabIndex)}
                          </td>
                        ))}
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
                  <th scope="row" colSpan={2 + (shown.proofs ? 3 : 0)}>
                    Summe ({visible.length} Zeilen)
                  </th>
                  {shown.values && (
                    <>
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
                    </>
                  )}
                  <td colSpan={(shown.checks ? 3 : 0) + 1} />
                </tr>
              </tfoot>
            </table>
          </div>
          {selected && detailCheck && (
            <MatrixDetail
              key={selected.key}
              row={selected}
              check={detailCheck}
              show={detailFocus?.show ?? null}
              bankCue={detailFocus?.bankCue ?? 0}
              documents={documents}
              suggestions={suggestions}
              money={money}
              formatDate={formatDate}
              loadPage={loadPage}
              loadEvidence={loadEvidence}
              onCheck={(check) => openAt(selected.key, { check, show: null })}
              onShow={(target) => openAt(selected.key, { show: target })}
              onStep={(direction) => goTo(stepOpen(visible, currentPoint, direction))}
              onAdvance={(from, scope) =>
                goTo(
                  stepOpen(visible, from, 1, (point) =>
                    scope === "case"
                      ? point.key === from.key
                      : point.key === from.key && point.check === from.check,
                  ),
                )
              }
              onCheckReview={onCheckReview}
              onReview={onReview}
              onAccept={onAccept}
              onReject={onReject}
              onUnlink={onUnlink}
              onOpenCase={onOpenCase}
              onRegroup={onRegroup}
              onClose={() => choose(null)}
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
