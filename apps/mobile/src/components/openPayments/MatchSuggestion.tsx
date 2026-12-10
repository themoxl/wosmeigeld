import { StyleSheet, Text, View } from "react-native";
import type { OpenPayment, OpenPaymentMatch } from "../../api/types";
import { leading, radii, space, typeScale, useTheme } from "../../theme";
import { formatNumericDate } from "../../utils/dates";
import { bookingText } from "../../utils/openPaymentText";
import { PrimaryButton } from "../PrimaryButton";

type Props = {
  payment: OpenPayment;
  canEdit: boolean;
  busy: boolean;
  /** Auch die bestaetigte Buchung zeigen ("Bezahlt am ... mit Buchung ...") - im Detail ja, in der Liste nein. */
  showConfirmed?: boolean;
  onConfirm: (match: OpenPaymentMatch) => void;
  onReject: (match: OpenPaymentMatch) => void;
};

/**
 * Die Buchung zu einer Zahlung: ein Vorschlag des Abgleichs, der EINZELN
 * bestaetigt oder verworfen wird - oder die bestaetigte Buchung. Einen Knopf
 * "alle bestaetigen" gibt es bewusst nirgends: jede Zuordnung wird angesehen.
 */
export function MatchSuggestion({
  payment,
  canEdit,
  busy,
  showConfirmed = false,
  onConfirm,
  onReject,
}: Props) {
  const theme = useTheme();
  const match = payment.match;
  if (!match) return null;

  if (match.status === "confirmed") {
    if (!showConfirmed) return null;
    return (
      <Text style={[styles.text, { color: theme.textSecondary }]}>
        Bezahlt{payment.paid_on ? ` am ${formatNumericDate(payment.paid_on)}` : ""} mit Buchung{" "}
        {bookingText(match)}
      </Text>
    );
  }
  if (payment.status !== "open") return null;

  return (
    <View
      style={[styles.box, { backgroundColor: theme.positiveMuted, borderColor: theme.positive }]}
    >
      <Text style={[styles.text, { color: theme.textPrimary }]}>
        <Text style={styles.strong}>Zahlung gefunden: </Text>
        {bookingText(match)}
        {match.evidence ? ` (${match.evidence})` : ""}
      </Text>
      {canEdit ? (
        <View style={styles.actions}>
          <View style={styles.action}>
            <PrimaryButton
              label="Bestätigen"
              size="compact"
              disabled={busy}
              onPress={() => onConfirm(match)}
            />
          </View>
          <View style={styles.action}>
            <PrimaryButton
              label="Nicht diese"
              size="compact"
              variant="secondary"
              disabled={busy}
              onPress={() => onReject(match)}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderWidth: 1,
    borderRadius: radii.sm,
    padding: space.md,
    gap: space.sm,
  },
  text: {
    fontSize: typeScale.body,
    lineHeight: leading(typeScale.body),
  },
  strong: {
    fontWeight: "700",
  },
  actions: {
    flexDirection: "row",
    gap: space.sm,
  },
  action: {
    flex: 1,
  },
});
