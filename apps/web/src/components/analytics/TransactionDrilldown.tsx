import { hashKey } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { DetailPanel } from "../DetailPanel";
import { ProvenancePanel } from "../ProvenancePanel";
import { TransactionTable } from "./TransactionTable";
import { useHousehold } from "../../household/HouseholdProvider";
import { useAnalyticsQuery } from "../../hooks/useAnalytics";
import type { AnalyticsQuery } from "../../lib/types";

// „Zahl anklicken, Buchungen sehen" - an einer Stelle geloest.
//
// Jede aggregierte Zahl im Produkt (Berichtszeile, Budgetzeile, Matrixzelle,
// Empfehlung) ist eine Behauptung ueber einen Buchungsbestand. Ohne Weg zu den
// einzelnen Buchungen bleibt sie unueberpruefbar. Die Komponente bekommt eine
// fertige Zeilenabfrage und uebernimmt Laden, Anzeige und den Sprung in die
// Einzelbuchung.
//
// Der Umweg ueber denselben Analytics-Endpunkt ist Absicht: die Detailliste
// entsteht aus derselben Abfrage wie die Summe darueber. Ein eigener
// Detailpfad koennte anders filtern - und dann widersprechen sich Summe und
// Liste, ohne dass es jemandem auffaellt.

interface TransactionDrilldownProps {
  title: string;
  query: AnalyticsQuery;
  /** Zusatzzeile unter dem Titel, z. B. der Zeitraum oder die Kennzahl. */
  subtitle?: string;
  className?: string;
  onClose: () => void;
  onBack?: () => void;
  backLabel?: string;
}

const SUMMARY_COLUMNS = ["payee", "date", "amount"];

export function TransactionDrilldown(props: TransactionDrilldownProps) {
  const { selectedHouseholdId } = useHousehold();
  const [openedHouseholdId] = useState(selectedHouseholdId);
  const close = useEffectEvent(props.onClose);
  const householdChanged = openedHouseholdId !== selectedHouseholdId;
  useEffect(() => {
    if (householdChanged) close();
  }, [householdChanged]);

  if (householdChanged) return null;
  return <DrilldownSelection key={hashKey([props.title, props.query])} {...props} />;
}

function DrilldownSelection({
  title,
  query,
  subtitle,
  className,
  onClose,
  onBack,
  backLabel,
}: TransactionDrilldownProps) {
  const { data, isLoading, isError, isPlaceholderData } = useAnalyticsQuery(query, true);
  const [detailTransactionId, setDetailTransactionId] = useState<string | null>(null);
  const [allColumns, setAllColumns] = useState(false);
  const rowTrigger = useRef<HTMLElement | null>(null);
  const showDetails = detailTransactionId !== null;
  const busy = isLoading || isPlaceholderData;
  const summaryKeys = SUMMARY_COLUMNS.filter((key) =>
    data?.columns.some((column) => column.key === key),
  );
  const compact = !allColumns && summaryKeys.length > 0;

  useLayoutEffect(() => {
    if (!showDetails && rowTrigger.current?.isConnected) {
      rowTrigger.current.focus();
      rowTrigger.current = null;
    }
  }, [showDetails]);

  return (
    <DetailPanel
      title={showDetails ? "Buchung" : title}
      subtitle={showDetails ? title : subtitle}
      className={className}
      onClose={onClose}
      onBack={showDetails ? () => setDetailTransactionId(null) : onBack}
      backLabel={showDetails ? undefined : backLabel}
    >
      <div className="transaction-drilldown" hidden={showDetails}>
        {busy && <p role="status">Buchungen werden geladen…</p>}
        {isError && (
          <p role="alert" className="status-error">
            Die Buchungen konnten nicht geladen werden.
          </p>
        )}
        {data && !busy && (
          <>
            {data.rows.length > 0 && summaryKeys.length > 0 && (
              <button
                type="button"
                className="btn-secondary transaction-drilldown__columns"
                aria-pressed={allColumns}
                onClick={() => setAllColumns((current) => !current)}
              >
                Alle Spalten
              </button>
            )}
            <TransactionTable
              result={data}
              visibleKeys={compact ? summaryKeys : undefined}
              compact={compact}
              onRowClick={(row) => {
                if (typeof row.transaction_id === "string") {
                  rowTrigger.current = document.activeElement as HTMLElement | null;
                  setDetailTransactionId(row.transaction_id);
                }
              }}
            />
          </>
        )}
      </div>
      {detailTransactionId && <ProvenancePanel transactionId={detailTransactionId} />}
    </DetailPanel>
  );
}
