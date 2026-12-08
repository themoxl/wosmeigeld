import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useFormatDate } from "../../hooks/useProfile";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import { receiptLabel } from "../../lib/reimbursementCollections";
import type {
  ChainBankEntry,
  ChainDecision,
  ChainEvidence,
  ChainInvoice,
  ChainLine,
  ChainOutcome,
  ChainSubmissionBasis,
  ReimbursementChain,
} from "../../lib/reimbursementChain";
import { EvidencePageViewer, type FieldLocation } from "./EvidencePageViewer";

/** Was die Kette ueber einen Beleg wissen muss, um seine Seite zu zeigen. */
export interface ChainDocumentMeta {
  original_filename: string;
  /** DMS-Titel; ohne ihn steht der Dateiname. */
  title?: string | null;
  mime_type: string;
  page_count: number | null;
}

export interface ReimbursementChainViewProps {
  chain: ReimbursementChain | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  /** Belege des Haushalts nach ID - fuer Dateiname, Seitenzahl und Dateityp. */
  documents?: ReadonlyMap<string, ChainDocumentMeta>;
  /** Gerenderte PDF-Seite (PNG) eines Belegs. */
  loadDocumentPage?: (documentId: string, page: number) => Promise<Blob>;
  /** Original eines Bildbelegs; dort gibt es keine gerenderten Seiten. */
  loadDocumentFile?: (documentId: string) => Promise<Blob>;
  /** Oeffnet den Beleg in der Dokumentablage, auf Wunsch mit markiertem Feld. */
  onOpenDocument?: (documentId: string, field: string | null) => void;
}

const OUTCOME_META: Record<ChainOutcome, { label: string; symbol: string }> = {
  full: { label: "Voll erstattet", symbol: "✓" },
  reduced: { label: "Gekürzt", symbol: "◐" },
  rejected: { label: "Abgelehnt", symbol: "✕" },
  open: { label: "Offen", symbol: "◷" },
  not_submitted: { label: "Nicht eingereicht", symbol: "○" },
};

const BASIS_LABEL: Record<ChainSubmissionBasis, string> = {
  submission_receipt: "laut Einreichungsbeleg",
  status_change: "laut Statusänderung am Vorgang",
  case_created: "seit Anlage des Vorgangs",
};

const PAYER_TYPE_LABEL: Record<string, string> = {
  pkv: "PKV",
  beihilfe: "Beihilfe",
  supplementary: "Zusatzversicherung",
  other: "Sonstiger Kostenträger",
};

const MANUAL_STATUS_LABEL: Record<string, string> = {
  received: "Entschieden",
  partial: "Teilweise entschieden",
  rejected: "Abgelehnt",
  appeal: "Im Widerspruch",
};

interface ShownEvidence {
  evidence: ChainEvidence;
  label: string;
  value: string;
  page: number;
}

function evidenceKey(evidence: ChainEvidence): string {
  return `${evidence.document_id}:${evidence.field}`;
}

/**
 * Ein Betrag der Kette. Mit Fundstelle ein Knopf, der die Seite des Belegs mit
 * markierter Stelle zeigt; ohne Fundstelle bewusst nur Text - eine Zahl, die
 * klickbar aussieht und nirgendwohin fuehrt, waere eine Behauptung.
 */
function ChainAmount({
  value,
  label,
  evidence,
  activeKey,
  onShow,
}: {
  value: string;
  label: string;
  evidence: ChainEvidence | null;
  activeKey: string | null;
  onShow: (shown: ShownEvidence, trigger: HTMLButtonElement) => void;
}) {
  if (!evidence) {
    return <span className="reimbursement-chain-value">{value}</span>;
  }
  const active = activeKey === evidenceKey(evidence);
  return (
    <button
      type="button"
      className="reimbursement-chain-value reimbursement-chain-value--evidence"
      aria-expanded={active}
      title={
        evidence.approximate
          ? "Ungefähre Fundstelle aus der Bildlesung im Beleg zeigen"
          : "Fundstelle im Beleg zeigen"
      }
      onClick={(event) =>
        onShow({ evidence, label, value, page: evidence.page_number }, event.currentTarget)
      }
    >
      <span className="reimbursement-chain-value-number">{value}</span>
      <span className="reimbursement-chain-value-source">
        Seite {evidence.page_number}
        {evidence.approximate && (
          <span className="reimbursement-chain-approximate"> · ungefähr</span>
        )}
      </span>
      <span className="reimbursement-visually-hidden">: {label} im Beleg zeigen</span>
    </button>
  );
}

function OutcomeBadge({ outcome }: { outcome: ChainOutcome }) {
  const meta = OUTCOME_META[outcome];
  return (
    <span
      className={`reimbursement-chain-outcome reimbursement-chain-outcome--${outcome}`}
      data-outcome={outcome}
    >
      <span aria-hidden="true">{meta.symbol}</span>
      {meta.label}
    </span>
  );
}

export function ReimbursementChainView({
  chain,
  loading = false,
  error = null,
  onRetry,
  documents,
  loadDocumentPage,
  loadDocumentFile,
  onOpenDocument,
}: ReimbursementChainViewProps) {
  const { formatDate } = useFormatDate();
  const baseId = useId();
  const [shown, setShown] = useState<ShownEvidence | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const viewerHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const shownKey = shown ? evidenceKey(shown.evidence) : null;

  const shownDocumentId = shown?.evidence.document_id ?? null;
  const shownMeta = shownDocumentId ? documents?.get(shownDocumentId) : undefined;
  // Unbekannter Beleg: wie ein PDF behandeln - die Seiten-Route ist der
  // Normalfall, und ein Bild ohne Eintrag in der Liste gibt es praktisch nicht.
  const shownIsPdf = !shownMeta || shownMeta.mime_type === "application/pdf";
  const loadShownPage = useCallback(
    (page: number): Promise<Blob> => {
      if (!shownDocumentId) return Promise.reject(new Error("Kein Beleg gewählt"));
      if (!shownIsPdf && loadDocumentFile) return loadDocumentFile(shownDocumentId);
      if (loadDocumentPage) return loadDocumentPage(shownDocumentId, page);
      return Promise.reject(new Error("Keine Seitenansicht verfügbar"));
    },
    [shownDocumentId, shownIsPdf, loadDocumentFile, loadDocumentPage],
  );

  // Der Blick springt zur Fundstelle: Fokus auf ihre Ueberschrift, damit
  // Tastatur und Screenreader dort weiterlesen, wo die Seite erscheint.
  useEffect(() => {
    if (!shownKey) return;
    const heading = viewerHeadingRef.current;
    heading?.focus();
    heading?.scrollIntoView?.({ block: "nearest" });
  }, [shownKey]);

  const closeViewer = () => {
    setShown(null);
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger?.isConnected) trigger.focus();
  };

  // Ein zweiter Klick auf dieselbe Zahl klappt die Fundstelle wieder zu.
  const show = (next: ShownEvidence, trigger: HTMLButtonElement) => {
    if (shownKey === evidenceKey(next.evidence)) {
      closeViewer();
      return;
    }
    triggerRef.current = trigger;
    setShown(next);
  };

  if (loading && !chain) {
    return (
      <p className="reimbursement-chain-state" role="status">
        Kette wird geladen …
      </p>
    );
  }
  if (error && !chain) {
    return (
      <div className="reimbursement-chain-state reimbursement-chain-state--error" role="alert">
        <p>Die Kette konnte nicht geladen werden. {error}</p>
        {onRetry && (
          <button type="button" className="btn-secondary" onClick={onRetry}>
            Erneut laden
          </button>
        )}
      </div>
    );
  }
  if (!chain) return null;

  const money = (minor: number) => formatMinorUnitsAsEuro(minor, chain.currency || "EUR");
  const single = chain.lines.length === 1;
  const hasDecision = chain.lines.some((line) => line.decisions.length > 0);
  const documentName = (documentId: string | null) => {
    if (!documentId) return null;
    const meta = documents?.get(documentId);
    return meta ? receiptLabel(meta) : "Beleg";
  };

  const submittedText = chain.submitted_on
    ? `Eingereicht am ${formatDate(chain.submitted_on)}${
        chain.submitted_on_basis ? ` (${BASIS_LABEL[chain.submitted_on_basis]})` : ""
      }`
    : null;
  const waitingText =
    chain.waiting_days == null
      ? null
      : chain.waiting_days > chain.waiting_threshold_days
        ? `Wartet seit ${chain.waiting_days} Tagen auf den Bescheid – länger als ${chain.waiting_threshold_days} Tage.`
        : `Wartet seit ${chain.waiting_days} ${chain.waiting_days === 1 ? "Tag" : "Tagen"} auf den Bescheid.`;

  const outcomeSentence = (line: ChainLine): string => {
    const billed = money(line.invoice.billed_minor);
    switch (line.outcome) {
      case "full":
        return `Genehmigt ${money(line.approved_minor ?? 0)} bei ${billed} berechnet.`;
      case "reduced":
        return `Genehmigt ${money(line.approved_minor ?? 0)} von ${billed} berechnet – ${money(
          line.difference_minor ?? 0,
        )} weniger.`;
      case "rejected":
        return `Bescheid über ${money(line.approved_minor ?? 0)}: ${billed} werden nicht erstattet.`;
      case "open":
        return submittedText
          ? `${submittedText}, noch kein Bescheid.`
          : "Eingereicht, noch kein Bescheid.";
      case "not_submitted":
        return "Noch nicht eingereicht – es liegt kein Bescheid vor.";
    }
  };

  const differenceParts = (line: ChainLine) =>
    [
      { label: "Selbstbehalt", minor: line.deductible_minor },
      { label: "Nicht erstattungsfähig", minor: line.noncovered_minor },
      { label: "Ohne Grund in den Daten (ungeklärt)", minor: line.unexplained_minor ?? 0 },
    ].filter((part) => part.minor > 0);

  const outcomeBanner = (line: ChainLine, index: number) => {
    const parts =
      line.outcome === "reduced" || line.outcome === "rejected" ? differenceParts(line) : [];
    return (
      <div
        className={`reimbursement-chain-verdict reimbursement-chain-verdict--${line.outcome}`}
        aria-label={single ? "Einordnung" : `Einordnung Position ${index + 1}`}
        role="group"
      >
        <OutcomeBadge outcome={line.outcome} />
        <p>{outcomeSentence(line)}</p>
        {parts.length > 0 && (
          <dl className="reimbursement-chain-difference">
            {parts.map((part) => (
              <div key={part.label}>
                <dt>{part.label}</dt>
                <dd>{money(part.minor)}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    );
  };

  const documentLine = (
    documentId: string | null,
    itemIndex: number | null,
    evidence: ChainEvidence | null,
    emptyText: string,
  ) => {
    if (!documentId) {
      return <p className="reimbursement-chain-source">{emptyText}</p>;
    }
    return (
      <p className="reimbursement-chain-source">
        <span>
          Beleg: {documentName(documentId)}
          {itemIndex != null ? ` · Position ${itemIndex + 1}` : ""}
        </span>
        {!evidence && <span> · keine Fundstelle zum Betrag gespeichert</span>}
        {onOpenDocument && (
          <button
            type="button"
            className="reimbursement-location-link"
            onClick={() => onOpenDocument(documentId, null)}
          >
            Beleg öffnen
          </button>
        )}
      </p>
    );
  };

  const invoiceCard = (invoice: ChainInvoice, key: string) => (
    <section
      className="reimbursement-chain-card reimbursement-chain-card--invoice"
      aria-labelledby={`${baseId}-${key}-invoice`}
    >
      <h4 id={`${baseId}-${key}-invoice`}>Rechnung</h4>
      <p className="reimbursement-chain-card-title">{invoice.provider_name}</p>
      <p className="reimbursement-chain-card-meta">
        {invoice.invoice_number ? `Nr. ${invoice.invoice_number}` : "Ohne Rechnungsnummer"} ·{" "}
        {formatDate(invoice.invoice_date)}
      </p>
      <dl className="reimbursement-chain-figures">
        <div>
          <dt>Berechnet</dt>
          <dd>
            <ChainAmount
              value={money(invoice.billed_minor)}
              label="Rechnungsbetrag"
              evidence={invoice.evidence}
              activeKey={shownKey}
              onShow={show}
            />
          </dd>
        </div>
      </dl>
      {documentLine(
        invoice.document_id,
        invoice.item_index,
        invoice.evidence,
        "Kein Rechnungsbeleg am Vorgang – der Betrag wurde von Hand erfasst.",
      )}
    </section>
  );

  const decisionItem = (decision: ChainDecision, index: number) => {
    const manual = decision.source === "manual";
    const payerType = decision.payer_type
      ? (PAYER_TYPE_LABEL[decision.payer_type] ?? decision.payer_type)
      : null;
    const dateText = decision.statement_date
      ? `Bescheid vom ${formatDate(decision.statement_date)}`
      : decision.recorded_on
        ? `erfasst am ${formatDate(decision.recorded_on)}`
        : null;
    const label = decision.payer_name ? `Genehmigt (${decision.payer_name})` : "Genehmigt";
    return (
      <li
        key={decision.submission_id ?? `manual-${index}`}
        className="reimbursement-chain-decision"
      >
        <p className="reimbursement-chain-card-title">
          {manual ? "Entscheidung am Vorgang" : (decision.payer_name ?? "Kostenträger unbekannt")}
          {payerType && <span className="reimbursement-chain-tag">{payerType}</span>}
        </p>
        <p className="reimbursement-chain-card-meta">
          {[
            decision.reference ? `Nr. ${decision.reference}` : null,
            dateText,
            manual ? (MANUAL_STATUS_LABEL[decision.status] ?? decision.status) : null,
          ]
            .filter(Boolean)
            .join(" · ") || "Ohne Bescheidnummer"}
        </p>
        <dl className="reimbursement-chain-figures">
          <div>
            <dt>Genehmigt</dt>
            <dd>
              <ChainAmount
                value={money(decision.approved_minor)}
                label={label}
                evidence={decision.evidence}
                activeKey={shownKey}
                onShow={show}
              />
            </dd>
          </div>
          {decision.deductible_minor > 0 && (
            <div>
              <dt>Selbstbehalt</dt>
              <dd>
                <span className="reimbursement-chain-value">
                  {money(decision.deductible_minor)}
                </span>
              </dd>
            </div>
          )}
          {decision.noncovered_minor > 0 && (
            <div>
              <dt>Nicht erstattungsfähig</dt>
              <dd>
                <span className="reimbursement-chain-value">
                  {money(decision.noncovered_minor)}
                </span>
              </dd>
            </div>
          )}
        </dl>
        {manual ? (
          <p className="reimbursement-chain-source">
            Von Hand am Vorgang eingetragen – ohne Bescheiddokument und daher ohne Fundstelle.
          </p>
        ) : (
          documentLine(
            decision.document_id,
            decision.item_index,
            decision.evidence,
            "Kein Bescheiddokument gespeichert.",
          )
        )}
      </li>
    );
  };

  const decisionCard = (line: ChainLine, key: string) => (
    <section
      className="reimbursement-chain-card reimbursement-chain-card--decision"
      aria-labelledby={`${baseId}-${key}-decision`}
    >
      <h4 id={`${baseId}-${key}-decision`}>
        {line.decisions.length > 1 ? "Bescheide" : "Bescheid"}
      </h4>
      {line.decisions.length === 0 ? (
        <div className="reimbursement-chain-empty">
          <p className="reimbursement-chain-card-title">Noch kein Bescheid</p>
          <p className="reimbursement-chain-card-meta">
            {line.outcome === "open"
              ? (submittedText ?? "Eingereicht, Datum unbekannt.")
              : "Noch nicht eingereicht."}
          </p>
          {line.outcome === "open" && waitingText && (
            <p className="reimbursement-chain-source">{waitingText}</p>
          )}
        </div>
      ) : (
        <ul className="reimbursement-chain-decisions">{line.decisions.map(decisionItem)}</ul>
      )}
      {line.decisions.length > 1 && line.approved_minor != null && (
        <p className="reimbursement-chain-sum">
          Zusammen genehmigt <strong>{money(line.approved_minor)}</strong>
        </p>
      )}
    </section>
  );

  const bankEntry = (entry: ChainBankEntry) => {
    const date = formatDate(entry.booked_date);
    const payee = entry.payee_label ?? "Ohne Empfängerangabe";
    const shared = Math.abs(entry.transaction_amount_minor) !== Math.abs(entry.amount_minor);
    return (
      <li key={entry.allocation_id} className="reimbursement-chain-bank-entry">
        <span className="reimbursement-chain-tag">
          {entry.allocation_type === "reimbursement" ? "Erstattung" : "Zahlung an die Praxis"}
        </span>
        <span className="reimbursement-chain-card-title">{payee}</span>
        <span className="reimbursement-chain-card-meta">
          {date}
          {shared &&
            ` · Teil einer Buchung über ${money(Math.abs(entry.transaction_amount_minor))}`}
        </span>
        <strong className="reimbursement-chain-value">{money(entry.amount_minor)}</strong>
        <Link
          className="reimbursement-location-link"
          to={`/buchungen?transaction_id=${encodeURIComponent(entry.transaction_id)}`}
        >
          Buchung öffnen
          <span className="reimbursement-visually-hidden">
            : {payee} vom {date}
          </span>
        </Link>
      </li>
    );
  };

  const bankCard = (
    <section
      className="reimbursement-chain-card reimbursement-chain-card--bank"
      aria-labelledby={`${baseId}-bank`}
    >
      <h4 id={`${baseId}-bank`}>Bankeingang</h4>
      {chain.bank.length === 0 ? (
        <div className="reimbursement-chain-empty">
          <p className="reimbursement-chain-card-title">Keine Buchung zugeordnet</p>
          <p className="reimbursement-chain-card-meta">
            Zahlungen werden je Vorgang zugeordnet, nicht je Position.
          </p>
        </div>
      ) : (
        <ul className="reimbursement-chain-bank">{chain.bank.map(bankEntry)}</ul>
      )}
      <dl className="reimbursement-chain-figures">
        <div>
          <dt>Auf dem Konto belegt</dt>
          <dd>
            <span className="reimbursement-chain-value">
              {money(chain.totals.bank_received_minor)}
            </span>
          </dd>
        </div>
      </dl>
    </section>
  );

  const totals = chain.totals;
  const receivedHint = [
    `davon ${money(totals.bank_received_minor)} auf dem Konto belegt`,
    totals.received_without_booking_minor > 0
      ? `${money(totals.received_without_booking_minor)} ohne Buchung`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  const totalRows: { key: string; label: string; minor: number; hint: string; alert?: boolean }[] =
    [
      { key: "billed", label: "Berechnet", minor: totals.billed_minor, hint: "Rechnungsbetrag" },
      {
        key: "submitted",
        label: "Eingereicht",
        minor: totals.submitted_minor,
        hint: totals.submitted_minor > 0 ? "zur Erstattung eingereicht" : "noch nicht eingereicht",
      },
      {
        key: "approved",
        label: "Genehmigt",
        minor: totals.approved_minor,
        hint: hasDecision ? "laut Bescheid" : "noch kein Bescheid",
      },
      {
        key: "expected",
        label: "Erwartet",
        minor: totals.expected_minor,
        hint: "Erwartung am Vorgang",
      },
      { key: "received", label: "Eingegangen", minor: totals.received_minor, hint: receivedHint },
      {
        key: "outstanding",
        label: "Offen",
        minor: totals.outstanding_minor,
        hint: hasDecision
          ? "genehmigt, aber nicht eingegangen"
          : "erwartet, aber nicht eingegangen",
        alert: totals.outstanding_minor > 0,
      },
      {
        key: "excess",
        label: "Überzahlung",
        minor: totals.excess_received_minor,
        hint:
          totals.excess_received_minor > 0
            ? "mehr eingegangen als genehmigt bzw. erwartet"
            : "nicht mehr eingegangen als genehmigt",
        alert: totals.excess_received_minor > 0,
      },
      {
        key: "unexplained",
        label: "Ungeklärt",
        minor: totals.unexplained_minor,
        hint: "Kürzung ohne Selbstbehalt oder nicht erstattungsfähigen Anteil",
        alert: totals.unexplained_minor > 0,
      },
    ];
  const sideFigures = [
    { label: "Selbstbehalt", minor: totals.deductible_minor },
    { label: "Nicht erstattungsfähig", minor: totals.noncovered_minor },
    { label: "An die Praxis gezahlt", minor: totals.paid_to_provider_minor },
  ].filter((item) => item.minor > 0);

  const noteText = (code: string): string => {
    switch (code) {
      case "received_exceeds_approved":
        return `Es ist mehr eingegangen als ${hasDecision ? "genehmigt" : "erwartet"}: ${money(
          totals.excess_received_minor,
        )} zu viel.`;
      case "received_without_booking":
        return `${money(totals.received_without_booking_minor)} sind als eingegangen geführt, ohne dass eine Bankbuchung zugeordnet ist.`;
      case "cash_verification_required":
        return `${money(totals.unverified_received_minor)} stammen aus einer älteren Angabe in einem PDF und sind auf dem Konto nicht nachgewiesen.`;
      case "expected_differs_from_decisions":
        return `Die Erwartung am Vorgang (${money(totals.expected_minor)}) weicht von der Summe der Bescheide (${money(totals.approved_minor)}) ab.`;
      case "decision_overdue":
        return chain.waiting_days != null
          ? `Seit ${chain.waiting_days} Tagen eingereicht und noch kein Bescheid – länger als ${chain.waiting_threshold_days} Tage.`
          : `Länger als ${chain.waiting_threshold_days} Tage eingereicht und noch kein Bescheid.`;
      default:
        return `Befund ohne Beschreibung (Kennung: ${code}).`;
    }
  };

  const viewerLocation: FieldLocation | null = shown
    ? {
        page_number: shown.page,
        box:
          shown.page === shown.evidence.page_number
            ? shown.evidence.box
            : ([0, 0, 0, 0] as [number, number, number, number]),
        method: shown.evidence.method ?? undefined,
      }
    : null;

  return (
    <div className="reimbursement-chain">
      <p className="reimbursement-chain-intro">Beträge mit Seitenangabe öffnen die Fundstelle.</p>

      {single && chain.lines[0] && outcomeBanner(chain.lines[0], 0)}

      <div className="reimbursement-chain-flow">
        <div className="reimbursement-chain-lines">
          {chain.lines.map((line, index) => (
            <article
              key={index}
              className="reimbursement-chain-line"
              aria-label={single ? undefined : `Position ${index + 1}`}
            >
              {!single && outcomeBanner(line, index)}
              <div className="reimbursement-chain-pair">
                {invoiceCard(line.invoice, `l${index}`)}
                <span className="reimbursement-chain-connector" aria-hidden="true">
                  ↔
                </span>
                {decisionCard(line, `l${index}`)}
              </div>
            </article>
          ))}
        </div>
        <span className="reimbursement-chain-connector" aria-hidden="true">
          ↔
        </span>
        {bankCard}
      </div>

      {shown && viewerLocation && (
        <section
          className="reimbursement-chain-evidence"
          aria-labelledby={`${baseId}-evidence-title`}
        >
          <header className="reimbursement-chain-evidence-head">
            <div>
              <h4 id={`${baseId}-evidence-title`} ref={viewerHeadingRef} tabIndex={-1}>
                Fundstelle: {shown.label} {shown.value}
              </h4>
              <p className="reimbursement-chain-card-meta">
                {documentName(shown.evidence.document_id)} · Seite {shown.evidence.page_number}
                {shown.evidence.approximate && " · ungefähre Fundstelle aus der Bildlesung"}
              </p>
            </div>
            <div className="reimbursement-chain-evidence-actions">
              {onOpenDocument && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => onOpenDocument(shown.evidence.document_id, shown.evidence.field)}
                >
                  In der Ablage prüfen
                </button>
              )}
              <button type="button" className="btn-secondary" onClick={closeViewer}>
                Fundstelle schließen
              </button>
            </div>
          </header>
          <EvidencePageViewer
            pageCount={Math.max(
              shownMeta?.page_count ?? shown.evidence.page_number,
              shown.evidence.page_number,
              1,
            )}
            location={viewerLocation}
            rotation={shown.page === shown.evidence.page_number ? shown.evidence.rotation : 0}
            loadPage={loadShownPage}
            onPage={(page) => setShown({ ...shown, page })}
          />
        </section>
      )}

      <section className="reimbursement-chain-totals" aria-labelledby={`${baseId}-totals`}>
        <h4 id={`${baseId}-totals`}>Summen</h4>
        <dl className="reimbursement-chain-totals-grid">
          {totalRows.map((row) => (
            <div
              key={row.key}
              className={
                row.alert
                  ? "reimbursement-chain-total reimbursement-chain-total--alert"
                  : "reimbursement-chain-total"
              }
            >
              <dt>{row.label}</dt>
              <dd>{money(row.minor)}</dd>
              <dd className="reimbursement-chain-total-hint">{row.hint}</dd>
            </div>
          ))}
        </dl>
        {sideFigures.length > 0 && (
          <p className="reimbursement-chain-side">
            {sideFigures.map((item) => `${item.label} ${money(item.minor)}`).join(" · ")}
          </p>
        )}
      </section>

      <section className="reimbursement-chain-notes" aria-labelledby={`${baseId}-notes`}>
        <h4 id={`${baseId}-notes`}>Befunde</h4>
        {chain.notes.length === 0 ? (
          <p className="reimbursement-chain-card-meta">Keine Befunde zu diesem Vorgang.</p>
        ) : (
          <ul>
            {chain.notes.map((code) => (
              <li key={code} data-note={code}>
                {noteText(code)}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
