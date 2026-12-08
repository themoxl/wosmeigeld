import * as DocumentPicker from "expo-document-picker";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { FlatList, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  addDocumentToCollection,
  DOCUMENT_MIME_TYPES,
  DOCUMENT_STATUS_LABEL,
  DOCUMENT_TYPE_LABEL,
  pickedDocumentMime,
  type PickedDocument,
  uploadDocument,
} from "../../src/api/documents";
import { InlineQueryState } from "../../src/components/InlineQueryState";
import { OptionList } from "../../src/components/OptionList";
import { PrimaryButton } from "../../src/components/PrimaryButton";
import { ScreenContainer, SCREEN_EDGES_WITH_TOP } from "../../src/components/ScreenContainer";
import { SearchField } from "../../src/components/SearchField";
import { SheetModal } from "../../src/components/SheetModal";
import { Badge, Card, DataRow, ScreenHeader } from "../../src/components/ui";
import { useConnectivity } from "../../src/hooks/useConnectivity";
import {
  documentQueryPrefix,
  useDocumentCollections,
  useDocumentList,
  useHouseholdDocumentContext,
} from "../../src/hooks/useHouseholdDocuments";
import { space, typeScale, useTheme } from "../../src/theme";
import {
  collectionPathLabel,
  collectionSummary,
  DOCUMENT_STATUS_TONE,
  documentHealthBadge,
  sortCollectionsByPath,
} from "../../src/utils/documentPresentation";
import { formatDueDate } from "../../src/utils/dates";
import { formatFileSize } from "../../src/utils/importHelpers";

export default function DokumenteScreen() {
  const context = useHouseholdDocumentContext();
  return (
    <ScreenContainer edges={SCREEN_EDGES_WITH_TOP}>
      <DocumentWorkspace key={`${context.userId}:${context.householdId}`} context={context} />
    </ScreenContainer>
  );
}

type Context = ReturnType<typeof useHouseholdDocumentContext>;

function DocumentWorkspace({ context }: { context: Context }) {
  const theme = useTheme();
  const router = useRouter();
  const online = useConnectivity();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [collectionId, setCollectionId] = useState<string | null>(null);
  const [collectionPicker, setCollectionPicker] = useState(false);
  const [file, setFile] = useState<PickedDocument | null>(null);
  const [picking, setPicking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ id: string; message: string } | null>(null);
  const active = useRef(true);
  const uploadController = useRef<AbortController | null>(null);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      uploadController.current?.abort();
    };
  }, []);

  const collectionsQuery = useDocumentCollections(context, online);
  const collection = collectionsQuery.isError
    ? undefined
    : collectionsQuery.data?.find((item) => item.id === collectionId);
  // Akten-Baum als volle Pfade: Unterakten folgen direkt auf ihre Elternakte.
  const collectionOptions = useMemo(
    () =>
      sortCollectionsByPath(collectionsQuery.isError ? [] : (collectionsQuery.data ?? [])).map(
        (item) => ({
          value: item.id,
          label: collectionPathLabel(item),
          description: collectionSummary(item),
        }),
      ),
    [collectionsQuery.isError, collectionsQuery.data],
  );
  // Mit gewählter Akte liefert der Server auch die Dokumente ihrer Unterakten.
  const documentsQuery = useDocumentList(context, { query, collectionId }, online);
  const documents = documentsQuery.isError
    ? []
    : (documentsQuery.data?.pages.flatMap((page) => page.items) ?? []);
  const total = documentsQuery.data?.pages[0]?.total ?? 0;
  const canUpload =
    context.canEdit &&
    context.enabled &&
    online &&
    !uploading &&
    !picking &&
    (!collectionId || !!collection);

  function openDocument(id: string, page?: number) {
    router.push({
      pathname: "/mehr/dokument/[id]",
      params: { id, ...(page && { page: String(page) }) },
    });
  }

  async function pickFile() {
    if (!canUpload) return;
    setPicking(true);
    setError(null);
    setSaved(null);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: DOCUMENT_MIME_TYPES,
        multiple: false,
        // Das Original verbleibt beim System-Dateianbieter. Kein im Klartext
        // persistiertes App-Cache-Duplikat, keine Base64-Kopie auf Web.
        copyToCacheDirectory: false,
        base64: false,
      });
      if (!active.current || result.canceled) return;
      const selected = result.assets[0];
      if (!selected || !pickedDocumentMime(selected)) {
        setError("Bitte wähle eine PDF-, JPEG- oder PNG-Datei.");
        return;
      }
      setFile(selected);
    } catch {
      if (active.current) setError("Die Dateiauswahl konnte nicht geöffnet werden.");
    } finally {
      if (active.current) setPicking(false);
    }
  }

  async function submitFile() {
    if (!canUpload || !file || uploadController.current) return;
    const controller = new AbortController();
    uploadController.current = controller;
    setUploading(true);
    setError(null);
    setSaved(null);
    try {
      const result = await uploadDocument(context, file, controller.signal);
      // Die Datei wurde bereits angelegt, auch wenn die folgende Akten-
      // Zuordnung fehlschlägt: niemals denselben Upload automatisch wiederholen.
      if (active.current) setFile(null);
      let message = result.duplicate
        ? "Hochgeladen. Eine Datei mit demselben Inhalt ist bereits vorhanden."
        : "Hochgeladen – das Dokument wird verarbeitet.";
      if (collection?.kind === "manual") {
        try {
          await addDocumentToCollection(
            context,
            collection.id,
            result.document.id,
            controller.signal,
          );
          message += ` In Akte „${collectionPathLabel(collection)}“ abgelegt.`;
        } catch {
          message +=
            " Die Zuordnung zur Akte konnte nicht gespeichert werden. Das Dokument ist trotzdem vorhanden.";
        }
      }
      if (active.current) setSaved({ id: result.document.id, message });
      void queryClient.invalidateQueries({ queryKey: documentQueryPrefix(context) });
    } catch (err) {
      if (active.current) {
        setError(
          `${err instanceof Error ? err.message : "Upload fehlgeschlagen."} Prüfe vor einem erneuten Upload die Dokumentenliste.`,
        );
      }
    } finally {
      uploadController.current = null;
      if (active.current) setUploading(false);
    }
  }

  const header = <ScreenHeader title="Dokumente" subtitle="Belege, Verträge und Wissen" />;

  if (!context.enabled || !online) {
    return (
      <View>
        {header}
        <View style={styles.content}>
          <InlineQueryState
            status="empty"
            title={!online ? "Offline" : "Kein aktiver Haushalt"}
            message={
              !online
                ? "Dokumente werden aus Datenschutzgründen nicht auf dem Gerät zwischengespeichert. Bitte stelle eine Verbindung her."
                : "Wähle zuerst einen Haushalt."
            }
          />
        </View>
      </View>
    );
  }

  return (
    <>
      <FlatList
        data={documents}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={documentsQuery.isRefetching}
            onRefresh={() => {
              void documentsQuery.refetch();
              void collectionsQuery.refetch();
            }}
          />
        }
        ListHeaderComponent={
          <View style={styles.header}>
            <View style={styles.heading}>{header}</View>
            <SearchField
              value={query}
              onChangeText={setQuery}
              placeholder="Titel oder Inhalt suchen"
              accessibilityLabel="Dokumente suchen"
            />
            <PrimaryButton
              variant="secondary"
              label={
                collection
                  ? collectionPathLabel(collection)
                  : collectionId
                    ? "Gewählte Akte"
                    : "Alle Akten"
              }
              onPress={() => setCollectionPicker(true)}
              loading={collectionsQuery.isLoading}
              disabled={uploading || picking}
            />
            {collectionsQuery.isError ? (
              <InlineQueryState
                status="error"
                title="Akten nicht verfügbar"
                onRetry={() => void collectionsQuery.refetch()}
              />
            ) : null}
            {context.canEdit ? (
              <Card density="compact" style={styles.uploadCard}>
                {!file ? (
                  <PrimaryButton
                    label="Datei auswählen"
                    onPress={() => void pickFile()}
                    loading={picking}
                    disabled={!canUpload}
                  />
                ) : (
                  <>
                    <Text style={[styles.fileTitle, { color: theme.textPrimary }]}>
                      {file.name}
                    </Text>
                    {file.size !== undefined ? (
                      <Text style={{ color: theme.textSecondary }}>
                        {formatFileSize(file.size)}
                      </Text>
                    ) : null}
                    <PrimaryButton
                      label={collection?.kind === "manual" ? "In Akte hochladen" : "Hochladen"}
                      onPress={() => void submitFile()}
                      loading={uploading}
                      disabled={!canUpload}
                    />
                    <PrimaryButton
                      label="Andere Datei wählen"
                      variant="secondary"
                      size="compact"
                      onPress={() => void pickFile()}
                      loading={picking}
                      disabled={uploading}
                    />
                    <PrimaryButton
                      label="Auswahl verwerfen"
                      variant="secondary"
                      size="compact"
                      onPress={() => {
                        setFile(null);
                        setError(null);
                      }}
                      disabled={uploading || picking}
                    />
                  </>
                )}
                <Text style={[styles.hint, { color: theme.textSecondary }]}>
                  PDF, JPEG oder PNG aus Dateien und Fotos. Die Erkennung erfolgt auf dem Server.
                  {collection?.kind === "smart"
                    ? " Intelligente Akten werden anhand ihrer Regeln gefüllt."
                    : ""}
                </Text>
                {error ? (
                  <Text accessibilityRole="alert" style={{ color: theme.warning }}>
                    {error}
                  </Text>
                ) : null}
                {saved ? (
                  <>
                    <Text accessibilityLiveRegion="polite" style={{ color: theme.textPrimary }}>
                      {saved.message}
                    </Text>
                    <PrimaryButton
                      label="Dokument öffnen"
                      onPress={() => openDocument(saved.id)}
                      variant="secondary"
                      size="compact"
                    />
                  </>
                ) : null}
              </Card>
            ) : (
              <Text style={[styles.hint, { color: theme.textSecondary }]}>
                Deine Haushaltsrolle erlaubt nur das Lesen.
              </Text>
            )}
            {!documentsQuery.isLoading && !documentsQuery.isError && (
              <Text style={[styles.hint, { color: theme.textSecondary }]}>
                {total === 1 ? "1 Dokument" : `${total} Dokumente`}
              </Text>
            )}
            {documentsQuery.isLoading ? <InlineQueryState status="loading" /> : null}
            {documentsQuery.isError ? (
              <>
                <InlineQueryState
                  status="error"
                  title="Dokumente konnten nicht geladen werden"
                  onRetry={() => void documentsQuery.refetch()}
                />
                {collectionId ? (
                  <PrimaryButton
                    label="Aktenfilter zurücksetzen"
                    variant="secondary"
                    onPress={() => setCollectionId(null)}
                  />
                ) : null}
              </>
            ) : null}
          </View>
        }
        renderItem={({ item }) => {
          const health = documentHealthBadge(item);
          return (
            <Card density="compact" padding={space.sm} style={styles.documentCard}>
              <DataRow
                title={item.title}
                subtitle={`${item.doc_type ? DOCUMENT_TYPE_LABEL[item.doc_type] : "Dokument"} · ${formatDueDate(item.document_date ?? item.created_at.slice(0, 10))}`}
                avatarIcon="document-text-outline"
                avatarTone="info"
                trailing={
                  <Badge
                    label={DOCUMENT_STATUS_LABEL[item.status]}
                    tone={DOCUMENT_STATUS_TONE[item.status]}
                    size="small"
                  />
                }
                divider={false}
                showChevron
                accessibilityRole="link"
                accessibilityLabel={health ? `${item.title}, ${health.label}` : undefined}
                onPress={() => openDocument(item.id, item.search_pages?.[0])}
              />
              {/* Eigene Zeile: ein langer Personenname soll den Titel nicht verdrängen. */}
              {health ? (
                <Badge
                  label={health.label}
                  tone={health.tone}
                  size="small"
                  style={styles.healthBadge}
                />
              ) : null}
            </Card>
          );
        }}
        ListEmptyComponent={
          !documentsQuery.isLoading && !documentsQuery.isError ? (
            <InlineQueryState
              status="empty"
              title="Keine Dokumente gefunden"
              message="Wähle eine andere Akte oder suche mit einem anderen Begriff."
            />
          ) : null
        }
        ListFooterComponent={
          documentsQuery.hasNextPage ? (
            <PrimaryButton
              label="Weitere Dokumente laden"
              variant="secondary"
              onPress={() => void documentsQuery.fetchNextPage()}
              loading={documentsQuery.isFetchingNextPage}
            />
          ) : (
            <View style={{ height: space.md }} />
          )
        }
      />
      <SheetModal
        visible={collectionPicker}
        title="Akte auswählen"
        onClose={() => setCollectionPicker(false)}
      >
        <ScrollView contentContainerStyle={styles.sheetContent}>
          <OptionList
            options={[{ value: "all", label: "Alle Dokumente" }, ...collectionOptions]}
            value={collectionId ?? "all"}
            onChange={(id) => {
              setCollectionId(id === "all" ? null : id);
              setCollectionPicker(false);
            }}
            accessibilityLabel="Akten"
          />
        </ScrollView>
      </SheetModal>
    </>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingBottom: space.xxl, gap: space.sm },
  header: { gap: space.md, marginBottom: space.sm },
  heading: { marginHorizontal: -space.lg },
  uploadCard: { gap: space.sm },
  documentCard: { marginBottom: space.xs },
  // Bündig mit dem Zeilentitel (Kachel 42 + Abstand der DataRow).
  healthBadge: { marginLeft: 42 + space.md, marginTop: -space.md, marginBottom: space.xs },
  fileTitle: { fontSize: typeScale.base, fontWeight: "700" },
  hint: { fontSize: typeScale.body },
  sheetContent: { paddingBottom: space.lg },
});
