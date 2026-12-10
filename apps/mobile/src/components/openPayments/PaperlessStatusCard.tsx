import { StyleSheet, Text, View } from "react-native";
import type { PaperlessSyncState } from "../../api/types";
import { leading, space, typeScale, useTheme } from "../../theme";
import { PAPERLESS_STATUS_BADGE, countText, formatRelativeTime } from "../../utils/openPaymentText";
import { PrimaryButton } from "../PrimaryButton";
import { Badge, Card } from "../ui";

type Props = {
  state: PaperlessSyncState;
  canEdit: boolean;
  syncing: boolean;
  onSync: () => void;
};

/**
 * Stand der Paperless-Anbindung ueber der Liste - und "Jetzt abrufen" fuer
 * alle mit Schreibrecht. Eingerichtet wird die Verbindung im Web
 * (Einstellungen › Paperless); hier steht deshalb nur der Hinweis dorthin.
 */
export function PaperlessStatusCard({ state, canEdit, syncing, onSync }: Props) {
  const theme = useTheme();

  if (!state.connected) {
    return (
      <Card density="compact" style={styles.card}>
        <Text style={[styles.title, { color: theme.textPrimary }]}>
          Paperless ist nicht verbunden.
        </Text>
        <Text style={[styles.meta, { color: theme.textSecondary }]}>
          Rechnungen und Mahnungen aus Paperless landen hier automatisch, sobald die Verbindung in
          der Webansicht unter Einstellungen › Paperless eingerichtet ist.
        </Text>
      </Card>
    );
  }

  const badge = state.status ? PAPERLESS_STATUS_BADGE[state.status] : null;
  const meta = [
    state.last_success_at
      ? `Zuletzt abgerufen ${formatRelativeTime(state.last_success_at)}`
      : "Noch nicht abgerufen",
    state.pending_count > 0
      ? `${countText(state.pending_count, "Dokument wartet", "Dokumente warten")} auf Prüfung`
      : null,
    state.failed_count > 0
      ? `${countText(state.failed_count, "Prüfung", "Prüfungen")} fehlgeschlagen`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Card density="compact" style={styles.card}>
      <View style={styles.header}>
        <Text style={[styles.title, { color: theme.textPrimary }]}>Paperless</Text>
        {badge ? <Badge label={badge.label} tone={badge.tone} size="small" /> : null}
        {!state.sync_enabled ? (
          <Badge label="Abruf ausgeschaltet" tone="neutral" size="small" />
        ) : null}
      </View>
      <Text style={[styles.meta, { color: theme.textSecondary }]}>{meta}</Text>
      {state.status_message ? (
        <Text style={[styles.meta, { color: theme.warning }]}>{state.status_message}</Text>
      ) : null}
      {state.ai_note ? (
        <Text style={[styles.meta, { color: theme.textMuted }]}>{state.ai_note}</Text>
      ) : null}
      {canEdit ? (
        <View style={styles.action}>
          <PrimaryButton
            label="Jetzt abrufen"
            variant="secondary"
            size="compact"
            loading={syncing}
            onPress={onSync}
          />
        </View>
      ) : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  card: {
    gap: space.xs,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: space.sm,
  },
  title: {
    fontSize: typeScale.base,
    fontWeight: "700",
  },
  meta: {
    fontSize: typeScale.caption,
    lineHeight: leading(typeScale.caption),
  },
  action: {
    alignSelf: "flex-start",
    paddingTop: space.xs,
  },
});
