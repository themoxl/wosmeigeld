import { Ionicons } from "@expo/vector-icons";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { OpenPayment, OpenPaymentMatch } from "../../src/api/types";
import { InlineQueryState } from "../../src/components/InlineQueryState";
import { MarkPaidSheet } from "../../src/components/openPayments/MarkPaidSheet";
import { MatchSuggestion } from "../../src/components/openPayments/MatchSuggestion";
import { PrimaryButton } from "../../src/components/PrimaryButton";
import { ScreenContainer } from "../../src/components/ScreenContainer";
import { TextField } from "../../src/components/TextField";
import { Badge, Card, CardLabel, Money, monoTextStyle } from "../../src/components/ui";
import {
  useConfirmOpenPaymentMatch,
  useDismissOpenPayment,
  useOpenPayment,
  useRejectOpenPaymentMatch,
  useReopenOpenPayment,
  useReviewOpenPayment,
} from "../../src/hooks/useOpenPayments";
import { leading, MIN_TOUCH, radii, space, typeScale, useTheme } from "../../src/theme";
import { copyToClipboard } from "../../src/utils/clipboard";
import { formatNumericDate } from "../../src/utils/dates";
import { formatMinorUnits, formatMinorUnitsForInput } from "../../src/utils/money";
import {
  EVIDENCE_LABELS,
  KIND_LABELS,
  KIND_TONES,
  errorText,
  groupIban,
  paymentName,
  statusLine,
  warningView,
} from "../../src/utils/openPaymentText";

type Notice = { text: string; ok: boolean };

// ---------------------------------------------------------------------------
// Zum Ueberweisen: Werte mit Kopierknopf
// ---------------------------------------------------------------------------

function CopyButton({ value, label }: { value: string; label: string }) {
  const theme = useTheme();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label} kopieren`}
      hitSlop={4}
      onPress={() => setState(copyToClipboard(value) ? "copied" : "failed")}
      style={({ pressed }) => [
        styles.copyButton,
        { borderColor: theme.borderStrong, opacity: pressed ? 0.6 : 1 },
      ]}
    >
      <Ionicons
        name={state === "copied" ? "checkmark" : "copy-outline"}
        size={16}
        color={state === "copied" ? theme.positive : theme.textSecondary}
      />
      <Text
        style={[
          styles.copyLabel,
          { color: state === "copied" ? theme.positive : theme.textSecondary },
        ]}
      >
        {state === "copied" ? "Kopiert" : state === "failed" ? "Nicht kopiert" : "Kopieren"}
      </Text>
    </Pressable>
  );
}

type Fact = {
  label: string;
  /** Angezeigter Wert - Text bleibt markierbar (langes Tippen als Rueckweg). */
  shown: ReactNode;
  /** Was in die Zwischenablage kommt (IBAN ohne Leerzeichen, Betrag als "123,45"). */
  copy?: string;
  /** Schluessel im `evidence`-Objekt: das woertliche Zitat aus dem Dokument. */
  evidenceKey?: string;
  mono?: boolean;
};

function FactRow({ fact, quote }: { fact: Fact; quote: string | undefined }) {
  const theme = useTheme();
  return (
    <View style={styles.fact}>
      <View style={styles.factText}>
        <Text style={[styles.factLabel, { color: theme.textSecondary }]}>{fact.label}</Text>
        {typeof fact.shown === "string" ? (
          <Text
            selectable
            style={[
              styles.factValue,
              fact.mono ? monoTextStyle : null,
              { color: theme.textPrimary },
            ]}
          >
            {fact.shown}
          </Text>
        ) : (
          fact.shown
        )}
        {quote ? (
          <Text style={[styles.quote, { color: theme.textMuted }]}>Laut Dokument: „{quote}“</Text>
        ) : null}
      </View>
      {fact.copy ? <CopyButton value={fact.copy} label={fact.label} /> : null}
    </View>
  );
}

function transferFacts(payment: OpenPayment): Fact[] {
  const facts: Fact[] = [];
  if (payment.creditor_name) {
    facts.push({
      label: "Empfänger",
      shown: payment.creditor_name,
      copy: payment.creditor_name,
      evidenceKey: "creditor_name",
    });
  }
  if (payment.creditor_iban) {
    facts.push({
      label: "IBAN",
      shown: groupIban(payment.creditor_iban),
      copy: payment.creditor_iban,
      evidenceKey: "creditor_iban",
      mono: true,
    });
  }
  if (payment.creditor_bic) {
    facts.push({
      label: "BIC",
      shown: payment.creditor_bic,
      copy: payment.creditor_bic,
      evidenceKey: "creditor_bic",
      mono: true,
    });
  }
  if (payment.amount_minor !== null) {
    facts.push({
      label: "Betrag",
      shown: (
        <Money
          minorUnits={payment.amount_minor}
          currency={payment.currency}
          size="medium"
          tone="plain"
        />
      ),
      copy: formatMinorUnitsForInput(payment.amount_minor),
      evidenceKey: "amount_minor",
    });
  }
  if (payment.fee_minor) {
    facts.push({
      label: "Davon Gebühr",
      shown: formatMinorUnits(payment.fee_minor, payment.currency),
      evidenceKey: "fee_minor",
    });
  }
  if (payment.due_date) {
    facts.push({
      label: "Fällig am",
      shown: formatNumericDate(payment.due_date),
      evidenceKey: "due_date",
    });
  }
  if (payment.payment_reference) {
    facts.push({
      label: "Verwendungszweck",
      shown: payment.payment_reference,
      copy: payment.payment_reference,
      evidenceKey: "payment_reference",
    });
  }
  if (payment.invoice_number) {
    facts.push({
      label: "Rechnungsnummer",
      shown: payment.invoice_number,
      copy: payment.invoice_number,
      evidenceKey: "invoice_number",
    });
  }
  if (payment.invoice_date) {
    facts.push({
      label: "Rechnungsdatum",
      shown: formatNumericDate(payment.invoice_date),
      evidenceKey: "invoice_date",
    });
  }
  return facts;
}

// ---------------------------------------------------------------------------
// Pruefung: Haken und Vermerk
// ---------------------------------------------------------------------------

function ReviewCard({
  payment,
  canEdit,
  busy,
  onSave,
}: {
  payment: OpenPayment;
  canEdit: boolean;
  busy: boolean;
  onSave: (reviewed: boolean, note: string | null) => void;
}) {
  const theme = useTheme();
  const [note, setNote] = useState(payment.review_note ?? "");
  const reviewed = Boolean(payment.reviewed_at);
  const trimmed = note.trim() || null;
  const changed = trimmed !== (payment.review_note ?? null);

  return (
    <Card>
      <CardLabel>Prüfung</CardLabel>
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel="Geprüft"
        accessibilityState={{ checked: reviewed, disabled: !canEdit || busy }}
        disabled={!canEdit || busy}
        onPress={() => onSave(!reviewed, trimmed)}
        style={({ pressed }) => [styles.toggle, { opacity: pressed ? 0.6 : 1 }]}
      >
        <Ionicons
          name={reviewed ? "checkmark-circle" : "ellipse-outline"}
          size={26}
          color={reviewed ? theme.positive : theme.textSecondary}
        />
        <View style={styles.toggleText}>
          <Text style={[styles.toggleLabel, { color: theme.textPrimary }]}>
            {reviewed ? "Geprüft" : "Noch nicht geprüft"}
          </Text>
          {payment.reviewed_at ? (
            <Text style={[styles.factLabel, { color: theme.textSecondary }]}>
              am {formatNumericDate(payment.reviewed_at)}
            </Text>
          ) : canEdit ? (
            <Text style={[styles.factLabel, { color: theme.textSecondary }]}>
              Antippen, wenn Betrag, IBAN und Frist mit dem Dokument übereinstimmen.
            </Text>
          ) : null}
        </View>
      </Pressable>

      {canEdit ? (
        <>
          <TextField
            label="Vermerk"
            value={note}
            onChangeText={setNote}
            multiline
            maxLength={1000}
            placeholder="z. B. Betrag mit dem Original verglichen"
          />
          <View style={styles.inlineAction}>
            <PrimaryButton
              label="Vermerk speichern"
              variant="secondary"
              size="compact"
              disabled={!changed || busy}
              onPress={() => onSave(reviewed, trimmed)}
            />
          </View>
        </>
      ) : payment.review_note ? (
        <Text style={[styles.body, { color: theme.textSecondary }]}>„{payment.review_note}“</Text>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Bildschirm
// ---------------------------------------------------------------------------

/**
 * Eine offene Zahlung: Angaben zum Ueberweisen mit Kopierknoepfen, die
 * woertlichen Zitate aus dem Dokument, Pruefhaken mit Vermerk und die
 * Aktionen (bezahlt, erledigt, wieder oeffnen). Betrachter sehen alles und
 * koennen kopieren, aendern aber nichts.
 *
 * Einen Knopf "alles uebernehmen" gibt es bewusst nicht: jede Zahlung wird
 * fuer sich angesehen und abgehakt.
 */
export default function ZahlungDetailScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const paymentId = typeof id === "string" ? id : null;
  const { payment, payments, canEdit, isLoading, error, refetch } = useOpenPayment(paymentId);

  const review = useReviewOpenPayment();
  const confirm = useConfirmOpenPaymentMatch();
  const reject = useRejectOpenPaymentMatch();
  const dismiss = useDismissOpenPayment();
  const reopen = useReopenOpenPayment();
  const busy =
    review.isPending ||
    confirm.isPending ||
    reject.isPending ||
    dismiss.isPending ||
    reopen.isPending;

  const [paying, setPaying] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);

  if (!payment) {
    return (
      <>
        <Stack.Screen options={{ headerShown: true, title: "Zahlung" }} />
        <ScreenContainer>
          {isLoading || !error ? (
            <InlineQueryState status="loading" skeletonRows={6} skeletonRowHeight={20} />
          ) : (
            <InlineQueryState
              status="error"
              title="Zahlung nicht geladen"
              message={errorText(error, "Die Zahlung konnte nicht geladen werden.")}
              onRetry={refetch}
            />
          )}
        </ScreenContainer>
      </>
    );
  }

  const current = payment;
  const name = paymentName(current);
  const open = current.status === "open";
  const warnings = current.warnings.map(warningView);
  const facts = transferFacts(current);
  const shownEvidence = new Set(facts.map((fact) => fact.evidenceKey).filter(Boolean));
  const otherEvidence = Object.entries(current.evidence).filter(
    ([key, quote]) => quote && !shownEvidence.has(key),
  );

  const run = (
    action: (callbacks: { onSuccess: () => void; onError: (failure: unknown) => void }) => void,
    success?: string,
    then?: () => void,
  ) => {
    setNotice(null);
    action({
      onSuccess: () => {
        if (success) setNotice({ text: success, ok: true });
        then?.();
      },
      onError: (failure) =>
        setNotice({ text: errorText(failure, "Das hat nicht geklappt."), ok: false }),
    });
  };

  const confirmMatch = (match: OpenPaymentMatch) =>
    run(
      (callbacks) => confirm.mutate({ matchId: match.id, paymentId: current.id }, callbacks),
      "Bestätigt – die Zahlung ist bezahlt.",
    );
  const rejectMatch = (match: OpenPaymentMatch) =>
    run(
      (callbacks) => reject.mutate({ matchId: match.id, paymentId: current.id }, callbacks),
      "Vorschlag verworfen – er kommt für diese Zahlung nicht wieder.",
    );
  const saveReview = (reviewed: boolean, note: string | null) =>
    run((callbacks) => review.mutate({ paymentId: current.id, reviewed, note }, callbacks));

  return (
    <>
      <Stack.Screen options={{ headerShown: true, title: name }} />
      <ScreenContainer>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          {/* (1) Worum es geht: Betrag, Frist, Art. */}
          <Card accentEdge={current.due_state === "overdue" ? "warning" : undefined}>
            <Text selectable style={[styles.title, { color: theme.textPrimary }]}>
              {name}
            </Text>
            {current.creditor_name && current.title !== current.creditor_name ? (
              <Text style={[styles.body, { color: theme.textSecondary }]}>{current.title}</Text>
            ) : null}
            {current.amount_minor === null ? (
              <Text style={[styles.unknown, { color: theme.textMuted }]}>Betrag offen</Text>
            ) : (
              <Money
                minorUnits={current.amount_minor}
                currency={current.currency}
                size="display"
                tone="plain"
              />
            )}
            <Text
              style={[
                styles.status,
                {
                  color: current.due_state === "overdue" ? theme.warning : theme.textSecondary,
                },
              ]}
            >
              {statusLine(current)}
            </Text>
            <View style={styles.badges}>
              <Badge label={KIND_LABELS[current.kind]} tone={KIND_TONES[current.kind]} />
              {current.is_reminder ? <Badge label="Mahnung" tone="warning" /> : null}
              <Badge label={current.source === "paperless" ? "Paperless" : "von Hand"} />
            </View>
            {current.status === "dismissed" ? (
              <Text style={[styles.body, { color: theme.textSecondary }]}>
                Erledigt, muss nicht bezahlt werden
                {current.dismissed_reason ? `: ${current.dismissed_reason}` : "."}
              </Text>
            ) : null}
          </Card>

          <MatchSuggestion
            payment={current}
            canEdit={canEdit}
            busy={busy}
            showConfirmed
            onConfirm={confirmMatch}
            onReject={rejectMatch}
          />

          {notice ? (
            <Text
              accessibilityRole={notice.ok ? undefined : "alert"}
              accessibilityLiveRegion="polite"
              style={[styles.notice, { color: notice.ok ? theme.positive : theme.warning }]}
            >
              {notice.text}
            </Text>
          ) : null}

          {warnings.length > 0 ? (
            <Card tone="highlight" density="compact">
              <CardLabel>Hinweise</CardLabel>
              {warnings.map((warning) => {
                const other = warning.duplicateOf
                  ? payments.find((item) => item.id === warning.duplicateOf)
                  : undefined;
                return (
                  <View key={warning.code} style={styles.warning}>
                    <Text style={[styles.body, { color: theme.textPrimary }]}>{warning.text}</Text>
                    {other ? (
                      <Pressable
                        accessibilityRole="link"
                        hitSlop={8}
                        onPress={() => router.push(`/zahlung/${encodeURIComponent(other.id)}`)}
                      >
                        <Text style={[styles.link, { color: theme.positive }]}>
                          „{paymentName(other)}“ öffnen
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </Card>
          ) : null}

          {/* (2) Die Angaben zum Ueberweisen - mit Kopierknopf und Zitat. */}
          {facts.length > 0 ? (
            <Card>
              <CardLabel>
                {current.kind === "transfer" ? "Zum Überweisen" : KIND_LABELS[current.kind]}
              </CardLabel>
              {current.kind === "direct_debit" ? (
                <Text style={[styles.body, { color: theme.textSecondary }]}>
                  Wird per Lastschrift abgebucht – nichts zu überweisen.
                </Text>
              ) : null}
              {facts.map((fact) => (
                <FactRow
                  key={fact.label}
                  fact={fact}
                  quote={fact.evidenceKey ? current.evidence[fact.evidenceKey] : undefined}
                />
              ))}
              {otherEvidence.length > 0 ? (
                <View style={styles.otherEvidence}>
                  {otherEvidence.map(([key, quote]) => (
                    <Text key={key} style={[styles.quote, { color: theme.textMuted }]}>
                      {EVIDENCE_LABELS[key] ?? key} laut Dokument: „{quote}“
                    </Text>
                  ))}
                </View>
              ) : null}
            </Card>
          ) : null}

          {/* (3) Das Dokument dahinter. */}
          {current.paperless ? (
            <Card>
              <CardLabel>Dokument</CardLabel>
              <Text style={[styles.body, { color: theme.textPrimary }]}>
                {[
                  current.paperless.title,
                  current.paperless.correspondent,
                  current.paperless.document_type,
                  current.paperless.created_date
                    ? formatNumericDate(current.paperless.created_date)
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              {current.paperless.url ? (
                <View style={styles.inlineAction}>
                  <PrimaryButton
                    label="In Paperless öffnen"
                    variant="secondary"
                    size="compact"
                    onPress={() => {
                      const url = current.paperless?.url;
                      if (url) void Linking.openURL(url);
                    }}
                  />
                </View>
              ) : null}
            </Card>
          ) : null}

          {/* (4) Pruefung. Der key setzt den Vermerk zurueck, wenn der Server einen anderen liefert. */}
          <ReviewCard
            key={`${current.id}:${current.review_note ?? ""}`}
            payment={current}
            canEdit={canEdit}
            busy={busy}
            onSave={saveReview}
          />

          {/* (5) Erledigen - nur mit Schreibrecht. */}
          {canEdit ? (
            <Card>
              <CardLabel>Erledigen</CardLabel>
              {open ? (
                <>
                  <PrimaryButton
                    label="Als bezahlt markieren"
                    disabled={busy}
                    onPress={() => setPaying(true)}
                  />
                  {dismissing ? (
                    <View style={styles.confirmBox}>
                      <TextField
                        label="Grund (optional)"
                        value={reason}
                        onChangeText={setReason}
                        maxLength={500}
                        placeholder="z. B. storniert, Gutschrift, doppelt"
                      />
                      <PrimaryButton
                        label="Als erledigt markieren"
                        loading={dismiss.isPending}
                        disabled={busy}
                        onPress={() =>
                          run(
                            (callbacks) =>
                              dismiss.mutate(
                                { paymentId: current.id, reason: reason.trim() || null },
                                callbacks,
                              ),
                            "Als erledigt markiert.",
                            () => setDismissing(false),
                          )
                        }
                      />
                      <PrimaryButton
                        label="Abbrechen"
                        variant="secondary"
                        onPress={() => setDismissing(false)}
                      />
                    </View>
                  ) : (
                    <PrimaryButton
                      label="Erledigt – muss nicht bezahlt werden"
                      variant="secondary"
                      disabled={busy}
                      onPress={() => setDismissing(true)}
                    />
                  )}
                </>
              ) : (
                <PrimaryButton
                  label="Wieder öffnen"
                  variant="secondary"
                  loading={reopen.isPending}
                  disabled={busy}
                  onPress={() =>
                    run(
                      (callbacks) => reopen.mutate({ paymentId: current.id }, callbacks),
                      "Wieder offen.",
                    )
                  }
                />
              )}
            </Card>
          ) : (
            <Text style={[styles.footer, { color: theme.textSecondary }]}>
              Du kannst diese Zahlung lesen. Abhaken und erledigen können Editoren und Besitzer.
            </Text>
          )}

          <Text style={[styles.footer, { color: theme.textSecondary }]}>
            Angaben korrigieren: in der Webansicht unter „Offene Zahlungen“.
          </Text>
        </ScrollView>
      </ScreenContainer>

      {canEdit && open ? (
        <MarkPaidSheet
          visible={paying}
          payment={current}
          onClose={() => setPaying(false)}
          onDone={() => {
            setPaying(false);
            setNotice({ text: "Als bezahlt markiert.", ok: true });
          }}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  content: {
    padding: space.lg,
    paddingBottom: space.xxxl,
    gap: space.lg,
  },
  title: {
    fontSize: typeScale.large,
    fontWeight: "700",
  },
  body: {
    fontSize: typeScale.body,
    lineHeight: leading(typeScale.body),
  },
  unknown: {
    fontSize: typeScale.large,
    fontStyle: "italic",
  },
  status: {
    fontSize: typeScale.body,
    fontWeight: "600",
  },
  badges: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  notice: {
    fontSize: typeScale.body,
    fontWeight: "600",
  },
  warning: {
    gap: space.hair,
  },
  link: {
    fontSize: typeScale.body,
    fontWeight: "700",
  },
  fact: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
  },
  factText: {
    flex: 1,
    gap: space.hair,
  },
  factLabel: {
    fontSize: typeScale.caption,
  },
  factValue: {
    fontSize: typeScale.base,
    fontWeight: "600",
  },
  quote: {
    fontSize: typeScale.micro,
    fontStyle: "italic",
    lineHeight: leading(typeScale.micro),
  },
  otherEvidence: {
    gap: space.hair,
  },
  copyButton: {
    minHeight: MIN_TOUCH,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingHorizontal: space.sm,
  },
  copyLabel: {
    fontSize: typeScale.caption,
    fontWeight: "700",
  },
  toggle: {
    minHeight: MIN_TOUCH,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
  },
  toggleText: {
    flex: 1,
    gap: space.hair,
  },
  toggleLabel: {
    fontSize: typeScale.base,
    fontWeight: "700",
  },
  inlineAction: {
    alignSelf: "flex-start",
  },
  confirmBox: {
    gap: space.sm,
  },
  footer: {
    fontSize: typeScale.caption,
    lineHeight: leading(typeScale.caption),
  },
});
