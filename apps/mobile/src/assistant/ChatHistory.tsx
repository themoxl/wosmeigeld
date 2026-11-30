import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { IconButton } from "../components/ui";
import { MIN_TOUCH, leading, radii, space, useTheme } from "../theme";
import type { ChatListItem } from "./api";
import { AssistantAction } from "./AssistantAction";
import type { useAssistantChat } from "./useAssistantChat";

type Model = ReturnType<typeof useAssistantChat>;

export function ChatHistory({
  model,
  onClose,
  onSelect,
}: {
  model: Model;
  onClose: () => void;
  onSelect: (id: string | null) => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const busy = model.rename.isPending || model.remove.isPending;
  const chats = (model.list.data ?? []).filter((chat) =>
    chat.title.toLocaleLowerCase("de-DE").includes(filter.trim().toLocaleLowerCase("de-DE")),
  );

  function chatActions(item: ChatListItem) {
    const title = item.title.trim() || "Unbenannter Chat";
    Alert.alert(title, undefined, [
      { text: "Abbrechen", style: "cancel" },
      {
        text: "Umbenennen",
        onPress: () => {
          model.rename.reset();
          setEditing({ id: item.id, title });
        },
      },
      {
        text: "Löschen",
        style: "destructive",
        onPress: () =>
          Alert.alert("Chat löschen?", `„${title}“ und seine Nachrichten werden gelöscht.`, [
            { text: "Abbrechen", style: "cancel" },
            { text: "Löschen", style: "destructive", onPress: () => model.remove.mutate(item.id) },
          ]),
      },
    ]);
  }

  const saveTitle = () => {
    const title = editing?.title.trim();
    if (!editing || !title) return;
    model.rename.mutate({ id: editing.id, title }, { onSuccess: () => setEditing(null) });
  };

  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <View style={[styles.overlay, { backgroundColor: theme.overlay }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessible={false} />
        <View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: theme.surface,
              paddingBottom: Math.max(insets.bottom, space.lg),
              maxHeight: "88%",
            },
          ]}
        >
          <View style={styles.header}>
            <Text accessibilityRole="header" style={[styles.title, { color: theme.textPrimary }]}>
              Deine Chats
            </Text>
            <IconButton icon="close" onPress={onClose} accessibilityLabel="Verlauf schließen" />
          </View>
          {editing ? (
            <>
              <TextInput
                accessibilityLabel="Neuer Chat-Titel"
                autoFocus
                value={editing.title}
                maxLength={200}
                onChangeText={(title) => setEditing({ id: editing.id, title })}
                placeholder="Chat-Titel"
                placeholderTextColor={theme.textMuted}
                style={[
                  styles.input,
                  { color: theme.textPrimary, backgroundColor: theme.surfaceRaised },
                ]}
              />
              <View style={styles.tools}>
                <AssistantAction
                  label="Speichern"
                  emphasis
                  disabled={busy || !editing.title.trim()}
                  onPress={saveTitle}
                />
                <AssistantAction
                  label="Abbrechen"
                  disabled={busy}
                  onPress={() => setEditing(null)}
                />
              </View>
            </>
          ) : (
            <>
              <View style={styles.tools}>
                <AssistantAction
                  label="Neuer Chat"
                  icon="add"
                  emphasis
                  disabled={busy}
                  onPress={() => onSelect(null)}
                />
              </View>
              {(model.list.data?.length ?? 0) > 4 ? (
                <TextInput
                  accessibilityLabel="Chats durchsuchen"
                  placeholder="Chats durchsuchen"
                  placeholderTextColor={theme.textMuted}
                  value={filter}
                  onChangeText={setFilter}
                  style={[
                    styles.input,
                    { color: theme.textPrimary, backgroundColor: theme.surfaceRaised },
                  ]}
                />
              ) : null}
              <FlatList
                data={chats}
                style={styles.list}
                keyExtractor={(item) => item.id}
                keyboardShouldPersistTaps="handled"
                ListEmptyComponent={
                  model.list.isLoading ? (
                    <ActivityIndicator
                      color={theme.purple}
                      accessibilityLabel="Chats werden geladen"
                    />
                  ) : model.list.isError ? (
                    <AssistantAction
                      label="Chats erneut laden"
                      icon="refresh"
                      onPress={() => void model.list.refetch()}
                    />
                  ) : (
                    <Text style={[styles.note, { color: theme.textSecondary }]}>
                      {filter
                        ? "Keine passenden Chats gefunden."
                        : "Deine Gespräche erscheinen hier, sobald du Thea etwas fragst."}
                    </Text>
                  )
                }
                renderItem={({ item }) => {
                  const selected = item.id === model.chatId;
                  const date = new Date(item.last_message_at ?? item.updated_at);
                  const caption = Number.isNaN(date.valueOf())
                    ? ""
                    : date.toLocaleDateString("de-DE", {
                        day: "numeric",
                        month: "short",
                        year: "numeric",
                      });
                  return (
                    <View
                      style={[
                        styles.row,
                        {
                          borderColor: theme.border,
                          backgroundColor: selected ? theme.purpleMuted : theme.surface,
                        },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ selected, disabled: busy }}
                        disabled={busy}
                        style={styles.openChat}
                        onPress={() => onSelect(item.id)}
                      >
                        <Ionicons
                          name="chatbubble-ellipses-outline"
                          color={selected ? theme.purple : theme.textMuted}
                          size={21}
                        />
                        <View style={styles.nameGroup}>
                          <Text
                            numberOfLines={2}
                            style={[styles.name, { color: theme.textPrimary }]}
                          >
                            {item.title.trim() || "Unbenannter Chat"}
                          </Text>
                          <Text style={[styles.note, { color: theme.textSecondary }]}>
                            {caption}
                          </Text>
                        </View>
                      </Pressable>
                      <IconButton
                        icon="ellipsis-horizontal"
                        disabled={busy}
                        accessibilityLabel={`Optionen für ${item.title.trim() || "unbenannten Chat"}`}
                        onPress={() => chatActions(item)}
                      />
                    </View>
                  );
                }}
              />
            </>
          )}
          {model.rename.isError || model.remove.isError ? (
            <Text accessibilityRole="alert" style={[styles.note, { color: theme.warning }]}>
              Der Chat konnte nicht geändert werden. Bitte versuche es erneut.
            </Text>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: "flex-end" },
  sheet: {
    borderTopLeftRadius: radii.xl,
    borderTopRightRadius: radii.xl,
    padding: space.lg,
    gap: space.md,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  title: { fontSize: 22, fontWeight: "700" },
  tools: { flexDirection: "row", gap: space.sm, flexWrap: "wrap" },
  list: { flexGrow: 0 },
  input: {
    minHeight: MIN_TOUCH,
    borderRadius: radii.md,
    paddingHorizontal: space.md,
    fontSize: 15,
  },
  row: {
    minHeight: 59,
    borderRadius: radii.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    paddingRight: space.xs,
  },
  openChat: {
    flex: 1,
    minHeight: MIN_TOUCH,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    padding: space.sm,
  },
  nameGroup: { flex: 1 },
  name: { fontWeight: "600", fontSize: 15, lineHeight: leading(15) },
  note: { fontSize: 13, lineHeight: leading(13) },
});
