import { Ionicons } from "@expo/vector-icons";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { OpenPayment } from "../../api/types";
import { useMarkOpenPaymentPaid, useOpenPaymentCandidates } from "../../hooks/useOpenPayments";
import { leading, MIN_TOUCH, radii, space, typeScale, useTheme } from "../../theme";
import { formatNumericDate, toIsoDate } from "../../utils/dates";
import { formatMinorUnits } from "../../utils/money";
import { errorText, paymentName } from "../../utils/openPaymentText";
import { InlineQueryState } from "../InlineQueryState";
import { IsoDatePickerField } from "../IsoDatePickerField";
import { PrimaryButton } from "../PrimaryButton";
import { SheetModal } from "../SheetModal";

const WITHOUT_BOOKING = "without-booking";

type Props = {
  visible: boolean;
  payment: OpenPayment;
  onClose: () => void;
  /** Nach dem Speichern - der Bildschirm zeigt dann eine Bestaetigung. */
  onDone: () => void;
};

function Choice({
  checked,
  label,
  onPress,
  children,
}: {
  checked: boolean;
  label: string;
  onPress: () => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.choice,
        {
          borderColor: checked ? theme.primary : theme.border,
          backgroundColor: checked ? theme.primaryMuted : theme.surface,
          opacity: pressed ? 0.75 : 1,
        },
      ]}
    >
      <Ionicons
        name={checked ? "radio-button-on" : "radio-button-off"}
        size={22}
        color={checked ? theme.primary : theme.textSecondary}
      />
      <View style={styles.choiceText}>{children}</View>
    </Pressable>
  );
}

/**
 * "Als bezahlt markieren": die Buchung waehlen, die es war (beste Treffer
 * zuerst), oder ohne Buchung mit Datum - etwa bar oder von einem Konto, das
 * die App nicht kennt. Vorgewaehlt ist nichts: entschieden wird bewusst
 * (gleiche Regel wie apps/web/src/components/openPayments/MarkPaidDialog.tsx).
 */
export function MarkPaidSheet({ visible, payment, onClose, onDone }: Props) {
  const theme = useTheme();
  const [choice, setChoice] = useState<string | null>(null);
  const [paidOn, setPaidOn] = useState(() => toIsoDate(new Date()));
  const [error, setError] = useState<string | null>(null);
  const candidatesQuery = useOpenPaymentCandidates(payment.id, visible);
  const markPaid = useMarkOpenPaymentPaid();
  const candidates = candidatesQuery.data ?? [];

  const close = () => {
    setChoice(null);
    setError(null);
    onClose();
  };

  const submit = () => {
    if (!choice || markPaid.isPending) return;
    setError(null);
    markPaid.mutate(
      {
        paymentId: payment.id,
        input: choice === WITHOUT_BOOKING ? { paid_on: paidOn } : { transaction_id: choice },
      },
      {
        onSuccess: () => {
          setChoice(null);
          onDone();
        },
        onError: (failure) =>
          setError(errorText(failure, "Die Zahlung konnte nicht als bezahlt markiert werden.")),
      },
    );
  };

  return (
    <SheetModal
      visible={visible}
      title="Als bezahlt markieren"
      onClose={close}
      footer={
        <>
          {error ? (
            <Text accessibilityRole="alert" style={[styles.error, { color: theme.warning }]}>
              {error}
            </Text>
          ) : null}
          <PrimaryButton
            label="Als bezahlt markieren"
            disabled={!choice}
            loading={markPaid.isPending}
            onPress={submit}
          />
          <PrimaryButton label="Abbrechen" variant="secondary" onPress={close} />
        </>
      }
    >
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={[styles.intro, { color: theme.textSecondary }]}>
          {paymentName(payment)}
          {payment.amount_minor !== null
            ? ` · ${formatMinorUnits(payment.amount_minor, payment.currency)}`
            : ""}
          . Welche Buchung war es?
        </Text>

        {candidatesQuery.isLoading ? (
          <InlineQueryState status="loading" skeletonRows={2} skeletonRowHeight={44} />
        ) : candidatesQuery.isError ? (
          <InlineQueryState
            status="error"
            title="Buchungen nicht geladen"
            message={errorText(
              candidatesQuery.error,
              "Die Buchungen konnten nicht geladen werden.",
            )}
            onRetry={() => void candidatesQuery.refetch()}
          />
        ) : candidates.length === 0 ? (
          <Text style={[styles.intro, { color: theme.textSecondary }]}>
            Keine passende Abbuchung gefunden.
          </Text>
        ) : (
          candidates.map((candidate) => {
            const amount = formatMinorUnits(candidate.amount_minor, candidate.currency);
            const who =
              [candidate.payee, candidate.account_name].filter(Boolean).join(" · ") ||
              "ohne Empfänger";
            return (
              <Choice
                key={candidate.transaction_id}
                checked={choice === candidate.transaction_id}
                label={`${formatNumericDate(candidate.booked_date)}, ${amount}, ${who}`}
                onPress={() => setChoice(candidate.transaction_id)}
              >
                <Text style={[styles.choiceTitle, { color: theme.textPrimary }]}>
                  {formatNumericDate(candidate.booked_date)} · {amount}
                </Text>
                <Text style={[styles.choiceMeta, { color: theme.textSecondary }]}>{who}</Text>
                {candidate.purpose ? (
                  <Text
                    style={[styles.choiceMeta, { color: theme.textSecondary }]}
                    numberOfLines={2}
                  >
                    {candidate.purpose}
                  </Text>
                ) : null}
                <Text style={[styles.choiceMeta, { color: theme.textMuted }]}>
                  {candidate.evidence} · Übereinstimmung {Math.round(candidate.score * 100)} %
                </Text>
              </Choice>
            );
          })
        )}

        <Choice
          checked={choice === WITHOUT_BOOKING}
          label="Ohne Buchung"
          onPress={() => setChoice(WITHOUT_BOOKING)}
        >
          <Text style={[styles.choiceTitle, { color: theme.textPrimary }]}>Ohne Buchung</Text>
          <Text style={[styles.choiceMeta, { color: theme.textSecondary }]}>
            Bar bezahlt oder von einem Konto, das die App nicht kennt.
          </Text>
        </Choice>

        {choice === WITHOUT_BOOKING ? (
          <IsoDatePickerField
            label="Bezahlt am"
            value={paidOn}
            onChange={setPaidOn}
            maximumDate={toIsoDate(new Date())}
          />
        ) : null}
      </ScrollView>
    </SheetModal>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: space.xl,
    paddingBottom: space.lg,
    gap: space.sm,
  },
  intro: {
    fontSize: typeScale.body,
    lineHeight: leading(typeScale.body),
  },
  choice: {
    minHeight: MIN_TOUCH,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.md,
    borderWidth: 1,
    borderRadius: radii.md,
    padding: space.md,
  },
  choiceText: {
    flex: 1,
    gap: space.hair,
  },
  choiceTitle: {
    fontSize: typeScale.base,
    fontWeight: "700",
  },
  choiceMeta: {
    fontSize: typeScale.caption,
    lineHeight: leading(typeScale.caption),
  },
  error: {
    fontSize: typeScale.body,
  },
});
