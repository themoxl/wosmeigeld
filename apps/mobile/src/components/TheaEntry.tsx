import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { StyleSheet, Text, View } from "react-native";
import { MIN_TOUCH, space, typeScale, useTheme } from "../theme";
import { TheaMark } from "./TheaMark";
import { Card } from "./ui";

export function TheaEntry() {
  const theme = useTheme();
  const router = useRouter();

  return (
    <Card
      padding={space.sm}
      style={[styles.card, { backgroundColor: theme.purpleMuted }]}
      accessibilityRole="link"
      accessibilityLabel="Thea öffnen"
      onPress={() => router.push("/assistent")}
    >
      <TheaMark size={36} />
      <View style={styles.copy}>
        <Text style={[styles.title, { color: theme.purple }]}>Frag Thea</Text>
        <Text style={[styles.caption, { color: theme.textSecondary }]}>
          Fragen zu deinen Haushaltsdaten
        </Text>
      </View>
      <Ionicons name="arrow-forward" size={18} color={theme.purple} />
    </Card>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: MIN_TOUCH,
    gap: space.sm,
    marginHorizontal: space.lg,
    paddingRight: space.lg,
  },
  copy: {
    flex: 1,
    paddingVertical: space.xs,
    gap: space.hair,
  },
  title: {
    fontSize: typeScale.base,
    fontWeight: "700",
  },
  caption: {
    fontSize: typeScale.caption,
  },
});
