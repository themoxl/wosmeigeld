import { Ionicons } from "@expo/vector-icons";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { OpenPayment, OpenPaymentMatch } from "../../api/types";
import { leading, MIN_TOUCH, space, typeScale, useTheme } from "../../theme";
import { formatNumericDate } from "../../utils/dates";
import {
  KIND_LABELS,
  KIND_TONES,
  doneText,
  dueText,
  paymentName,
  warningView,
} from "../../utils/openPaymentText";
import { Badge, Money } from "../ui";
import { MatchSuggestion } from "./MatchSuggestion";

type Props = {
  payment: OpenPayment;
  canEdit: boolean;
  /** Eine Aktion zu genau dieser Zahlung laeuft gerade. */
  busy: boolean;
  divider: boolean;
  onOpen: () => void;
  onToggleReview: () => void;
  onConfirmMatch: (match: OpenPaymentMatch) => void;
  onRejectMatch: (match: OpenPaymentMatch) => void;
};

/**
 * Eine Zeile der Pruefliste: Haken "geprueft", Empfaenger, Betrag, Frist,
 * Merkmale - und darunter ein Buchungsvorschlag mit "Bestaetigen" / "Nicht
 * diese". Ein Tipp auf die Zeile oeffnet die Zahlung.
 *
 * Haken und Vorschlag stehen NEBEN bzw. UNTER der antippbaren Flaeche, nicht
 * in ihr: ein Pressable fasst seine Kinder fuer die Vorlesehilfe zu einem
 * Element zusammen, verschachtelte Knoepfe waeren dort unerreichbar.
 */
export function OpenPaymentRow({
  payment,
  canEdit,
  busy,
  divider,
  onOpen,
  onToggleReview,
  onConfirmMatch,
  onRejectMatch,
}: Props) {
  const theme = useTheme();
  const name = paymentName(payment);
  const reviewed = Boolean(payment.reviewed_at);
  const open = payment.status === "open";
  const due = dueText(payment);
  const overdue = payment.due_state === "overdue";
  const warnings = payment.warnings.map(warningView);
  const suggested = open && payment.match?.status === "suggested";

  const dueLine = open
    ? [payment.due_date ? formatNumericDate(payment.due_date) : null, due]
        .filter(Boolean)
        .join(" · ")
    : [doneText(payment), payment.dismissed_reason].filter(Boolean).join(" · ");

  return (
    <View
      style={[
        styles.row,
        divider
          ? { borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth }
          : null,
      ]}
    >
      <View style={styles.main}>
        <Pressable
          accessibilityRole="checkbox"
          accessibilityLabel={`${name} geprüft`}
          accessibilityState={{ checked: reviewed, disabled: !canEdit || busy }}
          disabled={!canEdit || busy}
          hitSlop={4}
          onPress={onToggleReview}
          style={({ pressed }) => [styles.check, { opacity: pressed ? 0.6 : 1 }]}
        >
          <Ionicons
            name={reviewed ? "checkmark-circle" : "ellipse-outline"}
            size={24}
            color={reviewed ? theme.positive : canEdit ? theme.textSecondary : theme.textMuted}
          />
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${name} öffnen`}
          onPress={onOpen}
          style={({ pressed }) => [
            styles.body,
            pressed ? { backgroundColor: theme.surfaceHover } : null,
          ]}
        >
          <View style={styles.topLine}>
            <Text style={[styles.name, { color: theme.textPrimary }]} numberOfLines={2}>
              {name}
            </Text>
            {payment.amount_minor === null ? (
              <Text style={[styles.unknown, { color: theme.textMuted }]}>Betrag offen</Text>
            ) : (
              <Money
                minorUnits={payment.amount_minor}
                currency={payment.currency}
                tone={open ? "plain" : "muted"}
              />
            )}
          </View>

          {payment.creditor_name && payment.title !== payment.creditor_name ? (
            <Text style={[styles.secondary, { color: theme.textSecondary }]} numberOfLines={1}>
              {payment.title}
            </Text>
          ) : null}

          {dueLine ? (
            <Text
              style={[
                styles.due,
                { color: overdue ? theme.warning : theme.textSecondary },
                overdue ? styles.dueStrong : null,
              ]}
              numberOfLines={2}
            >
              {dueLine}
            </Text>
          ) : null}

          <View style={styles.badges}>
            <Badge label={KIND_LABELS[payment.kind]} tone={KIND_TONES[payment.kind]} size="small" />
            {payment.is_reminder ? <Badge label="Mahnung" tone="warning" size="small" /> : null}
            {warnings.map((warning) => (
              <Badge
                key={warning.code}
                label={warning.text}
                tone={warning.tone === "warning" ? "highlight" : "neutral"}
                size="small"
              />
            ))}
          </View>

          {payment.review_note ? (
            <Text style={[styles.note, { color: theme.textSecondary }]} numberOfLines={2}>
              „{payment.review_note}“
            </Text>
          ) : null}
        </Pressable>
      </View>

      {suggested ? (
        <View style={styles.match}>
          <MatchSuggestion
            payment={payment}
            canEdit={canEdit}
            busy={busy}
            onConfirm={onConfirmMatch}
            onReject={onRejectMatch}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    paddingVertical: space.sm,
    gap: space.xs,
  },
  main: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  check: {
    width: MIN_TOUCH,
    minHeight: MIN_TOUCH,
    alignItems: "center",
    justifyContent: "center",
  },
  body: {
    flex: 1,
    gap: space.hair,
    paddingVertical: space.xs,
    paddingRight: space.xs,
  },
  topLine: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: space.md,
  },
  name: {
    flex: 1,
    fontSize: typeScale.base,
    fontWeight: "700",
  },
  unknown: {
    fontSize: typeScale.body,
    fontStyle: "italic",
  },
  secondary: {
    fontSize: typeScale.caption,
  },
  due: {
    fontSize: typeScale.caption,
  },
  dueStrong: {
    fontWeight: "700",
  },
  badges: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
    paddingTop: space.hair,
  },
  note: {
    fontSize: typeScale.caption,
    fontStyle: "italic",
    lineHeight: leading(typeScale.caption),
  },
  match: {
    // Buendig mit dem Text, nicht mit dem Haken.
    paddingLeft: MIN_TOUCH,
  },
});
