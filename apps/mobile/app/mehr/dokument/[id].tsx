import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useRef, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  DOCUMENT_STATUS_LABEL,
  DOCUMENT_TYPE_LABEL,
  reprocessDocument,
} from "../../../src/api/documents";
import { DetailTheaLink } from "../../../src/components/DetailTheaLink";
import { DocumentPagePreview } from "../../../src/components/DocumentPagePreview";
import { InlineQueryState } from "../../../src/components/InlineQueryState";
import { PrimaryButton } from "../../../src/components/PrimaryButton";
import { ScreenContainer } from "../../../src/components/ScreenContainer";
import { SegmentedControl } from "../../../src/components/SegmentedControl";
import {
  Avatar,
  Badge,
  Card,
  CardLabel,
  DataRow,
  IconButton,
  Money,
} from "../../../src/components/ui";
import { useConnectivity } from "../../../src/hooks/useConnectivity";
import {
  documentQueryPrefix,
  useCollectionsOfDocument,
  useDocumentDetail,
  useDocumentExtraction,
  useDocumentPageImage,
  useDocumentPageText,
  useHouseholdDocumentContext,
} from "../../../src/hooks/useHouseholdDocuments";
import { leading, space, typeScale, useTheme } from "../../../src/theme";
import { formatDueDate } from "../../../src/utils/dates";
import {
  documentExtractionFields,
  type ExtractionField,
} from "../../../src/utils/documentEvidence";
import {
  collectionPathLabel,
  collectionTraits,
  DOCUMENT_LINK_LABEL,
  DOCUMENT_STATUS_TONE,
  documentDuplicateNotice,
  documentEntityHref,
  documentHealthBadge,
  isHealthDocument,
  sortCollectionsByPath,
  titleSourceNote,
} from "../../../src/utils/documentPresentation";
import { formatFileSize } from "../../../src/utils/importHelpers";

const TYPE_SOURCE_LABEL = { user: "Manuell", rule: "Automatisch", model: "Von der KI erkannt" };

export default function DokumentDetailScreen() {
  const params = useLocalSearchParams<{ id?: string; page?: string }>();
  const context = useHouseholdDocumentContext();
  const id = typeof params.id === "string" ? params.id : "";
  const requestedPage = Number(params.page);
  const showInitialText = Number.isSafeInteger(requestedPage) && requestedPage > 0;
  const initialPage = showInitialText ? requestedPage : 1;
  return (
    <ScreenContainer edges={["left", "right", "bottom"]}>
      <Stack.Screen options={{ title: "Dokument" }} />
      <DocumentDetail
        key={`${context.userId}:${context.householdId}:${id}:${initialPage}:${showInitialText}`}
        id={id}
        context={context}
        initialPage={initialPage}
        showInitialText={showInitialText}
      />
    </ScreenContainer>
  );
}

function DocumentDetail({
  id,
  context,
  initialPage,
  showInitialText,
}: {
  id: string;
  context: ReturnType<typeof useHouseholdDocumentContext>;
  initialPage: number;
  showInitialText: boolean;
}) {
  const theme = useTheme();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useConnectivity();
  const detail = useDocumentDetail(context, id, online);
  const doc = detail.data;
  const scrollRef = useRef<ScrollView>(null);
  const viewerTop = useRef(0);
  const [requestedPage, setRequestedPage] = useState(initialPage);
  const [showText, setShowText] = useState(showInitialText);
  const [selectedField, setSelectedField] = useState<ExtractionField | null>(null);
  const pageCount = doc?.page_count ?? 1;
  const page = Math.max(1, Math.min(requestedPage, pageCount));
  const canPreview =
    context.enabled && online && (doc?.status === "ready" || doc?.status === "failed");
  const canReadText = canPreview && doc?.status === "ready" && !!doc.page_count;
  const showingText = canReadText && showText;
  const text = useDocumentPageText(context, id, page, showingText);
  const image = useDocumentPageImage(context, id, page, canPreview && !showingText);
  const extraction = useDocumentExtraction(context, id, canPreview);
  const collections = useCollectionsOfDocument(context, id, online && !!doc);
  const retryProcessing = useMutation({
    mutationFn: () => reprocessDocument(context, id),
    onSuccess: (updated) => {
      const prefix = documentQueryPrefix(context);
      queryClient.setQueryData([...prefix, "detail", id], updated);
      void queryClient.invalidateQueries({ queryKey: prefix });
    },
  });

  if (!online || !context.enabled || !id) {
    return (
      <View style={styles.content}>
        <InlineQueryState
          status="empty"
          title={!online ? "Offline" : "Dokument nicht verfügbar"}
          message="Dokumente sind nur mit Verbindung und Zugriff auf den Haushalt verfügbar."
        />
      </View>
    );
  }

  if (detail.isLoading)
    return (
      <View style={styles.content}>
        <InlineQueryState status="loading" />
      </View>
    );
  if (detail.isError || !doc) {
    return (
      <View style={styles.content}>
        <InlineQueryState
          status="error"
          title="Dokument konnte nicht geladen werden"
          onRetry={() => void detail.refetch()}
        />
      </View>
    );
  }

  const fields = extraction.data ? documentExtractionFields(extraction.data, pageCount) : [];
  const rotation = doc.pages?.find((item) => item.page_number === page)?.rotation ?? 0;
  const health = documentHealthBadge(doc);
  const duplicateNotice = documentDuplicateNotice(doc);
  const titleNote = titleSourceNote(doc);
  const akten = sortCollectionsByPath(collections.data ?? []);
  // Gesundheitsbeleg ohne Verwaltungsrecht: nur ansehen.
  const canEditDocument = context.canEdit && doc.can_edit !== false;

  const openDocument = (id: string) =>
    router.push({ pathname: "/mehr/dokument/[id]", params: { id } });

  const changePage = (page: number) => {
    setRequestedPage(page);
    setSelectedField(null);
  };

  function openField(field: ExtractionField) {
    if (!field.location) return;
    setRequestedPage(field.location.page);
    setSelectedField(field);
    setShowText(false);
    scrollRef.current?.scrollTo({ y: viewerTop.current, animated: true });
  }

  return (
    <ScrollView
      ref={scrollRef}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={detail.isRefetching}
          onRefresh={() => {
            void detail.refetch();
            void collections.refetch();
          }}
        />
      }
    >
      <Card style={styles.details}>
        <View style={styles.titleRow}>
          <Avatar label="Dokument" icon="document-text-outline" tone="info" size={48} />
          <View style={styles.flex}>
            <Text accessibilityRole="header" style={[styles.title, { color: theme.textPrimary }]}>
              {doc.title}
            </Text>
            <Text selectable style={[styles.body, { color: theme.textSecondary }]}>
              {doc.original_filename}
            </Text>
            {titleNote ? (
              <Text style={[styles.body, { color: theme.textSecondary }]}>{titleNote}</Text>
            ) : null}
          </View>
        </View>
        <View style={styles.badges}>
          <Badge
            label={DOCUMENT_STATUS_LABEL[doc.status]}
            tone={DOCUMENT_STATUS_TONE[doc.status]}
          />
          <Badge label={doc.doc_type ? DOCUMENT_TYPE_LABEL[doc.doc_type] : "Dokument"} />
          {doc.is_superseded ? <Badge label="Ältere Version" tone="highlight" /> : null}
          {health ? <Badge label={health.label} tone={health.tone} /> : null}
        </View>
        <Text style={[styles.body, { color: theme.textSecondary }]}>
          {doc.filed_at ? "Abgelegt" : "Eingang"}
          {doc.document_date ? ` · ${formatDueDate(doc.document_date)}` : ""}
          {doc.page_count
            ? ` · ${doc.page_count} ${doc.page_count === 1 ? "Seite" : "Seiten"}`
            : ""}
        </Text>
        {doc.reimbursement_document_id ? (
          <Text style={[styles.body, { color: theme.textSecondary }]}>Liegt in Erstattungen</Text>
        ) : null}
        {/* Thea sieht Gesundheitsbelege und Vorschläge nicht. */}
        {doc.status === "ready" && !isHealthDocument(doc) ? (
          <DetailTheaLink entityType="document" entityId={doc.id} />
        ) : null}
      </Card>

      {duplicateNotice ? (
        <Card tone="highlight" density="compact" style={styles.details}>
          <CardLabel>Duplikat</CardLabel>
          <Text style={[styles.body, { color: theme.textPrimary }]}>{duplicateNotice}</Text>
          {/* Ohne Titel ist das Original für dich nicht sichtbar: kein Link. */}
          {doc.duplicate_of_id && doc.duplicate_of_title ? (
            <PrimaryButton
              label="Original öffnen"
              variant="secondary"
              size="compact"
              onPress={() => doc.duplicate_of_id && openDocument(doc.duplicate_of_id)}
            />
          ) : null}
        </Card>
      ) : null}

      {doc.status === "failed" ? (
        <Card tone="warning" density="compact">
          <CardLabel>Verarbeitung fehlgeschlagen</CardLabel>
          {canEditDocument ? (
            <PrimaryButton
              label="Verarbeitung erneut starten"
              variant="secondary"
              loading={retryProcessing.isPending}
              onPress={() => retryProcessing.mutate()}
            />
          ) : null}
          {retryProcessing.error ? (
            <Text accessibilityRole="alert" style={[styles.body, { color: theme.warning }]}>
              {retryProcessing.error.message}
            </Text>
          ) : null}
        </Card>
      ) : null}

      {canPreview ? (
        <View
          onLayout={({ nativeEvent }) => {
            viewerTop.current = nativeEvent.layout.y;
          }}
        >
          <Card density="compact" style={styles.details}>
            <CardLabel>{showingText ? "Erkannter Text" : "Seitenvorschau"}</CardLabel>
            {pageCount > 1 ? (
              <View style={styles.toolbar}>
                <IconButton
                  icon="chevron-back"
                  accessibilityLabel="Vorherige Seite"
                  onPress={() => changePage(page - 1)}
                  disabled={page <= 1}
                  size={44}
                />
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.pageLabel, { color: theme.textPrimary }]}
                >
                  Seite {page} von {pageCount}
                </Text>
                <IconButton
                  icon="chevron-forward"
                  accessibilityLabel="Nächste Seite"
                  onPress={() => changePage(page + 1)}
                  disabled={page >= pageCount}
                  size={44}
                />
              </View>
            ) : null}
            {canReadText ? (
              <SegmentedControl
                accessibilityLabel="Darstellung der Seite"
                options={[
                  { value: "image", label: "Seitenbild" },
                  { value: "text", label: "Erkannter Text" },
                ]}
                value={showingText ? "text" : "image"}
                onChange={(next) => setShowText(next === "text")}
              />
            ) : null}
            {showingText ? (
              <>
                <Text style={[styles.body, { color: theme.textSecondary }]}>
                  Erkannter Text kann vom Original abweichen.
                </Text>
                {text.isLoading ? <InlineQueryState status="loading" /> : null}
                {text.isError ? (
                  <InlineQueryState
                    status="error"
                    title="Seitentext nicht verfügbar"
                    onRetry={() => void text.refetch()}
                  />
                ) : null}
                {!text.isError && text.data ? (
                  <Text selectable style={[styles.ocrText, { color: theme.textPrimary }]}>
                    {text.data.text.trim() || "Auf dieser Seite wurde kein Text erkannt."}
                  </Text>
                ) : null}
              </>
            ) : image.isError ? (
              <InlineQueryState
                status="error"
                title="Seitenbild nicht verfügbar"
                onRetry={() => void image.refetch()}
              />
            ) : image.data ? (
              <DocumentPagePreview
                key={page}
                uri={image.data}
                page={page}
                rotation={rotation}
                field={selectedField}
              />
            ) : (
              <InlineQueryState status="loading" skeletonRows={1} skeletonRowHeight={160} />
            )}
          </Card>
        </View>
      ) : null}

      {canPreview && (extraction.isError || fields.length > 0) ? (
        <Card density="compact" style={styles.details}>
          <CardLabel>Ausgelesene Vertragsdaten</CardLabel>
          {extraction.isError ? (
            <InlineQueryState
              status="error"
              title="Erkannte Felder nicht verfügbar"
              onRetry={() => void extraction.refetch()}
            />
          ) : (
            <>
              <Badge
                label={
                  extraction.data?.status === "confirmed" ? "Bestätigt" : "Bitte am Original prüfen"
                }
                tone={extraction.data?.status === "confirmed" ? "positive" : "highlight"}
              />
              {fields.map((field, index) => (
                <DataRow
                  key={field.key}
                  title={field.label}
                  subtitle={field.key !== "amount_minor" ? String(field.value) : undefined}
                  leading={<View />}
                  trailing={
                    field.key === "amount_minor" && typeof field.value === "number" ? (
                      <Money minorUnits={field.value} tone="plain" />
                    ) : undefined
                  }
                  trailingCaption={field.location ? `Seite ${field.location.page}` : undefined}
                  accessibilityLabel={
                    field.location
                      ? `Fundstelle für ${field.label} auf Seite ${field.location.page} anzeigen`
                      : undefined
                  }
                  onPress={field.location ? () => openField(field) : undefined}
                  showChevron={!!field.location}
                  divider={index < fields.length - 1}
                />
              ))}
            </>
          )}
        </Card>
      ) : null}

      <Card density="compact" style={styles.details}>
        <CardLabel>Datei-Informationen</CardLabel>
        <DetailFact label="Dateigröße" value={formatFileSize(doc.size_bytes)} />
        <DetailFact label="Hochgeladen" value={formatDueDate(new Date(doc.created_at))} />
        {doc.processed_at ? (
          <DetailFact label="Verarbeitet" value={formatDueDate(new Date(doc.processed_at))} />
        ) : null}
        {doc.doc_type_source ? (
          <DetailFact label="Einordnung" value={TYPE_SOURCE_LABEL[doc.doc_type_source]} />
        ) : null}
        {doc.tags?.length ? (
          <View style={styles.badges}>
            {doc.tags.map((tag) => (
              <Badge key={tag} label={tag} size="small" />
            ))}
          </View>
        ) : null}
        {doc.notes ? (
          <Text selectable style={[styles.body, { color: theme.textPrimary }]}>
            {doc.notes}
          </Text>
        ) : null}
      </Card>

      <Card density="compact" style={styles.details}>
        <CardLabel>Akten</CardLabel>
        {collections.isError ? (
          <InlineQueryState
            status="error"
            title="Akten nicht verfügbar"
            onRetry={() => void collections.refetch()}
          />
        ) : collections.isLoading ? (
          <InlineQueryState status="loading" skeletonRows={1} />
        ) : !akten.length ? (
          <Text style={[styles.body, { color: theme.textSecondary }]}>Liegt in keiner Akte.</Text>
        ) : (
          akten.map((item, index) => (
            <DataRow
              key={item.id}
              title={collectionPathLabel(item)}
              subtitle={collectionTraits(item) || undefined}
              avatarIcon="folder-outline"
              avatarTone="info"
              divider={index < akten.length - 1}
            />
          ))
        )}
      </Card>

      <Card density="compact" style={styles.details}>
        <CardLabel>Verknüpfungen</CardLabel>
        {!doc.links?.length ? (
          <Text style={[styles.body, { color: theme.textSecondary }]}>
            Keine Verknüpfungen vorhanden.
          </Text>
        ) : (
          doc.links.map((link, index) => {
            const href = documentEntityHref(link);
            return (
              <DataRow
                key={link.id}
                title={link.entity_label ?? "Nicht verfügbar"}
                subtitle={`${DOCUMENT_LINK_LABEL[link.entity_type]}${link.role ? ` · ${link.role}` : ""}`}
                avatarIcon="link-outline"
                avatarTone="info"
                divider={index < (doc.links?.length ?? 0) - 1}
                showChevron={!!href}
                onPress={href ? () => router.push(href) : undefined}
                accessibilityRole={href ? "link" : undefined}
              />
            );
          })
        )}
      </Card>

      {doc.supersedes_id || doc.superseded_by?.length ? (
        <Card density="compact" style={styles.details}>
          <CardLabel>Versionen</CardLabel>
          {doc.supersedes_id ? (
            <DataRow
              title="Vorherige Version öffnen"
              avatarIcon="time-outline"
              accessibilityRole="link"
              onPress={() => doc.supersedes_id && openDocument(doc.supersedes_id)}
              showChevron
              divider={!!doc.superseded_by?.length}
            />
          ) : null}
          {doc.superseded_by?.map((item, index) => (
            <DataRow
              key={item.id}
              title={item.title}
              subtitle="Neuere Version"
              avatarIcon="document-text-outline"
              accessibilityRole="link"
              showChevron
              divider={index < (doc.superseded_by?.length ?? 0) - 1}
              onPress={() => openDocument(item.id)}
            />
          ))}
        </Card>
      ) : null}

      {doc.duplicates?.length ? (
        <Card density="compact" style={styles.details}>
          <CardLabel>Gleicher Dateiinhalt</CardLabel>
          {doc.duplicates.map((item, index) => (
            <DataRow
              key={item.id}
              title={item.title}
              avatarIcon="documents-outline"
              accessibilityRole="link"
              showChevron
              divider={index < (doc.duplicates?.length ?? 0) - 1}
              onPress={() => openDocument(item.id)}
            />
          ))}
        </Card>
      ) : null}
    </ScrollView>
  );
}

function DetailFact({ label, value }: { label: string; value: string }) {
  const theme = useTheme();
  return (
    <View style={styles.fact}>
      <Text style={[styles.body, { color: theme.textSecondary }]}>{label}</Text>
      <Text selectable style={[styles.body, { color: theme.textPrimary }]}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingBottom: space.xxl, gap: space.md },
  details: { gap: space.sm },
  titleRow: { flexDirection: "row", alignItems: "center", gap: space.md },
  title: { fontSize: typeScale.title, fontWeight: "800", letterSpacing: -0.4 },
  badges: { flexDirection: "row", flexWrap: "wrap", gap: space.xs },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  flex: { flex: 1 },
  pageLabel: { flex: 1, textAlign: "center", fontSize: typeScale.body, fontWeight: "700" },
  fact: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: space.sm },
  body: { fontSize: typeScale.body, lineHeight: leading(typeScale.body) },
  ocrText: { fontSize: typeScale.base, lineHeight: leading(typeScale.base) },
});
