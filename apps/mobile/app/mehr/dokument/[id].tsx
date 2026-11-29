import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { DOCUMENT_STATUS_LABEL, DOCUMENT_TYPE_LABEL } from "../../../src/api/documents";
import { InlineQueryState } from "../../../src/components/InlineQueryState";
import { PrimaryButton } from "../../../src/components/PrimaryButton";
import { ScreenContainer } from "../../../src/components/ScreenContainer";
import { Badge, Card, DataRow, ScreenHeader } from "../../../src/components/ui";
import { useConnectivity } from "../../../src/hooks/useConnectivity";
import {
  useDocumentDetail,
  useDocumentPageText,
  useHouseholdDocumentContext,
} from "../../../src/hooks/useHouseholdDocuments";
import { space, typeScale, useTheme } from "../../../src/theme";
import { formatDueDate } from "../../../src/utils/dates";
import {
  DOCUMENT_LINK_LABEL,
  DOCUMENT_STATUS_TONE,
  documentEntityHref,
} from "../../../src/utils/documentPresentation";
import { formatFileSize } from "../../../src/utils/importHelpers";

export default function DokumentDetailScreen() {
  const params = useLocalSearchParams<{ id?: string; page?: string }>();
  const context = useHouseholdDocumentContext();
  const id = typeof params.id === "string" ? params.id : "";
  const requestedPage = Number(params.page);
  const showInitialText = Number.isSafeInteger(requestedPage) && requestedPage > 0;
  const initialPage = showInitialText ? requestedPage : 1;
  return (
    <ScreenContainer>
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
  const online = useConnectivity();
  const detail = useDocumentDetail(context, id, online);
  const doc = detail.data;
  const [requestedPage, setRequestedPage] = useState(initialPage);
  const [showText, setShowText] = useState(showInitialText);
  const pageCount = doc?.page_count ?? 0;
  const page = Math.max(1, Math.min(requestedPage, pageCount || 1));
  const canRead = context.enabled && online && doc?.status === "ready" && pageCount > 0;
  const text = useDocumentPageText(context, id, page, canRead && showText);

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

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl refreshing={detail.isRefetching} onRefresh={() => void detail.refetch()} />
      }
    >
      <ScreenHeader title={doc.title} subtitle={doc.original_filename} />
      <Card density="compact" style={styles.details}>
        <View style={styles.badges}>
          <Badge
            label={DOCUMENT_STATUS_LABEL[doc.status]}
            tone={DOCUMENT_STATUS_TONE[doc.status]}
          />
          <Badge label={doc.doc_type ? DOCUMENT_TYPE_LABEL[doc.doc_type] : "Dokument"} />
          {doc.is_superseded ? <Badge label="Ältere Version" tone="warning" /> : null}
        </View>
        <Text style={[styles.body, { color: theme.textSecondary }]}>
          {doc.document_date ? formatDueDate(doc.document_date) : "Ohne Dokumentdatum"}
          {` · ${formatFileSize(doc.size_bytes)}`}
          {pageCount > 0 ? ` · ${pageCount} ${pageCount === 1 ? "Seite" : "Seiten"}` : ""}
        </Text>
        <Text style={[styles.body, { color: theme.textSecondary }]}>
          {doc.filed_at ? "Abgelegt" : "Eingang"}
        </Text>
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
        {doc.status === "failed" ? (
          <Text style={[styles.body, { color: theme.warning }]}>
            Die Verarbeitung ist fehlgeschlagen. Bitte prüfe das Dokument im Web-DMS.
          </Text>
        ) : null}
        {doc.status === "pending" || doc.status === "processing" ? (
          <Text style={[styles.body, { color: theme.textSecondary }]}>
            Der Status wird automatisch aktualisiert.
          </Text>
        ) : null}
      </Card>

      {canRead ? (
        <Card style={styles.details}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>Textvorschau</Text>
          <Text style={[styles.body, { color: theme.textSecondary }]}>
            Erkannter Text kann vom Original abweichen. Die Originaldatei bleibt im Web-DMS
            verfügbar.
          </Text>
          {!showText ? (
            <PrimaryButton
              label="Dokumenttext anzeigen"
              variant="secondary"
              onPress={() => setShowText(true)}
            />
          ) : (
            <>
              <View style={styles.toolbar}>
                <View style={styles.flex}>
                  <PrimaryButton
                    label="Zurück"
                    variant="secondary"
                    size="compact"
                    onPress={() => setRequestedPage(page - 1)}
                    disabled={page <= 1}
                  />
                </View>
                <Text style={[styles.body, { color: theme.textPrimary }]}>
                  Seite {page} / {pageCount}
                </Text>
                <View style={styles.flex}>
                  <PrimaryButton
                    label="Weiter"
                    variant="secondary"
                    size="compact"
                    onPress={() => setRequestedPage(page + 1)}
                    disabled={page >= pageCount}
                  />
                </View>
              </View>
              {text.isLoading ? <InlineQueryState status="loading" /> : null}
              {text.isError ? (
                <InlineQueryState
                  status="error"
                  title="Seitentext nicht verfügbar"
                  onRetry={() => void text.refetch()}
                />
              ) : null}
              {text.data ? (
                <Text selectable style={[styles.ocrText, { color: theme.textPrimary }]}>
                  {text.data.text.trim() || "Auf dieser Seite wurde kein Text erkannt."}
                </Text>
              ) : null}
              <PrimaryButton
                label="Text ausblenden"
                variant="secondary"
                size="compact"
                onPress={() => setShowText(false)}
              />
            </>
          )}
        </Card>
      ) : null}

      <Card density="compact" style={styles.details}>
        <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>Verknüpfungen</Text>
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

      {doc.duplicates?.length ? (
        <Card density="compact" style={styles.details}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
            Gleicher Dateiinhalt
          </Text>
          {doc.duplicates.map((item) => (
            <DataRow
              key={item.id}
              title={item.title}
              avatarIcon="documents-outline"
              accessibilityRole="link"
              showChevron
              onPress={() =>
                router.push({ pathname: "/mehr/dokument/[id]", params: { id: item.id } })
              }
            />
          ))}
        </Card>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingBottom: space.xxl, gap: space.md },
  details: { gap: space.sm },
  badges: { flexDirection: "row", flexWrap: "wrap", gap: space.xs },
  toolbar: { flexDirection: "row", alignItems: "center", gap: space.sm },
  flex: { flex: 1 },
  body: { fontSize: typeScale.body },
  sectionTitle: { fontSize: typeScale.base, fontWeight: "700" },
  ocrText: { fontSize: typeScale.body, lineHeight: 23 },
});
