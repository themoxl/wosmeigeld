import { Ionicons } from "@expo/vector-icons";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import type { OpenPayment, OpenPaymentMatch, OpenPaymentSummary } from "../../src/api/types";
import { EmptyState } from "../../src/components/EmptyState";
import { InlineQueryState } from "../../src/components/InlineQueryState";
import { OpenPaymentRow } from "../../src/components/openPayments/OpenPaymentRow";
import { PaperlessStatusCard } from "../../src/components/openPayments/PaperlessStatusCard";
import { PrimaryButton } from "../../src/components/PrimaryButton";
import { ScreenContainer } from "../../src/components/ScreenContainer";
import { SectionHeader } from "../../src/components/SectionHeader";
import { Card, Money, StatTile } from "../../src/components/ui";
import {
  useConfirmOpenPaymentMatch,
  useOpenPayments,
  useReconcileOpenPayments,
  useRejectOpenPaymentMatch,
  useRequestPaperlessSync,
  useReviewOpenPayment,
} from "../../src/hooks/useOpenPayments";
import { leading, MIN_TOUCH, space, typeScale, useTheme } from "../../src/theme";
import {
  countText,
  errorText,
  groupOpenPayments,
  sumAmounts,
} from "../../src/utils/openPaymentText";

/** Nach "Jetzt abrufen" bzw. "Buchungen suchen" so lange öfter nachsehen. */
const FOLLOW_MS = 30_000;
const FOLLOW_INTERVAL_MS = 3_000;

type Notice = { text: string; ok: boolean };

function SummaryTiles({ summary }: { summary: OpenPaymentSummary }) {
  const openCaption = [
    countText(summary.open_count, "Zahlung", "Zahlungen"),
    summary.without_amount_count > 0
      ? `${summary.without_amount_count} ohne Betrag nicht mitgezählt`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View style={styles.tiles}>
      <View style={styles.tileRow}>
        <StatTile
          label="Offen"
          value={<Money minorUnits={summary.open_total_minor} tone="plain" />}
          caption={openCaption}
        />
        <StatTile
          label="Überfällig"
          tone={summary.overdue_count > 0 ? "warning" : undefined}
          value={
            <Money
              minorUnits={summary.overdue_total_minor}
              tone={summary.overdue_count > 0 ? "warning" : "plain"}
            />
          }
          caption={countText(summary.overdue_count, "Zahlung", "Zahlungen")}
        />
      </View>
      <View style={styles.tileRow}>
        <StatTile
          label="Diese Woche fällig"
          tone={summary.due_soon_count > 0 ? "highlight" : undefined}
          value={<Money minorUnits={summary.due_soon_total_minor} tone="plain" />}
          caption={countText(summary.due_soon_count, "Zahlung", "Zahlungen")}
        />
        <StatTile
          label="Wird abgebucht"
          tone="cyan"
          value={<Money minorUnits={summary.expected_total_minor} tone="plain" />}
          caption={countText(summary.expected_count, "Lastschrift", "Lastschriften")}
        />
      </View>
    </View>
  );
}

/**
 * Offene Zahlungen: was der Haushalt noch bezahlen muss oder was abgebucht
 * wird - aus Paperless gelesen oder im Web von Hand erfasst.
 *
 * Geprueft wird Zeile fuer Zeile (Haken "geprueft", Vermerk im Detail), und
 * jeder Buchungsvorschlag wird einzeln bestaetigt. Einen Knopf "alle
 * uebernehmen" gibt es bewusst nicht - weder hier noch im Detail.
 *
 * `payment_id` (aus einem Push oder einem Thea-Verweis) oeffnet die Zahlung
 * direkt; die Liste bleibt darunter, "Zurueck" fuehrt also hierher.
 */
export default function ZahlungenScreen() {
  const theme = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ payment_id?: string | string[] }>();
  const requestedId = typeof params.payment_id === "string" ? params.payment_id : null;

  // Abruf und Abgleich laufen im Hintergrund-Worker: danach eine Weile
  // regelmaessig nachsehen, statt auf ein Herunterziehen zu warten.
  const [followSince, setFollowSince] = useState<number | null>(null);
  useEffect(() => {
    if (followSince === null) return;
    const timer = setTimeout(() => setFollowSince(null), FOLLOW_MS);
    return () => clearTimeout(timer);
  }, [followSince]);

  const listQuery = useOpenPayments({
    refetchInterval: followSince !== null ? FOLLOW_INTERVAL_MS : false,
  });
  const data = listQuery.data;
  const canEdit = data?.can_edit ?? false;
  const { sections, done } = useMemo(() => groupOpenPayments(data?.items ?? []), [data]);
  const openPayments = useMemo(() => sections.flatMap((section) => section.payments), [sections]);
  const reviewedOpen = openPayments.filter((payment) => payment.reviewed_at).length;

  const [showDone, setShowDone] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const review = useReviewOpenPayment();
  const confirm = useConfirmOpenPaymentMatch();
  const reject = useRejectOpenPaymentMatch();
  const sync = useRequestPaperlessSync();
  const reconcile = useReconcileOpenPayments();

  // Genau einmal je angefragter Zahlung weiterleiten: ein erneutes Rendern
  // (Neuladen der Liste, Rueckkehr aus dem Detail) darf das Detail nicht
  // noch einmal oeffnen.
  const handledId = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedId || handledId.current === requestedId) return;
    handledId.current = requestedId;
    router.push(`/zahlung/${encodeURIComponent(requestedId)}`);
  }, [requestedId, router]);

  const busyIds = new Set<string>();
  if (review.isPending && review.variables) busyIds.add(review.variables.paymentId);
  if (confirm.isPending && confirm.variables) busyIds.add(confirm.variables.paymentId);
  if (reject.isPending && reject.variables) busyIds.add(reject.variables.paymentId);

  const fail = (failure: unknown) =>
    setNotice({ text: errorText(failure, "Das hat nicht geklappt."), ok: false });

  const toggleReview = (payment: OpenPayment) => {
    setNotice(null);
    review.mutate(
      { paymentId: payment.id, reviewed: !payment.reviewed_at, note: payment.review_note },
      { onError: fail },
    );
  };
  const confirmMatch = (payment: OpenPayment, match: OpenPaymentMatch) => {
    setNotice(null);
    confirm.mutate({ matchId: match.id, paymentId: payment.id }, { onError: fail });
  };
  const rejectMatch = (payment: OpenPayment, match: OpenPaymentMatch) => {
    setNotice(null);
    reject.mutate({ matchId: match.id, paymentId: payment.id }, { onError: fail });
  };

  const startSync = () => {
    setNotice(null);
    sync.mutate(undefined, {
      onSuccess: () => {
        setFollowSince(Date.now());
        setNotice({ text: "Abruf angestoßen – neue Dokumente erscheinen gleich.", ok: true });
      },
      onError: (failure) =>
        setNotice({ text: errorText(failure, "Der Abruf ließ sich nicht starten."), ok: false }),
    });
  };
  const startReconcile = () => {
    setNotice(null);
    reconcile.mutate(undefined, {
      onSuccess: () => {
        setFollowSince(Date.now());
        setNotice({ text: "Abgleich läuft – gefundene Zahlungen erscheinen gleich.", ok: true });
      },
      onError: (failure) =>
        setNotice({ text: errorText(failure, "Der Abgleich ließ sich nicht starten."), ok: false }),
    });
  };

  const openPayment = (payment: OpenPayment) =>
    router.push(`/zahlung/${encodeURIComponent(payment.id)}`);

  const renderRows = (payments: OpenPayment[]) =>
    payments.map((payment, index) => (
      <OpenPaymentRow
        key={payment.id}
        payment={payment}
        canEdit={canEdit}
        busy={busyIds.has(payment.id)}
        divider={index < payments.length - 1}
        onOpen={() => openPayment(payment)}
        onToggleReview={() => toggleReview(payment)}
        onConfirmMatch={(match) => confirmMatch(payment, match)}
        onRejectMatch={(match) => rejectMatch(payment, match)}
      />
    ));

  return (
    <>
      <Stack.Screen options={{ title: "Offene Zahlungen" }} />
      <ScreenContainer>
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={
            <RefreshControl
              refreshing={listQuery.isRefetching && followSince === null}
              onRefresh={() => void listQuery.refetch()}
            />
          }
        >
          {listQuery.isError ? (
            <InlineQueryState
              status="error"
              title="Offene Zahlungen nicht geladen"
              message={errorText(
                listQuery.error,
                "Die offenen Zahlungen konnten nicht geladen werden.",
              )}
              onRetry={() => void listQuery.refetch()}
            />
          ) : !data ? (
            <InlineQueryState status="loading" skeletonRows={5} skeletonRowHeight={56} />
          ) : (
            <>
              <SummaryTiles summary={data.summary} />

              <View style={styles.block}>
                <PaperlessStatusCard
                  state={data.paperless}
                  canEdit={canEdit}
                  syncing={sync.isPending}
                  onSync={startSync}
                />
              </View>

              {!canEdit ? (
                <Text style={[styles.hint, styles.block, { color: theme.textSecondary }]}>
                  Du kannst die offenen Zahlungen lesen. Abhaken und erledigen können Editoren und
                  Besitzer.
                </Text>
              ) : null}

              {notice ? (
                <Text
                  accessibilityRole={notice.ok ? undefined : "alert"}
                  accessibilityLiveRegion="polite"
                  style={[
                    styles.notice,
                    styles.block,
                    { color: notice.ok ? theme.positive : theme.warning },
                  ]}
                >
                  {notice.text}
                </Text>
              ) : null}

              {openPayments.length === 0 ? (
                <EmptyState
                  title="Nichts offen."
                  description={`Neue Rechnungen kommen aus Paperless${
                    data.paperless.connected ? "" : " (sobald verbunden)"
                  } oder werden in der Webansicht von Hand erfasst.`}
                />
              ) : (
                <>
                  <View style={[styles.progress, styles.block]}>
                    <Text style={[styles.progressText, { color: theme.textPrimary }]}>
                      {reviewedOpen} von {openPayments.length} geprüft
                    </Text>
                    {data.summary.suggested_count > 0 ? (
                      <Text style={[styles.hint, { color: theme.textSecondary }]}>
                        {countText(
                          data.summary.suggested_count,
                          "gefundene Zahlung wartet",
                          "gefundene Zahlungen warten",
                        )}{" "}
                        auf Bestätigung
                      </Text>
                    ) : null}
                    {canEdit ? (
                      <View style={styles.progressAction}>
                        <PrimaryButton
                          label="Buchungen suchen"
                          variant="secondary"
                          size="compact"
                          loading={reconcile.isPending}
                          onPress={startReconcile}
                        />
                      </View>
                    ) : null}
                  </View>

                  {sections.map((section) => (
                    <View key={section.state}>
                      <SectionHeader
                        title={section.label}
                        size="sm"
                        topSpacing="lg"
                        trailing={
                          <View style={styles.sectionTotals}>
                            <Text style={[styles.sectionCount, { color: theme.textSecondary }]}>
                              {section.payments.length} ·
                            </Text>
                            <Money
                              minorUnits={sumAmounts(section.payments)}
                              tone="muted"
                              style={styles.sectionSum}
                            />
                          </View>
                        }
                      />
                      {section.hint ? (
                        <Text style={[styles.hint, styles.sectionHint, { color: theme.textMuted }]}>
                          {section.hint}
                        </Text>
                      ) : null}
                      <Card padding={0} style={styles.group}>
                        {renderRows(section.payments)}
                      </Card>
                    </View>
                  ))}
                </>
              )}

              {done.length > 0 ? (
                <View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: showDone }}
                    accessibilityLabel={`Erledigt, ${countText(done.length, "Zahlung", "Zahlungen")}`}
                    onPress={() => setShowDone((current) => !current)}
                    style={({ pressed }) => [styles.doneToggle, { opacity: pressed ? 0.6 : 1 }]}
                  >
                    <Text style={[styles.doneLabel, { color: theme.textSecondary }]}>
                      Erledigt ({done.length})
                    </Text>
                    <Ionicons
                      name={showDone ? "chevron-up" : "chevron-down"}
                      size={18}
                      color={theme.textSecondary}
                    />
                  </Pressable>
                  {showDone ? (
                    <>
                      <Text style={[styles.hint, styles.sectionHint, { color: theme.textMuted }]}>
                        Bezahlte und erledigte Zahlungen der letzten 180 Tage, neueste zuerst.
                      </Text>
                      <Card padding={0} style={styles.group}>
                        {renderRows(done)}
                      </Card>
                    </>
                  ) : null}
                </View>
              ) : null}

              <Text style={[styles.footer, { color: theme.textSecondary }]}>
                Zahlungen von Hand erfassen und ausgelesene Angaben korrigieren: in der Webansicht
                unter „Offene Zahlungen“.
              </Text>
            </>
          )}
        </ScrollView>
      </ScreenContainer>
    </>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingTop: space.md,
    paddingBottom: space.xxxl,
  },
  tiles: {
    paddingHorizontal: space.lg,
    gap: space.sm,
  },
  tileRow: {
    flexDirection: "row",
    gap: space.sm,
  },
  block: {
    marginHorizontal: space.lg,
    marginTop: space.md,
  },
  hint: {
    fontSize: typeScale.caption,
    lineHeight: leading(typeScale.caption),
  },
  notice: {
    fontSize: typeScale.body,
    fontWeight: "600",
  },
  progress: {
    gap: space.xs,
  },
  progressText: {
    fontSize: typeScale.body,
    fontWeight: "700",
  },
  progressAction: {
    alignSelf: "flex-start",
  },
  sectionTotals: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  sectionCount: {
    fontSize: typeScale.caption,
    fontWeight: "700",
  },
  sectionSum: {
    fontSize: typeScale.caption,
  },
  sectionHint: {
    paddingHorizontal: space.lg,
    paddingBottom: space.sm,
  },
  group: {
    marginHorizontal: space.lg,
    paddingHorizontal: space.sm,
    gap: 0,
  },
  doneToggle: {
    minHeight: MIN_TOUCH,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.lg,
    marginTop: space.lg,
  },
  doneLabel: {
    fontSize: typeScale.caption,
    fontWeight: "700",
    textTransform: "uppercase",
  },
  footer: {
    fontSize: typeScale.caption,
    lineHeight: leading(typeScale.caption),
    paddingHorizontal: space.lg,
    paddingTop: space.xl,
  },
});
