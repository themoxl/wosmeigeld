import { StyleSheet, Text, View } from "react-native";
import type { BankConnection, BankFetchRun } from "../api/types";
import { useBankOverview, useCanRequestBankFetch, useRequestBankFetch } from "../hooks/useBank";
import { leading, space, typeScale, useTheme, type AccentTone } from "../theme";
import { PrimaryButton } from "./PrimaryButton";
import { Badge, Card, CardLabel, DataRow } from "./ui";

// Nur Rueckfall: der Worker schreibt zu jedem Durchlauf eine eigene Meldung
// (status_message), die immer Vorrang hat. Wortlaut wie in der Weboberflaeche.
const RUN_STATUS_FALLBACK: Record<BankFetchRun["status"], string> = {
  queued: "Wartet auf den Start …",
  running: "Läuft …",
  awaiting_tan: "Wartet auf die Freigabe in der Banking-App …",
  completed: "Abgeschlossen.",
  failed: "Fehlgeschlagen.",
  tan_timeout: "Die Freigabe kam nicht rechtzeitig.",
};

function runBadge(run: BankFetchRun | null): { label: string; tone: AccentTone } | null {
  if (!run) return null;
  if (run.status === "awaiting_tan") return { label: "Freigabe nötig", tone: "highlight" };
  if (run.is_active) return { label: "Läuft", tone: "info" };
  if (run.status === "failed" || run.status === "tan_timeout") {
    return { label: "Fehlgeschlagen", tone: "warning" };
  }
  return null;
}

function runFailed(run: BankFetchRun | null): boolean {
  return run?.status === "failed" || run?.status === "tan_timeout";
}

/** Importlaeufe des letzten Abrufs, in denen noch etwas zu pruefen ist. */
function importsToReview(run: BankFetchRun | null) {
  if (!run || run.status !== "completed" || (run.to_review ?? 0) <= 0) return [];
  return (run.accounts ?? []).filter(
    (account) =>
      account.import_run_id &&
      (account.new ?? 0) + (account.transfers ?? 0) + (account.possible_duplicates ?? 0) > 0,
  );
}

type Props = {
  /** Oeffnet einen abgerufenen Import in der Staging-Vorschau des Importbildschirms. */
  onReview?: (importRunId: string) => void;
};

/**
 * Bankabruf (finanzblick oder FinTS) auf dem Importbildschirm: Stand je Verbindung und
 * "Jetzt abrufen". Eingerichtet wird nur in der Weboberflaeche.
 *
 * Laedt die Uebersicht noch, scheitert sie oder bietet der Server keinen
 * Bankabruf an, rendert die Karte nichts - der Dateiimport darunter bleibt
 * davon unberuehrt.
 */
export function BankFetchCard({ onReview }: Props) {
  const theme = useTheme();
  const { data: overview } = useBankOverview();
  const fetchMutation = useRequestBankFetch();
  const canFetch = useCanRequestBankFetch();

  if (!overview || !overview.available) return null;

  if (overview.connections.length === 0) {
    return (
      <Text style={[styles.text, { color: theme.textMuted }]}>
        Umsätze automatisch von der Bank holen: in der Web-App unter Einstellungen ›
        Bankverbindungen einrichten.
      </Text>
    );
  }

  return (
    <Card>
      <CardLabel>Bankabruf</CardLabel>
      {overview.connections.map((connection, index) => (
        <ConnectionItem
          key={connection.id}
          connection={connection}
          divider={index < overview.connections.length - 1}
          canFetch={canFetch}
          pending={fetchMutation.isPending && fetchMutation.variables === connection.id}
          busy={fetchMutation.isPending}
          error={
            fetchMutation.isError && fetchMutation.variables === connection.id
              ? fetchMutation.error?.message || "Der Abruf konnte nicht gestartet werden."
              : null
          }
          onFetch={() => fetchMutation.mutate(connection.id)}
          onReview={onReview}
        />
      ))}
    </Card>
  );
}

function ConnectionItem({
  connection,
  divider,
  canFetch,
  pending,
  busy,
  error,
  onFetch,
  onReview,
}: {
  connection: BankConnection;
  divider: boolean;
  canFetch: boolean;
  pending: boolean;
  busy: boolean;
  error: string | null;
  onFetch: () => void;
  onReview?: (importRunId: string) => void;
}) {
  const theme = useTheme();
  const run = connection.latest_run;
  const badge = runBadge(run);
  const statusText = run
    ? run.status_message?.trim() || RUN_STATUS_FALLBACK[run.status]
    : "Noch kein Abruf";
  const toReview = run && !run.is_active && run.status === "completed" ? (run.to_review ?? 0) : 0;
  const reviewImports = importsToReview(run);
  const ready = connection.setup_step === "ready";

  return (
    <View
      style={[styles.item, divider ? [styles.divider, { borderBottomColor: theme.border }] : null]}
    >
      <DataRow
        title={connection.label}
        avatarIcon="business-outline"
        titleBadge={badge ? <Badge label={badge.label} tone={badge.tone} size="small" /> : null}
        divider={false}
      />
      <Text style={[styles.text, { color: runFailed(run) ? theme.warning : theme.textSecondary }]}>
        {statusText}
      </Text>

      {run?.status === "awaiting_tan" ? (
        <Card tone="highlight" density="compact">
          <Text style={[styles.tanTitle, { color: theme.highlight }]} accessibilityRole="alert">
            Bitte in der Banking-App freigeben
          </Text>
          {run.tan_challenge ? (
            <Text style={[styles.text, { color: theme.textPrimary }]}>{run.tan_challenge}</Text>
          ) : null}
        </Card>
      ) : null}

      {toReview > 0 ? (
        <Text style={[styles.text, { color: theme.textPrimary }]}>
          {toReview === 1 ? "1 Buchung zum Prüfen" : `${toReview} Buchungen zum Prüfen`}
          {onReview && reviewImports.length > 0
            ? " – „Prüfen“ öffnet sie unten in der Staging-Vorschau."
            : "."}
        </Text>
      ) : null}
      {onReview
        ? reviewImports.map((account) => (
            <PrimaryButton
              key={account.import_run_id as string}
              label={
                reviewImports.length > 1 && account.label?.trim()
                  ? `${account.label.trim()} prüfen`
                  : "Prüfen"
              }
              variant="secondary"
              size="compact"
              onPress={() => onReview(account.import_run_id as string)}
            />
          ))
        : null}

      {error ? (
        <Card tone="warning" density="compact">
          <Text style={[styles.text, { color: theme.warning }]} accessibilityRole="alert">
            {error}
          </Text>
        </Card>
      ) : null}

      {ready && canFetch ? (
        <PrimaryButton
          label="Jetzt abrufen"
          size="compact"
          onPress={onFetch}
          loading={pending}
          disabled={!!run?.is_active || busy}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  item: {
    gap: space.sm,
    paddingBottom: space.md,
  },
  divider: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  text: {
    fontSize: typeScale.body,
    lineHeight: leading(typeScale.body),
  },
  tanTitle: {
    fontSize: typeScale.body,
    fontWeight: "700",
  },
});
