import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { Pressable, StyleSheet, Text } from "react-native";
import { MIN_TOUCH, radii, space, typeScale, useTheme } from "../theme";
import { TheaMark } from "./TheaMark";

type Props = {
  entityType: "transaction" | "document";
  entityId: string;
};

export function DetailTheaLink({ entityType, entityId }: Props) {
  const router = useRouter();
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={
        entityType === "document"
          ? "Thea zu diesem Dokument fragen"
          : "Thea zu dieser Buchung fragen"
      }
      onPress={() => router.push({ pathname: "/assistent", params: { entityType, entityId } })}
      style={({ pressed }) => [
        styles.link,
        { backgroundColor: theme.purpleMuted, opacity: pressed ? 0.7 : 1 },
      ]}
    >
      <TheaMark size={24} />
      <Text style={[styles.label, { color: theme.purple }]}>Thea fragen</Text>
      <Ionicons name="chevron-forward" size={16} color={theme.purple} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  link: {
    minHeight: MIN_TOUCH,
    borderRadius: radii.md,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  label: { flex: 1, fontSize: typeScale.base, fontWeight: "700" },
});
