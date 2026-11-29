import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useFormatDate } from "../../hooks/useProfile";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import {
  contractDocumentCheckQueryKey,
  getContractDocumentCheck,
  type CheckEvidenceLocation,
  type CheckField,
  type CheckStatus,
  type CheckValue,
  type ContractCheckFinding,
  type ContractDocumentCheck,
  type ContractFieldCheck,
} from "../../lib/contractDocumentCheck";
import {
  documentDetailQueryKey,
  documentErrorMessage,
  fetchDocumentPage,
  getDocument,
} from "../../lib/documentsApi";
import { PageEvidenceViewer } from "./PageEvidenceViewer";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documents.css";

const FIELD_LABEL: Record<CheckField, string> = {
  amount_minor: "Betrag",
  interval: "Turnus",
  start_date: "Beginn",
  minimum_term_months: "Mindestlaufzeit",
  notice_period_days: "Kündigungsfrist",
  next_cancellation_date: "Nächster Kündigungstermin",
  price_guarantee_until: "Preisgarantie bis",
};

const STATUS_META: Record<CheckStatus, { label: string; symbol: string }> = {
  match: { label: "stimmt", symbol: "✓" },
  differs: { label: "weicht ab", symbol: "≠" },
  missing_in_document: { label: "fehlt im Dokument", symbol: "–" },
  missing_in_contract: { label: "fehlt im Vertrag", symbol: "+" },
  unknown: { label: "unbekannt", symbol: "?" },
};

const INTERVAL_LABEL: Record<string, string> = {
  weekly: "wöchentlich",
  monthly: "monatlich",
  quarterly: "vierteljährlich",
  half_yearly: "halbjährlich",
  yearly: "jährlich",
};

const ROLE_LABEL = {
  main: "Geprüfte Vertragsfassung",
  price_change: "Preisanpassung",
  other: "Weitere Fassung",
} as const;

const DATE_FIELDS: ReadonlySet<CheckField> = new Set([
  "start_date",
  "next_cancellation_date",
  "price_guarantee_until",
]);

interface ShownEvidence {
  key: string;
  documentId: string;
  field: CheckField;
  location: CheckEvidenceLocation;
  page: number;
  value: string;
}

export interface ContractDocumentCheckViewProps {
  check: ContractDocumentCheck | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  /** Befund no_document: zum Hochladen bzw. Verknuepfen wechseln. */
  onAddDocument?: () => void;
  loadDocumentPage?: (documentId: string, page: number) => Promise<Blob>;
}

/**
 * Pruefansicht Vertragsdokument <-> Vertrag <-> Buchungen (docs/THEA.md 4.7).
 * "Beleg statt Ampel": je Feld stehen die drei belegten Werte nebeneinander,
 * der Status ist Text mit Zeichen, nicht nur Farbe. Unbestaetigte
 * Dokumentwerte sind gestrichelt in der KI-Farbe; Werte mit Fundstelle zeigen
 * die markierte Stelle im Dokument.
 */
export function ContractDocumentCheckView({
  check,
  loading = false,
  error = null,
  onRetry,
  onAddDocument,
  loadDocumentPage,
}: ContractDocumentCheckViewProps) {
  const { formatDate } = useFormatDate();
  const { token, householdId, enabled } = useDocumentsContext();
  const baseId = useId();
  const [shown, setShown] = useState<ShownEvidence | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const viewerHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const shownKey = shown?.key ?? null;
  const shownDocumentId = shown?.documentId ?? null;

  const loadShownPage = useCallback(
    (page: number): Promise<Blob> =>
      shownDocumentId && loadDocumentPage
        ? loadDocumentPage(shownDocumentId, page)
        : Promise.reject(new Error("Keine Seitenansicht verfügbar")),
    [shownDocumentId, loadDocumentPage],
  );

  // Seitenzahl des gezeigten Dokuments - fuer "Seite x von y" und das
  // Weiterblaettern. Derselbe Schluessel wie das Detail der Dokumente-Seite.
  const shownDocumentQuery = useQuery({
    queryKey: documentDetailQueryKey(householdId, shownDocumentId ?? ""),
    queryFn: () => getDocument(token, householdId, shownDocumentId as string),
    enabled: enabled && Boolean(shownDocumentId),
    retry: false,
  });

  useEffect(() => {
    if (!shownKey) return;
    viewerHeadingRef.current?.focus();
    viewerHeadingRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [shownKey]);

  const closeViewer = () => {
    setShown(null);
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger?.isConnected) trigger.focus();
  };

  if (loading && !check) {
    return (
      <p className="documents-muted" role="status">
        Prüfung wird geladen …
      </p>
    );
  }
  if (error && !check) {
    return (
      <div className="documents-error" role="alert">
        Die Prüfung konnte nicht geladen werden. {error}{" "}
        {onRetry && (
          <button type="button" className="btn-secondary" onClick={onRetry}>
            Erneut laden
          </button>
        )}
      </div>
    );
  }
  if (!check) return null;

  const money = (minor: number | null | undefined) =>
    minor == null ? "–" : formatMinorUnitsAsEuro(minor);
  const date = (value: string | null | undefined) => (value ? formatDate(value) : "–");
  const titleOf = (documentId: string | null) =>
    check.documents.find((item) => item.document_id === documentId)?.title ?? "Dokument";

  const format = (field: CheckField, value: CheckValue): string | null => {
    if (value === null || value === undefined || value === "") return null;
    if (field === "amount_minor") return formatMinorUnitsAsEuro(Number(value));
    if (field === "interval") return INTERVAL_LABEL[String(value)] ?? String(value);
    if (DATE_FIELDS.has(field)) return formatDate(String(value));
    if (field === "minimum_term_months") {
      return `${value} ${Number(value) === 1 ? "Monat" : "Monate"}`;
    }
    if (field === "notice_period_days") return `${value} ${Number(value) === 1 ? "Tag" : "Tage"}`;
    return String(value);
  };

  const findingText = (finding: ContractCheckFinding): string => {
    switch (finding.code) {
      case "no_document":
        return "Mit diesem Vertrag ist noch kein Vertragsdokument verknüpft. Lade den Vertrag oder die Police hoch oder verknüpfe ein vorhandenes Dokument – dann lässt er sich gegen die Buchungen prüfen.";
      case "document_not_read":
        return `Das Vertragsdokument liefert noch keine Felder: ${finding.message.replace(/\.$/, "")}. Auf der Dokumentseite kannst du es neu verarbeiten oder die Felder selbst eintragen.`;
      case "price_increase_without_document":
        return finding.document_minor != null
          ? `Die Buchungen zeigen seit ${date(finding.since)} ${money(finding.bank_minor)} statt ${money(finding.document_minor)} laut Dokument – ohne ein Preisschreiben mit diesem Betrag.`
          : `Die Buchungen sind seit ${date(finding.since)} auf ${money(finding.bank_minor)} gestiegen – ohne ein Preisschreiben dazu.`;
      case "document_amount_differs_from_bookings":
        return `Die Buchungen (${money(finding.bank_minor)} seit ${date(finding.since)}) weichen vom Betrag laut Dokument (${money(finding.document_minor)}) ab.`;
      case "price_guarantee_active_but_increase":
        return `Trotz Preisgarantie laut Dokument steigt der Betrag seit ${date(finding.since)} auf ${money(finding.bank_minor)} (garantiert: ${money(finding.document_minor)}).`;
      case "document_unconfirmed":
        return `Die Felder von „${titleOf(finding.document_id)}“ sind ein KI-Vorschlag und noch nicht bestätigt.`;
      case "notice_deadline_upcoming":
        return `Kündigung laut Vertrag noch bis ${date(finding.deadline_on)} möglich${
          finding.days_left != null
            ? ` (${finding.days_left} ${finding.days_left === 1 ? "Tag" : "Tage"})`
            : ""
        } – sonst verlängert er sich zum ${date(finding.term_ends_on)}.`;
      default:
        return finding.message;
    }
  };

  const documentCell = (row: ContractFieldCheck) => {
    const value = format(row.field, row.document.value);
    if (!value) {
      return (
        <span className="documents-muted">
          {row.document.confirmed === null ? "kein ausgelesenes Dokument" : "nicht genannt"}
        </span>
      );
    }
    const unconfirmed = row.document.confirmed === false;
    const location = row.document.evidence?.locations?.[0];
    const documentId = row.document.evidence?.document_id ?? row.document.document_id;
    const key = `${row.field}:${documentId ?? ""}`;
    return (
      <span
        className={unconfirmed ? "check-doc-value check-doc-value--unconfirmed" : "check-doc-value"}
      >
        <span className="check-doc-figure">{value}</span>
        {unconfirmed && <span className="check-unconfirmed">unbestätigt</span>}
        {location && documentId && (
          <button
            type="button"
            className="documents-link-button"
            aria-expanded={shownKey === key}
            onClick={(event) => {
              if (shownKey === key) {
                closeViewer();
                return;
              }
              triggerRef.current = event.currentTarget;
              setShown({
                key,
                documentId,
                field: row.field,
                location,
                page: location.page_number,
                value,
              });
            }}
          >
            Seite {location.page_number}
            {location.method?.startsWith("vision") ? " · ungefähr" : ""}
            <span className="documents-visually-hidden">
              : Fundstelle von {FIELD_LABEL[row.field]} im Dokument zeigen
            </span>
          </button>
        )}
      </span>
    );
  };

  const main = check.documents.find((item) => item.document_id === check.main_document_id) ?? null;

  return (
    <div className="contract-check">
      <div className="contract-check-head">
        <p className="documents-muted">
          Dokument, Vertrag und Buchungen nebeneinander, Stand {formatDate(check.checked_on)}.
          {main && (
            <>
              {" "}
              Geprüfte Fassung:{" "}
              <Link to={`/dokumente?document_id=${encodeURIComponent(main.document_id)}`}>
                {main.title}
              </Link>
              {main.confirmed ? " (bestätigt)" : " (unbestätigt)"}.
            </>
          )}
        </p>
      </div>

      {check.findings.length > 0 && (
        <section className="contract-check-findings" aria-labelledby={`${baseId}-findings`}>
          <h4 id={`${baseId}-findings`}>Befunde</h4>
          <ul>
            {check.findings.map((finding, index) => (
              <li
                key={`${finding.code}-${finding.document_id ?? index}`}
                data-finding={finding.code}
              >
                <span>{findingText(finding)}</span>
                {finding.code === "no_document" && onAddDocument && (
                  <button type="button" className="btn-primary" onClick={onAddDocument}>
                    Dokument hinzufügen
                  </button>
                )}
                {(finding.code === "document_not_read" ||
                  finding.code === "document_unconfirmed") &&
                  finding.document_id && (
                    <Link
                      className="btn-secondary"
                      to={`/dokumente?document_id=${encodeURIComponent(finding.document_id)}`}
                    >
                      {finding.code === "document_unconfirmed"
                        ? "Felder prüfen und bestätigen"
                        : "Dokument öffnen"}
                    </Link>
                  )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div
        className="contract-check-table-region"
        role="region"
        aria-label="Felder im Vergleich"
        tabIndex={0}
      >
        <table className="contract-check-table">
          <thead>
            <tr>
              <th scope="col">Feld</th>
              <th scope="col">Dokument</th>
              <th scope="col">Vertrag</th>
              <th scope="col">Bank</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {check.fields.map((row) => {
              const contractValue = format(row.field, row.contract.value);
              const bankValue = format(row.field, row.bank.value);
              const meta = STATUS_META[row.status];
              return (
                <tr
                  key={row.field}
                  className={`contract-check-row contract-check-row--${row.status}`}
                >
                  <th scope="row">
                    {FIELD_LABEL[row.field]}
                    {row.note && <span className="contract-check-note">{row.note}</span>}
                  </th>
                  <td data-label="Dokument">{documentCell(row)}</td>
                  <td data-label="Vertrag">
                    {contractValue ?? <span className="documents-muted">nicht erfasst</span>}
                  </td>
                  <td data-label="Bank">
                    {bankValue ? (
                      <>
                        {bankValue}
                        {row.bank.since && (
                          <span className="contract-check-since">
                            seit {formatDate(row.bank.since)}
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="documents-muted">–</span>
                    )}
                  </td>
                  <td data-label="Status">
                    <span
                      className={`contract-check-status contract-check-status--${row.status}`}
                      data-status={row.status}
                    >
                      <span aria-hidden="true">{meta.symbol}</span> {meta.label}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {shown && (
        <section className="contract-check-evidence" aria-labelledby={`${baseId}-evidence`}>
          <header className="contract-check-evidence-head">
            <div>
              <h4 id={`${baseId}-evidence`} ref={viewerHeadingRef} tabIndex={-1}>
                Fundstelle: {FIELD_LABEL[shown.field]} {shown.value}
              </h4>
              <p className="documents-muted">
                {titleOf(shown.documentId)} · Seite {shown.location.page_number}
              </p>
            </div>
            <div className="documents-actions">
              <Link
                className="btn-secondary"
                to={`/dokumente?document_id=${encodeURIComponent(shown.documentId)}`}
              >
                Dokument öffnen
              </Link>
              <button type="button" className="btn-secondary" onClick={closeViewer}>
                Fundstelle schließen
              </button>
            </div>
          </header>
          <PageEvidenceViewer
            pageCount={Math.max(
              shownDocumentQuery.data?.page_count ?? shown.location.page_number,
              shown.page,
              1,
            )}
            page={shown.page}
            onPage={(page) => setShown({ ...shown, page })}
            loadPage={loadShownPage}
            rotation={
              shown.page === shown.location.page_number ? (shown.location.rotation ?? 0) : 0
            }
            highlights={
              shown.page === shown.location.page_number && shown.location.box.length === 4
                ? [
                    {
                      key: shown.key,
                      box: shown.location.box as [number, number, number, number],
                      label: `Fundstelle: ${FIELD_LABEL[shown.field]}`,
                      tone: "ai",
                      active: true,
                    },
                  ]
                : []
            }
            approximate={shown.location.method?.startsWith("vision") ?? false}
            imageAlt={`Seite ${shown.page} von „${titleOf(shown.documentId)}“`}
            navLabel="Seiten des Dokuments"
          />
        </section>
      )}

      {check.documents.length > 0 && (
        <section className="contract-check-documents" aria-labelledby={`${baseId}-documents`}>
          <h4 id={`${baseId}-documents`}>Unterlagen</h4>
          <ul>
            {check.documents.map((item) => (
              <li key={item.document_id}>
                <span className="documents-chip">{ROLE_LABEL[item.role]}</span>
                <Link to={`/dokumente?document_id=${encodeURIComponent(item.document_id)}`}>
                  {item.title}
                </Link>
                <span className="documents-muted">
                  {item.effective_from
                    ? `gilt ab ${formatDate(item.effective_from)}`
                    : date(item.document_date)}
                  {item.amount_minor != null ? ` · ${money(item.amount_minor)}` : ""}
                  {item.extraction_status === "confirmed"
                    ? " · bestätigt"
                    : item.extraction_status === "proposed"
                      ? " · unbestätigt"
                      : " · nicht ausgelesen"}
                  {item.is_superseded ? " · abgelöst" : ""}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="contract-check-bank" aria-labelledby={`${baseId}-bank`}>
        <h4 id={`${baseId}-bank`}>Preistreppe laut Buchungen</h4>
        {check.bank.stages.length === 0 ? (
          <p className="documents-muted">Dem Vertrag sind noch keine Buchungen zugeordnet.</p>
        ) : (
          <ul>
            {check.bank.stages.map((stage) => (
              <li key={stage.valid_from}>
                <strong>{money(stage.amount_minor)}</strong>{" "}
                <span className="documents-muted">
                  {stage.valid_to
                    ? `vom ${formatDate(stage.valid_from)} bis ${formatDate(stage.valid_to)}`
                    : `seit ${formatDate(stage.valid_from)}`}{" "}
                  · {stage.transaction_count}{" "}
                  {stage.transaction_count === 1 ? "Buchung" : "Buchungen"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** Laedt die Pruefung eines Vertrags; die Darstellung ist reine Anzeige. */
export function ContractDocumentCheckPanel({
  contractId,
  onAddDocument,
}: {
  contractId: string;
  onAddDocument?: () => void;
}) {
  const { token, householdId, enabled } = useDocumentsContext();
  const checkQuery = useQuery({
    queryKey: contractDocumentCheckQueryKey(householdId, contractId),
    queryFn: () => getContractDocumentCheck(token, householdId, contractId),
    enabled,
  });
  const loadDocumentPage = useCallback(
    (documentId: string, page: number) => fetchDocumentPage(token, householdId, documentId, page),
    [token, householdId],
  );
  return (
    <ContractDocumentCheckView
      check={checkQuery.data ?? null}
      loading={checkQuery.isLoading}
      error={checkQuery.error ? documentErrorMessage(checkQuery.error) : null}
      onRetry={() => void checkQuery.refetch()}
      onAddDocument={onAddDocument}
      loadDocumentPage={loadDocumentPage}
    />
  );
}
