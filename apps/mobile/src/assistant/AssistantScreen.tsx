import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { ApiError } from "../api/client";
import { TheaMark } from "../components/TheaMark";
import { IconButton } from "../components/ui";
import { useConnectivity } from "../hooks/useConnectivity";
import { leading, radii, space, usePrivacy, useTheme } from "../theme";
import { AnswerText } from "./AnswerText";
import type { Message } from "./api";
import { AssistantAction } from "./AssistantAction";
import { DraftAttachments, MessageAttachments } from "./Attachments";
import { ChatHistory } from "./ChatHistory";
import { ProposalCard } from "./ProposalCard";
import { SourceLinks } from "./SourceLinks";
import { useAssistantChat, type AssistantScope } from "./useAssistantChat";
import { useAttachments } from "./useAttachments";

const STARTERS = [
  {
    label: "Ausgaben im Überblick",
    question: "Wofür habe ich diesen Monat bisher am meisten ausgegeben?",
    icon: "pie-chart-outline",
  },
  {
    label: "Kommende Zahlungen",
    question: "Welche festen Zahlungen stehen in den nächsten 30 Tagen an?",
    icon: "calendar-outline",
  },
  {
    label: "Dokumente und Fristen",
    question: "Welche Fristen aus meinen Verträgen und Dokumenten stehen als Nächstes an?",
    icon: "document-text-outline",
  },
] as const;

const EMPTY_MESSAGES: Message[] = [];

export function AssistantScreen({
  scope,
  canEdit,
  initialDraft,
}: {
  scope: AssistantScope;
  canEdit: boolean;
  initialDraft: string;
}) {
  const router = useRouter();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const online = useConnectivity();
  const { isPrivacyMode, setPrivacyMode } = usePrivacy();
  const model = useAssistantChat(scope, online && !isPrivacyMode);
  const attachments = useAttachments(scope);
  const [draft, setDraft] = useState(initialDraft);
  const [history, setHistory] = useState(false);
  const listRef = useRef<FlatList<Message>>(null);
  const inputRef = useRef<TextInput>(null);
  const nearBottom = useRef(true);
  const messages = model.chat?.messages ?? EMPTY_MESSAGES;
  const currentChatId = model.chatId;
  const activeRunId = model.activeRunId;
  const jobBusy = model.send.isPending || model.compaction.isPending || model.runAction.isPending;
  const availability = model.availability.data;
  const off = availability?.state === "disabled" || availability?.state === "not_configured";
  const unreachable = availability?.state === "unreachable";
  const availabilityError = model.availability.isError;
  const ready = availability?.state === "ready" && !availabilityError;
  const mood = off ? "off" : activeRunId ? "thinking" : unreachable ? "sleeping" : "ready";
  const showComposer = !isPrivacyMode && !off;
  const canSend =
    showComposer &&
    online &&
    ready &&
    !model.detail.isError &&
    !jobBusy &&
    !activeRunId &&
    !attachments.uploading &&
    (Boolean(draft.trim()) || attachments.documentIds.length > 0) &&
    (currentChatId === null || Boolean(model.chat));
  const userMessages = messages.filter((message) => message.role === "user").length;
  const latestRunMessageId = [...messages]
    .reverse()
    .find((message) => message.role === "assistant")?.id;

  function select(id: string | null) {
    if (jobBusy) return;
    model.select(id);
    setDraft("");
    attachments.clear();
    setHistory(false);
    nearBottom.current = true;
    Keyboard.dismiss();
  }

  async function send() {
    if (!canSend) return;
    nearBottom.current = true;
    Keyboard.dismiss();
    try {
      if (await model.submit(draft.trim(), attachments.documentIds)) {
        setDraft("");
        attachments.clear();
      }
    } catch {
      // Die Mutation zeigt den Fehler und behält denselben Entwurf samt ID.
    }
  }

  function renderWelcome() {
    if (currentChatId && model.detail.isPending) {
      return <ActivityIndicator color={theme.purple} accessibilityLabel="Chat wird geladen" />;
    }
    if (currentChatId && !model.chat && model.detail.isError) {
      return (
        <View style={styles.notice}>
          <Text accessibilityRole="alert" style={[styles.text, { color: theme.warning }]}>
            Der Chat konnte nicht geladen werden.
          </Text>
          <AssistantAction
            label="Erneut laden"
            icon="refresh"
            onPress={() => void model.detail.refetch()}
          />
        </View>
      );
    }
    return (
      <View style={styles.welcome}>
        <View style={[styles.hero, { backgroundColor: theme.surface, borderColor: theme.border }]}>
          <View style={[styles.heroIcon, { backgroundColor: theme.purpleMuted }]}>
            <TheaMark size={58} mood={mood} />
          </View>
          <Text accessibilityRole="header" style={[styles.heroTitle, { color: theme.textPrimary }]}>
            Frag Thea zu deinen Finanzen
          </Text>
          <Text style={[styles.heroText, { color: theme.textSecondary }]}>
            Thea findet Antworten in deinen Buchungen, Verträgen und Dokumenten. Änderungen
            bestätigst du.
          </Text>
        </View>
        {!off && !initialDraft ? (
          <View style={styles.starters}>
            {STARTERS.map(({ label, question, icon }) => (
              <AssistantAction
                key={label}
                label={label}
                icon={icon}
                disabled={!online}
                onPress={() => {
                  setDraft(question);
                  inputRef.current?.focus();
                }}
              />
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  function renderMessage(message: Message) {
    if (message.role === "user") {
      return (
        <View style={styles.questionGroup}>
          {message.content ? (
            <View style={[styles.question, { backgroundColor: theme.purpleMuted }]}>
              <Text selectable style={[styles.text, { color: theme.textPrimary }]}>
                {message.content}
              </Text>
            </View>
          ) : null}
          <MessageAttachments
            attachments={message.attachments}
            onOpen={(id) => router.push({ pathname: "/mehr/dokument/[id]", params: { id } })}
          />
        </View>
      );
    }
    const pending = message.status === "queued" || message.status === "running";
    const active = pending && message.run_id === activeRunId;
    const statusText =
      message.status === "cancelled"
        ? "Abgebrochen"
        : message.status === "failed"
          ? "Thea konnte nicht antworten"
          : null;
    const toolCalls = active ? (model.run.data?.calls ?? 0) : 0;
    const content = active ? message.content || model.liveAnswer : message.content;
    return (
      <View style={[styles.reply, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        <View style={styles.inline}>
          <TheaMark size={27} mood={active ? "thinking" : "ready"} />
          <Text style={[styles.replyName, { color: theme.purple }]}>Thea</Text>
        </View>
        {content ? <AnswerText content={content} numbers={message.numbers} /> : null}
        {pending ? (
          <View style={styles.inline}>
            <ActivityIndicator color={theme.purple} />
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.text, styles.flex, { color: theme.textSecondary }]}
            >
              {toolCalls > 0
                ? toolCalls === 1
                  ? "Thea hat 1 Abfrage durchgeführt …"
                  : `Thea hat ${toolCalls} Abfragen durchgeführt …`
                : (model.run.data?.status ?? message.status) === "queued"
                  ? "Deine Frage wartet …"
                  : active && model.run.data?.waitingForAttachments
                    ? "Thea wartet, bis die angehängten Dokumente gelesen sind …"
                    : "Thea prüft deine Frage …"}
            </Text>
          </View>
        ) : null}
        {statusText ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.text, { color: theme.textSecondary }]}
          >
            {message.error_message || statusText}
          </Text>
        ) : null}
        {message.run_id &&
        currentChatId &&
        (active || (statusText && !activeRunId && message.id === latestRunMessageId && !off)) ? (
          <AssistantAction
            label={active ? "Abbrechen" : "Erneut versuchen"}
            icon={active ? "stop-circle-outline" : "refresh"}
            disabled={!online || jobBusy || (!active && !ready)}
            onPress={() =>
              model.runAction.mutate({
                id: currentChatId,
                runId: message.run_id as string,
                action: active ? "cancel" : "retry",
              })
            }
          />
        ) : null}
        <SourceLinks links={message.links} />
        {message.run_id && currentChatId
          ? (message.proposals ?? []).map((proposal) => (
              <ProposalCard
                key={proposal.id}
                proposal={proposal}
                runId={message.run_id as string}
                chatId={currentChatId}
                scope={scope}
                canEdit={canEdit}
              />
            ))
          : null}
      </View>
    );
  }

  const compacting = model.chat?.active_compaction_run_id;
  const chatTitle = model.chat?.title.trim();
  const progressLabel = isPrivacyMode ? "Privatmodus aktiv" : chatTitle || "Haushaltsassistentin";
  const error = model.send.error ?? model.runAction.error ?? model.compaction.error;
  const operationError =
    error instanceof ApiError && error.detail && error.message !== error.detail
      ? error.message
      : model.send.isError
        ? "Die Frage konnte nicht gesendet werden. Dein Entwurf bleibt erhalten."
        : "Die Aktion konnte nicht ausgeführt werden. Bitte versuche es erneut.";

  return (
    <SafeAreaView
      edges={["top", "left", "right"]}
      style={[styles.flex, { backgroundColor: theme.background }]}
    >
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <View style={[styles.header, { backgroundColor: theme.chrome, borderColor: theme.border }]}>
          <IconButton
            icon="arrow-back"
            accessibilityLabel="Zurück"
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))}
          />
          <TheaMark size={35} mood={mood} />
          <View style={styles.flex}>
            <Text accessibilityRole="header" style={[styles.heading, { color: theme.textPrimary }]}>
              Thea
            </Text>
            <Text numberOfLines={1} style={[styles.caption, { color: theme.textSecondary }]}>
              {progressLabel}
            </Text>
          </View>
          {!isPrivacyMode ? (
            <>
              <IconButton
                icon="time-outline"
                disabled={jobBusy}
                accessibilityLabel="Chatverlauf"
                onPress={() => {
                  Keyboard.dismiss();
                  setHistory(true);
                  void model.list.refetch();
                }}
              />
              <IconButton
                icon="add"
                tone="purple"
                disabled={jobBusy}
                accessibilityLabel="Neuer Chat"
                onPress={() => select(null)}
              />
            </>
          ) : null}
        </View>
        {isPrivacyMode ? (
          <View style={[styles.privacyScreen, { paddingBottom: insets.bottom }]}>
            <Ionicons name="eye-off-outline" size={28} color={theme.purple} />
            <Text
              accessibilityRole="header"
              style={[styles.heroTitle, { color: theme.textPrimary }]}
            >
              Chat im Privatmodus verborgen
            </Text>
            <Text style={[styles.heroText, { color: theme.textSecondary }]}>
              Thea-Antworten können Beträge aus deinem Haushalt enthalten.
            </Text>
            <AssistantAction
              label="Privatmodus ausschalten"
              onPress={() => setPrivacyMode(false)}
              emphasis
            />
          </View>
        ) : (
          <>
            <FlatList
              key={currentChatId ?? "draft"}
              ref={listRef}
              data={messages}
              keyExtractor={(message) => message.id}
              renderItem={({ item }) => renderMessage(item)}
              ListEmptyComponent={renderWelcome()}
              ListHeaderComponent={
                model.chat?.summary ? (
                  <View style={[styles.notice, { backgroundColor: theme.surfaceRaised }]}>
                    <Text style={[styles.replyName, { color: theme.purple }]}>
                      Zusammenfassung des Verlaufs
                    </Text>
                    <AnswerText content={model.chat.summary.text} numbers={null} />
                  </View>
                ) : null
              }
              ListFooterComponent={
                compacting ? (
                  <View style={[styles.notice, { backgroundColor: theme.surfaceRaised }]}>
                    <Text
                      accessibilityLiveRegion="polite"
                      style={[styles.text, { color: theme.textSecondary }]}
                    >
                      Thea fasst den Chatverlauf zusammen …
                    </Text>
                    {currentChatId ? (
                      <AssistantAction
                        label="Abbrechen"
                        disabled={jobBusy || !online}
                        onPress={() =>
                          model.runAction.mutate({
                            id: currentChatId,
                            runId: compacting,
                            action: "cancel",
                          })
                        }
                      />
                    ) : null}
                  </View>
                ) : null
              }
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.conversation}
              ItemSeparatorComponent={ChatSeparator}
              scrollEventThrottle={100}
              onScroll={({ nativeEvent }) => {
                nearBottom.current =
                  nativeEvent.contentSize.height -
                    nativeEvent.layoutMeasurement.height -
                    nativeEvent.contentOffset.y <
                  96;
              }}
              onContentSizeChange={() => {
                if (nearBottom.current && messages.length > 0)
                  listRef.current?.scrollToEnd({ animated: false });
              }}
            />
            <View
              style={[
                styles.footer,
                {
                  backgroundColor: theme.chrome,
                  borderColor: theme.border,
                  paddingBottom: Math.max(insets.bottom, space.sm),
                },
              ]}
            >
              {!online ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.caption, { color: theme.textSecondary }]}
                >
                  Offline · Thea braucht eine Verbindung zum Server.
                </Text>
              ) : null}
              {off || unreachable || (availabilityError && online) ? (
                <View style={[styles.notice, { backgroundColor: theme.surfaceRaised }]}>
                  <Text style={[styles.replyName, { color: theme.textPrimary }]}>
                    {availability?.state === "disabled"
                      ? "Thea ist ausgeschaltet"
                      : unreachable
                        ? "Modellrechner nicht erreichbar"
                        : availabilityError
                          ? "Thea-Status nicht verfügbar"
                          : "Thea einrichten"}
                  </Text>
                  <Text style={[styles.caption, { color: theme.textSecondary }]}>
                    {availabilityError && !off && !unreachable
                      ? "Die Verbindung zum KI-Dienst konnte nicht geprüft werden. Dein Entwurf bleibt erhalten."
                      : availability?.message}
                  </Text>
                  <View style={styles.footerTools}>
                    <AssistantAction
                      label="KI-Einstellungen"
                      icon="settings-outline"
                      onPress={() => router.push("/mehr/ki")}
                    />
                    {unreachable || availabilityError ? (
                      <AssistantAction
                        label="Erneut prüfen"
                        disabled={!online || model.availability.isFetching}
                        onPress={() => void model.availability.refetch()}
                      />
                    ) : null}
                  </View>
                </View>
              ) : null}
              {showComposer ? (
                <>
                  {availability?.local === false ? (
                    <Text style={[styles.caption, { color: theme.textSecondary }]}>
                      Fragen und gelesene Daten verlassen das Heimnetz.
                    </Text>
                  ) : null}
                  {model.send.isError || model.runAction.isError || model.compaction.isError ? (
                    <Text
                      accessibilityRole="alert"
                      style={[styles.caption, { color: theme.warning }]}
                    >
                      {operationError}
                    </Text>
                  ) : null}
                  {currentChatId && userMessages >= 2 && !activeRunId ? (
                    <View style={styles.footerTools}>
                      <AssistantAction
                        label="Verlauf verdichten"
                        icon="layers-outline"
                        disabled={!online || jobBusy || !ready}
                        onPress={() => model.compaction.mutate(currentChatId)}
                      />
                      {model.chat?.context_meter && model.chat.context_meter.window_tokens > 0 ? (
                        <Text style={[styles.caption, { color: theme.textSecondary }]}>
                          Kontext{" "}
                          {Math.round(
                            (100 * model.chat.context_meter.input_tokens) /
                              model.chat.context_meter.window_tokens,
                          )}{" "}
                          %
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                  <DraftAttachments items={attachments.items} onRemove={attachments.remove} />
                  {attachments.notice ? (
                    <Text
                      accessibilityRole="alert"
                      style={[styles.caption, { color: theme.warning }]}
                    >
                      {attachments.notice}
                    </Text>
                  ) : null}
                  <View
                    style={[
                      styles.composer,
                      { backgroundColor: theme.surfaceRaised, borderColor: theme.borderStrong },
                    ]}
                  >
                    {canEdit ? (
                      // Anhaengen laedt ins Haushalts-DMS hoch - nur Owner und Editor.
                      <IconButton
                        icon="attach"
                        size={44}
                        accessibilityLabel="Datei anhängen"
                        disabled={
                          !online || attachments.picking || attachments.full || model.send.isPending
                        }
                        onPress={() => void attachments.pick()}
                      />
                    ) : null}
                    <TextInput
                      ref={inputRef}
                      multiline
                      value={draft}
                      editable={!model.send.isPending}
                      maxLength={12_000}
                      onChangeText={setDraft}
                      accessibilityLabel="Nachricht an Thea"
                      placeholder={
                        attachments.items.length > 0
                          ? "Frage zum Dokument (leer: Thea fasst zusammen)"
                          : "Frag Thea …"
                      }
                      placeholderTextColor={theme.textMuted}
                      style={[styles.input, { color: theme.textPrimary }]}
                    />
                    <IconButton
                      icon="arrow-up"
                      tone="purple"
                      size={44}
                      accessibilityLabel="Nachricht an Thea senden"
                      disabled={!canSend}
                      onPress={() => void send()}
                    />
                  </View>
                </>
              ) : null}
            </View>
          </>
        )}
        {history && !isPrivacyMode ? (
          <ChatHistory model={model} onClose={() => setHistory(false)} onSelect={select} />
        ) : null}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function ChatSeparator() {
  return <View style={styles.separator} />;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: {
    flexDirection: "row",
    minHeight: 64,
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  heading: { fontSize: 22, fontWeight: "800", letterSpacing: -0.45 },
  caption: { fontSize: 12, lineHeight: leading(12) },
  conversation: { padding: space.lg, paddingBottom: space.xl, flexGrow: 1 },
  separator: { height: space.lg },
  welcome: { flex: 1, gap: space.lg, paddingTop: space.lg },
  hero: { borderWidth: 1, borderRadius: radii.lg, padding: space.xl, gap: space.md },
  heroIcon: {
    alignSelf: "flex-start",
    width: 66,
    height: 66,
    borderRadius: radii.lg,
    alignItems: "center",
    justifyContent: "center",
  },
  heroTitle: {
    fontSize: 24,
    fontWeight: "800",
    lineHeight: leading(24, "tight"),
    letterSpacing: -0.5,
  },
  heroText: { fontSize: 14, lineHeight: leading(14) },
  starters: { gap: space.sm },
  inline: { flexDirection: "row", alignItems: "center", gap: space.sm },
  notice: { gap: space.sm, padding: space.md, borderRadius: radii.md, marginBottom: space.xs },
  questionGroup: { alignSelf: "flex-end", alignItems: "flex-end", maxWidth: "88%", gap: space.xs },
  question: {
    borderRadius: radii.lg,
    borderBottomRightRadius: radii.xs,
    padding: space.md,
    maxWidth: "100%",
    alignSelf: "flex-end",
  },
  reply: {
    borderWidth: 1,
    borderRadius: radii.lg,
    borderTopLeftRadius: radii.xs,
    padding: space.md,
    gap: space.md,
  },
  text: { fontSize: 15, lineHeight: leading(15) },
  replyName: { fontSize: 14, fontWeight: "700" },
  footer: {
    gap: space.xs,
    paddingTop: space.sm,
    paddingHorizontal: space.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerTools: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: space.sm,
    borderRadius: radii.lg,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
  },
  input: {
    flex: 1,
    minHeight: 46,
    maxHeight: 128,
    paddingHorizontal: space.sm,
    paddingVertical: space.md,
    fontSize: 15,
    lineHeight: leading(15),
    textAlignVertical: "center",
  },
  privacyScreen: { flex: 1, justifyContent: "center", gap: space.lg, padding: space.xxl },
});
