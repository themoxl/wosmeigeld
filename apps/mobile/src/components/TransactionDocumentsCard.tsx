import { useRouter } from "expo-router";
import { Text } from "react-native";
import { DOCUMENT_STATUS_LABEL, DOCUMENT_TYPE_LABEL } from "../api/documents";
import { useDocumentList, useHouseholdDocumentContext } from "../hooks/useHouseholdDocuments";
import { typeScale, useTheme } from "../theme";
import { formatDueDate } from "../utils/dates";
import { DOCUMENT_STATUS_TONE } from "../utils/documentPresentation";
import { InlineQueryState } from "./InlineQueryState";
import { PrimaryButton } from "./PrimaryButton";
import { Badge, Card, CardLabel, DataRow } from "./ui";

export function TransactionDocumentsCard({ id, online }: { id: string; online: boolean }) {
  const router = useRouter();
  const theme = useTheme();
  const context = useHouseholdDocumentContext();
  const documents = useDocumentList(
    context,
    { query: "", collectionId: null, entity: { type: "transaction", id } },
    online,
  );
  const items = documents.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <Card density="compact">
      <CardLabel>Verknüpfte Dokumente</CardLabel>
      {!online || !context.enabled ? (
        <Text style={{ color: theme.textSecondary, fontSize: typeScale.body }}>
          Dokumente sind mit einer Verbindung zum Haushalt verfügbar.
        </Text>
      ) : documents.isLoading ? (
        <InlineQueryState status="loading" skeletonRows={2} />
      ) : documents.isError && items.length === 0 ? (
        <InlineQueryState
          status="error"
          title="Dokumente konnten nicht geladen werden"
          onRetry={() => void documents.refetch()}
        />
      ) : items.length === 0 ? (
        <Text style={{ color: theme.textSecondary, fontSize: typeScale.body }}>
          Mit dieser Buchung ist noch kein Dokument verknüpft.
        </Text>
      ) : (
        items.map((doc, index) => (
          <DataRow
            key={doc.id}
            title={doc.title}
            subtitle={
              doc.document_date
                ? formatDueDate(doc.document_date)
                : doc.doc_type
                  ? DOCUMENT_TYPE_LABEL[doc.doc_type]
                  : doc.original_filename
            }
            avatarIcon="document-outline"
            avatarTone="info"
            trailing={
              doc.status !== "ready" ? (
                <Badge
                  label={DOCUMENT_STATUS_LABEL[doc.status]}
                  tone={DOCUMENT_STATUS_TONE[doc.status]}
                />
              ) : undefined
            }
            accessibilityRole="link"
            divider={index < items.length - 1}
            showChevron
            onPress={() => router.push({ pathname: "/mehr/dokument/[id]", params: { id: doc.id } })}
          />
        ))
      )}
      {online && documents.hasNextPage ? (
        <PrimaryButton
          label="Weitere Dokumente laden"
          variant="secondary"
          size="compact"
          loading={documents.isFetchingNextPage}
          onPress={() => void documents.fetchNextPage()}
        />
      ) : null}
    </Card>
  );
}
