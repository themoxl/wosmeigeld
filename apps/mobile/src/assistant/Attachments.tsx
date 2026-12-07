import { Ionicons } from "@expo/vector-icons";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MIN_TOUCH, radii, space, useTheme } from "../theme";
import type { Attachment } from "./api";
import type { DraftAttachment } from "./useAttachments";

function attachmentNote(attachment: Attachment): string | null {
  if (attachment.status === "pending" || attachment.status === "processing") return "wird gelesen";
  if (attachment.status === "failed") return "nicht lesbar";
  return null;
}

/**
 * Anhaenge einer Frage im Verlauf (docs/THEA.md 4.10): je Dokument ein Chip,
 * der das Dokument oeffnet; ein geloeschtes steht ohne Verweis da.
 */
export function MessageAttachments({
  attachments,
  onOpen,
}: {
  attachments: Attachment[] | undefined;
  onOpen: (documentId: string) => void;
}) {
  const theme = useTheme();
  if (!attachments?.length) return null;
  return (
    <View style={styles.list} accessibilityLabel="Angehängte Dokumente">
      {attachments.map((attachment) => {
        const note = attachmentNote(attachment);
        if (!attachment.available) {
          return (
            <View
              key={attachment.document_id}
              style={[styles.chip, { borderColor: theme.border, backgroundColor: theme.surface }]}
            >
              <Ionicons name="document-outline" size={15} color={theme.textMuted} />
              <Text style={[styles.label, styles.gone, { color: theme.textSecondary }]}>
                Dokument nicht mehr vorhanden
              </Text>
            </View>
          );
        }
        return (
          <Pressable
            key={attachment.document_id}
            accessibilityRole="link"
            accessibilityLabel={`Dokument öffnen: ${attachment.title ?? ""}`}
            onPress={() => onOpen(attachment.document_id)}
            style={({ pressed }) => [
              styles.chip,
              {
                borderColor: theme.borderStrong,
                backgroundColor: theme.surface,
                opacity: pressed ? 0.7 : 1,
              },
            ]}
          >
            <Ionicons name="document-text-outline" size={15} color={theme.purple} />
            <Text numberOfLines={1} style={[styles.label, { color: theme.textPrimary }]}>
              {attachment.title}
            </Text>
            {note ? (
              <Text style={[styles.note, { color: theme.textSecondary }]}>{note}</Text>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

const DRAFT_STATE_LABEL: Record<DraftAttachment["state"], string> = {
  uploading: "wird hochgeladen …",
  done: "hochgeladen",
  failed: "fehlgeschlagen",
};

/** Anhaenge im Entwurf: Stand des Uploads und Entfernen. */
export function DraftAttachments({
  items,
  onRemove,
}: {
  items: DraftAttachment[];
  onRemove: (key: string) => void;
}) {
  const theme = useTheme();
  if (!items.length) return null;
  return (
    <View style={styles.list} accessibilityLabel="Anhänge">
      {items.map((item) => (
        <View key={item.key} style={styles.draft}>
          <View
            style={[
              styles.chip,
              {
                borderColor: item.state === "failed" ? theme.warning : theme.borderStrong,
                backgroundColor: theme.surfaceRaised,
              },
            ]}
          >
            <Ionicons name="attach" size={15} color={theme.purple} />
            <Text numberOfLines={1} style={[styles.label, { color: theme.textPrimary }]}>
              {item.title ?? item.name}
            </Text>
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.note, { color: theme.textSecondary }]}
            >
              {DRAFT_STATE_LABEL[item.state]}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Anhang ${item.name} entfernen`}
              hitSlop={space.sm}
              onPress={() => onRemove(item.key)}
              style={styles.remove}
            >
              <Ionicons name="close" size={16} color={theme.textSecondary} />
            </Pressable>
          </View>
          {item.error ? (
            <Text accessibilityRole="alert" style={[styles.note, { color: theme.warning }]}>
              {item.error}
            </Text>
          ) : null}
          {item.duplicate ? (
            <Text style={[styles.note, { color: theme.textSecondary }]}>
              Gleicher Inhalt liegt schon unter Dokumente.
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { flexDirection: "row", flexWrap: "wrap", gap: space.xs },
  draft: { maxWidth: "100%", gap: 2 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    maxWidth: "100%",
    minHeight: MIN_TOUCH - 8,
    paddingHorizontal: space.sm,
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  label: { fontSize: 13, fontWeight: "600", flexShrink: 1 },
  gone: { fontStyle: "italic", fontWeight: "400" },
  note: { fontSize: 12 },
  remove: { paddingLeft: 2 },
});
