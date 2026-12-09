import { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { BankAccountLink, BankConnection, BankFetchRun } from "../api/types";
import { useAccounts } from "../hooks/useAccounts";
import { useBankOverview, useCanRequestBankFetch, useRequestBankFetch } from "../hooks/useBank";
import { leading, MIN_TOUCH, radii, space, typeScale, useTheme, type AccentTone } from "../theme";
import { formatNumericDate } from "../utils/dates";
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

/**
 * Bankkonten, deren Abruf-Import noch zur Pruefung offen ist. Je Konto statt
 * aus dem letzten Abruf gelesen: nach einem Abruf einzelner Konten bleibt so
 * erreichbar, was bei den uebrigen noch liegt. Waehrend eines Abrufs keine -
 * der ersetzt den offenen Import gerade.
 */
function linksToReview(connection: BankConnection): BankAccountLink[] {
  if (connection.latest_run?.is_active) return [];
  return connection.accounts.filter((link) => link.open_import_run_id);
}

/**
 * Die Konten, auf die der letzte Abruf beschraenkt war (leer: er galt allen).
 * Seine Meldung "keine neuen Buchungen" gilt dann nur fuer diese. Nur nach
 * einem gelungenen Abruf: ein gescheiterter hat nichts abgerufen.
 */
function partialFetchLinks(connection: BankConnection): BankAccountLink[] {
  const run = connection.latest_run;
  const chosen = run?.kind === "fetch" && run.status === "completed" ? run.account_link_ids : null;
  if (!chosen?.length) return [];
  return connection.accounts.filter((link) => chosen.includes(link.id));
}

/**
 * Bankkonten, die ein Abruf mitnimmt: einem Konto der App zugeordnet und mit
 * Haken. Dieselbe Regel prueft der Server fuer jede genannte ID.
 */
function fetchableLinks(connection: BankConnection): BankAccountLink[] {
  return connection.accounts.filter((link) => link.account_id && link.fetch_enabled);
}

/**
 * Hauptzeile: das Konto der App, in dem die Umsaetze landen. Die Bezeichnung
 * der Bank ist nur Rueckfall, solange die Kontenliste laedt oder das Konto
 * darin fehlt.
 */
function linkTitle(link: BankAccountLink, accountNames: ReadonlyMap<string, string>): string {
  const accountName = link.account_id ? accountNames.get(link.account_id) : undefined;
  return accountName || link.label?.trim() || "Konto";
}

function linkDetail(link: BankAccountLink, title: string): string {
  const bankLabel = link.label?.trim();
  return [
    bankLabel && bankLabel !== title ? bankLabel : null,
    link.iban_masked?.trim() || null,
    link.fetched_until ? `abgerufen bis ${formatNumericDate(link.fetched_until)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function fetchButtonLabel(total: number, selected: number): string {
  if (total <= 1) return "Jetzt abrufen";
  if (selected === 0) return "Kein Konto gewählt";
  if (selected === total) return `Alle ${total} Konten abrufen`;
  return `${selected} von ${total} Konten abrufen`;
}

const SETUP_HINT = "zuordnen geht in der Web-App unter Einstellungen › Bankverbindungen.";

function notFetchedHint(count: number): string {
  return count === 1
    ? `1 weiteres Konto dieser Verbindung wird nicht abgerufen – ${SETUP_HINT}`
    : `${count} weitere Konten dieser Verbindung werden nicht abgerufen – ${SETUP_HINT}`;
}

function scheduleHint(time: string, count: number): string {
  return count === 1
    ? `Täglich um ${time} Uhr wird dieses Konto automatisch abgerufen.`
    : `Täglich um ${time} Uhr werden automatisch alle ${count} Konten abgerufen.`;
}

type Props = {
  /** Oeffnet einen abgerufenen Import in der Staging-Vorschau des Importbildschirms. */
  onReview?: (importRunId: string) => void;
};

/**
 * Bankabruf (finanzblick oder FinTS) auf dem Importbildschirm: Stand je
 * Verbindung, die Konten, die ein Abruf mitnimmt, und der Abruf selbst - fuer
 * alle oder nur fuer die angehakten Konten. Eingerichtet wird nur in der
 * Weboberflaeche.
 *
 * Laedt die Uebersicht noch, scheitert sie oder bietet der Server keinen
 * Bankabruf an, rendert die Karte nichts - der Dateiimport darunter bleibt
 * davon unberuehrt.
 */
export function BankFetchCard({ onReview }: Props) {
  const theme = useTheme();
  const { data: overview } = useBankOverview();
  const { data: accounts } = useAccounts();
  const fetchMutation = useRequestBankFetch();
  const canFetch = useCanRequestBankFetch();

  const accountNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const account of accounts ?? []) {
      names.set(account.id, account.name);
    }
    return names;
  }, [accounts]);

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
          accountNames={accountNames}
          divider={index < overview.connections.length - 1}
          canFetch={canFetch}
          pending={
            fetchMutation.isPending && fetchMutation.variables?.connectionId === connection.id
          }
          busy={fetchMutation.isPending}
          error={
            fetchMutation.isError && fetchMutation.variables?.connectionId === connection.id
              ? fetchMutation.error?.message || "Der Abruf konnte nicht gestartet werden."
              : null
          }
          onFetch={(accountLinkIds) =>
            // "Alle" geht ohne Liste hinaus: gemeint ist, was beim Start des
            // Laufs eingerichtet ist, nicht der Stand dieser Anzeige.
            fetchMutation.mutate(
              accountLinkIds
                ? { connectionId: connection.id, accountLinkIds }
                : { connectionId: connection.id },
            )
          }
          onReview={onReview}
        />
      ))}
    </Card>
  );
}

function ConnectionItem({
  connection,
  accountNames,
  divider,
  canFetch,
  pending,
  busy,
  error,
  onFetch,
  onReview,
}: {
  connection: BankConnection;
  accountNames: ReadonlyMap<string, string>;
  divider: boolean;
  canFetch: boolean;
  pending: boolean;
  busy: boolean;
  error: string | null;
  /** Ohne IDs: alle zum Abruf eingerichteten Konten. */
  onFetch: (accountLinkIds?: string[]) => void;
  onReview?: (importRunId: string) => void;
}) {
  const theme = useTheme();
  // Gemerkt wird, was abgewaehlt ist, nicht was gewaehlt ist: ein Konto, das
  // spaeter dazukommt, ist so von selbst dabei, und die Auswahl haengt nicht
  // an der Kontenliste, die waehrend eines Abrufs alle 2 s neu eintrifft.
  const [deselected, setDeselected] = useState<ReadonlySet<string>>(() => new Set());

  const run = connection.latest_run;
  const badge = runBadge(run);
  const statusText = run
    ? run.status_message?.trim() || RUN_STATUS_FALLBACK[run.status]
    : "Noch kein Abruf";
  const toReview = run && !run.is_active && run.status === "completed" ? (run.to_review ?? 0) : 0;
  const reviewLinks = linksToReview(connection);
  const partial = partialFetchLinks(connection);
  const ready = connection.setup_step === "ready";

  const fetchable = ready ? fetchableLinks(connection) : [];
  // Bei einem einzigen Konto gibt es nichts auszuwaehlen, und Leser stossen
  // keinen Abruf an - beide sehen die Liste ohne Haken.
  const selectable = canFetch && fetchable.length >= 2;
  const selected = selectable ? fetchable.filter((link) => !deselected.has(link.id)) : fetchable;
  const noneSelected = selectable && selected.length === 0;
  const locked = !!run?.is_active || busy;
  const notFetched = connection.accounts.length - fetchable.length;

  const toggle = (linkId: string) =>
    setDeselected((current) => {
      const next = new Set(current);
      if (!next.delete(linkId)) next.add(linkId);
      return next;
    });

  const startFetch = () => {
    // Eine leere Auswahl darf nie als "alle" beim Server ankommen.
    if (noneSelected) return;
    onFetch(selected.length < fetchable.length ? selected.map((link) => link.id) : undefined);
  };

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
      {partial.length > 0 ? (
        <Text style={[styles.hint, { color: theme.textMuted }]}>
          Abgerufen wurde nur: {partial.map((link) => linkTitle(link, accountNames)).join(", ")}
        </Text>
      ) : null}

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
          {onReview && reviewLinks.length > 0
            ? " – „Prüfen“ öffnet sie unten in der Staging-Vorschau."
            : "."}
        </Text>
      ) : null}
      {onReview
        ? reviewLinks.map((link) => (
            <PrimaryButton
              key={link.id}
              label={reviewLinks.length > 1 ? `${linkTitle(link, accountNames)} prüfen` : "Prüfen"}
              variant="secondary"
              size="compact"
              onPress={() => onReview(link.open_import_run_id as string)}
            />
          ))
        : null}

      {fetchable.length > 0 ? (
        <View style={styles.accounts}>
          <Text style={[styles.accountsHeading, { color: theme.textSecondary }]}>
            {selectable ? "Konten für diesen Abruf" : "Wird abgerufen"}
          </Text>
          {fetchable.map((link) => (
            <AccountRow
              key={link.id}
              link={link}
              title={linkTitle(link, accountNames)}
              checked={selectable ? !deselected.has(link.id) : null}
              disabled={locked}
              onToggle={() => toggle(link.id)}
            />
          ))}
          {notFetched > 0 ? (
            <Text style={[styles.hint, { color: theme.textMuted }]}>
              {notFetchedHint(notFetched)}
            </Text>
          ) : null}
          {connection.schedule_enabled ? (
            <Text style={[styles.hint, { color: theme.textMuted }]}>
              {scheduleHint(connection.schedule_time, fetchable.length)}
            </Text>
          ) : null}
        </View>
      ) : null}

      {error ? (
        <Card tone="warning" density="compact">
          <Text style={[styles.text, { color: theme.warning }]} accessibilityRole="alert">
            {error}
          </Text>
        </Card>
      ) : null}

      {ready && canFetch ? (
        <PrimaryButton
          label={fetchButtonLabel(fetchable.length, selected.length)}
          size="compact"
          onPress={startFetch}
          loading={pending}
          disabled={locked || noneSelected}
        />
      ) : null}
    </View>
  );
}

function AccountRow({
  link,
  title,
  checked,
  disabled,
  onToggle,
}: {
  link: BankAccountLink;
  title: string;
  /** null: Zeile ohne Haken, es gibt nichts auszuwaehlen. */
  checked: boolean | null;
  disabled: boolean;
  onToggle: () => void;
}) {
  const theme = useTheme();
  const detail = linkDetail(link, title);
  const warning = link.source_warning?.trim();

  const copy = (
    <View style={styles.accountCopy}>
      <Text style={[styles.accountName, { color: theme.textPrimary }]}>{title}</Text>
      {detail ? (
        <Text style={[styles.accountDetail, { color: theme.textMuted }]}>{detail}</Text>
      ) : null}
    </View>
  );

  return (
    <View>
      {checked === null ? (
        <View style={styles.plainRow}>{copy}</View>
      ) : (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked, disabled }}
          accessibilityLabel={title}
          disabled={disabled}
          onPress={onToggle}
          style={[styles.selectRow, disabled ? styles.locked : null]}
        >
          <View
            style={[
              styles.checkbox,
              {
                borderColor: checked ? theme.positiveStrong : theme.borderStrong,
                backgroundColor: checked ? theme.positiveStrong : "transparent",
              },
            ]}
          >
            <Text style={[styles.checkmark, { color: theme.onAccent }]}>{checked ? "✓" : ""}</Text>
          </View>
          {copy}
        </Pressable>
      )}
      {/* Ausserhalb des Tippziels: dessen Vorlesetext ist nur der Kontoname,
          der Hinweis der Quelle soll aber eigens vorgelesen werden. */}
      {warning ? (
        <Text
          style={[
            styles.accountDetail,
            checked === null ? null : styles.warningIndented,
            { color: theme.warning },
          ]}
        >
          {warning}
        </Text>
      ) : null}
    </View>
  );
}

// Haken wie in den Ruecklagen-Sheets (ReserveBulkDepositSheet).
const CHECKBOX_SIZE = 24;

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
  accounts: {
    gap: space.xs,
  },
  accountsHeading: {
    fontSize: typeScale.caption,
    fontWeight: "600",
  },
  plainRow: {
    flexDirection: "row",
    paddingVertical: space.xs,
  },
  selectRow: {
    minHeight: MIN_TOUCH,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
  },
  locked: {
    opacity: 0.5,
  },
  checkbox: {
    width: CHECKBOX_SIZE,
    height: CHECKBOX_SIZE,
    borderWidth: 1,
    borderRadius: radii.xs,
    alignItems: "center",
    justifyContent: "center",
  },
  checkmark: {
    fontWeight: "700",
  },
  accountCopy: {
    flex: 1,
    gap: space.hair,
  },
  accountName: {
    fontSize: typeScale.base,
    fontWeight: "700",
  },
  accountDetail: {
    fontSize: typeScale.caption,
    lineHeight: leading(typeScale.caption),
  },
  warningIndented: {
    paddingLeft: CHECKBOX_SIZE + space.md,
  },
  hint: {
    fontSize: typeScale.caption,
    lineHeight: leading(typeScale.caption),
  },
});
