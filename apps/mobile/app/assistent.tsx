import { useLocalSearchParams } from "expo-router";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useAuth } from "../src/auth/AuthProvider";
import { AssistantScreen } from "../src/assistant/AssistantScreen";
import { contextualQuestion } from "../src/assistant/navigation";
import { useHousehold } from "../src/household/HouseholdProvider";
import { useTheme } from "../src/theme";

export default function TheaRoute() {
  const { entityType, entityId } = useLocalSearchParams();
  const { accessToken, session } = useAuth();
  const { selectedHousehold, selectedHouseholdId } = useHousehold();
  const theme = useTheme();
  if (!accessToken || !session?.user.id || !selectedHouseholdId) {
    return (
      <View style={[styles.loading, { backgroundColor: theme.background }]}>
        <ActivityIndicator color={theme.purple} accessibilityLabel="Thea wird geladen" />
      </View>
    );
  }
  const draft = contextualQuestion(entityType, entityId);
  return (
    <AssistantScreen
      key={`${session.user.id}:${selectedHouseholdId}:${draft}`}
      scope={{ accessToken, userId: session.user.id, householdId: selectedHouseholdId }}
      canEdit={selectedHousehold?.role === "owner" || selectedHousehold?.role === "editor"}
      initialDraft={draft}
    />
  );
}

const styles = StyleSheet.create({
  loading: { flex: 1, alignItems: "center", justifyContent: "center" },
});
