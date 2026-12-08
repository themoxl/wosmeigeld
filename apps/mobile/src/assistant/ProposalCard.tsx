import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import { ApiError } from "../api/client";
import { leading, radii, space, useTheme } from "../theme";
import { updateProposal, type Proposal } from "./api";
import { AssistantAction } from "./AssistantAction";
import { SourceLinks } from "./SourceLinks";
import { proposalOperation, webOnlyProposalLabel } from "./proposals";
import type { AssistantScope } from "./useAssistantChat";

export function ProposalCard({
  proposal,
  runId,
  chatId,
  scope,
  canEdit,
}: {
  proposal: Proposal;
  runId: string;
  chatId: string;
  scope: AssistantScope;
  canEdit: boolean;
}) {
  const client = useQueryClient();
  const theme = useTheme();
  const operation = proposalOperation(proposal);
  const webOnly = webOnlyProposalLabel(proposal.kind);
  const [note, setNote] = useState<string | null>(null);
  const lock = useRef(false);
  const appliedKey = ["thea", scope.userId, scope.householdId, "applied", runId, proposal.id];
  const applied = client.getQueryData<boolean>(appliedKey) === true;
  const mutation = useMutation({
    networkMode: "always",
    mutationFn: async (state: "accepted" | "dismissed") => {
      if (state === "accepted" && !client.getQueryData(appliedKey)) {
        if (!canEdit || !operation) throw new Error("Die Änderung kann nicht übernommen werden.");
        const result = await operation.apply(scope);
        if (typeof result === "string") setNote(result);
        // Bei erfolgreicher Änderung und fehlgeschlagener Statusmeldung den
        // nächsten Versuch auf die Statusmeldung beschränken, auch nach Navigation.
        client.setQueryData(appliedKey, true);
        void client.invalidateQueries({
          predicate: ({ queryKey }) =>
            typeof queryKey[0] === "string" &&
            operation.cacheRoots.includes(queryKey[0]) &&
            queryKey.includes(scope.householdId),
        });
      }
      await updateProposal(scope, runId, proposal.id, state);
      client.removeQueries({ queryKey: appliedKey, exact: true });
    },
    onSettled: async () => {
      await client.invalidateQueries({
        queryKey: ["thea", scope.userId, scope.householdId, "chat", chatId],
      });
      lock.current = false;
    },
  });

  function decide(state: "accepted" | "dismissed") {
    if (lock.current) return;
    lock.current = true;
    mutation.mutate(state);
  }

  function confirm() {
    if (applied) {
      decide("accepted");
      return;
    }
    Alert.alert(proposal.title, proposal.explanation || "Diese Änderung im Haushalt speichern?", [
      { text: "Abbrechen", style: "cancel" },
      { text: operation?.label ?? "Übernehmen", onPress: () => decide("accepted") },
    ]);
  }

  const open = proposal.state === "open";
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: open ? theme.purpleMuted : theme.surface,
          borderColor: open ? theme.purple : theme.border,
          borderStyle: open ? "dashed" : "solid",
        },
      ]}
    >
      <Text style={[styles.meta, { color: theme.purple }]}>
        {open ? "Vorschlag von Thea" : proposal.state === "accepted" ? "Übernommen" : "Verworfen"}
      </Text>
      <Text selectable style={[styles.title, { color: theme.textPrimary }]}>
        {proposal.title}
      </Text>
      {proposal.explanation ? (
        <Text selectable style={[styles.text, { color: theme.textSecondary }]}>
          {proposal.explanation}
        </Text>
      ) : null}
      <SourceLinks links={proposal.links} />
      {open ? (
        <>
          {!canEdit || !operation ? (
            <Text style={[styles.text, { color: theme.textSecondary }]}>
              {!canEdit
                ? "Deine Rolle erlaubt hier nur Lesen."
                : webOnly
                  ? `„${webOnly}“ bitte in der Web-App bestätigen.`
                  : "Für diese Änderung nutze die zugehörige Detailansicht oder die Webversion."}
            </Text>
          ) : null}
          <View style={styles.actions}>
            {applied || (canEdit && operation) ? (
              <AssistantAction
                label={applied ? "Als übernommen festhalten" : "Übernehmen"}
                icon="checkmark"
                emphasis
                disabled={mutation.isPending}
                onPress={confirm}
              />
            ) : null}
            {!applied ? (
              <AssistantAction
                label="Verwerfen"
                icon="close"
                disabled={mutation.isPending}
                onPress={() => decide("dismissed")}
              />
            ) : null}
          </View>
        </>
      ) : null}
      {note ? <Text style={[styles.text, { color: theme.textSecondary }]}>{note}</Text> : null}
      {mutation.isError ? (
        <Text accessibilityRole="alert" style={[styles.text, { color: theme.warning }]}>
          {applied
            ? "Die Änderung ist gespeichert. Der Kartenstatus konnte nicht festgehalten werden."
            : mutation.error instanceof ApiError && mutation.error.status === 409
              ? "Der Stand hat sich geändert. Prüfe bitte die Detailansicht."
              : "Der Vorschlag konnte nicht gespeichert werden. Prüfe bitte die Verbindung und deine Berechtigungen."}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: radii.md, padding: space.md, gap: space.sm },
  meta: { fontSize: 12, fontWeight: "700" },
  title: { fontSize: 15, fontWeight: "700" },
  text: { fontSize: 14, lineHeight: leading(14) },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
});
