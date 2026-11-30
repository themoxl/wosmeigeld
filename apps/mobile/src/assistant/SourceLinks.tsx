import { useRouter } from "expo-router";
import { StyleSheet, View } from "react-native";
import { space } from "../theme";
import { nativeLinks } from "./navigation";
import type { Message } from "./api";
import { AssistantAction } from "./AssistantAction";

export function SourceLinks({ links }: { links: Message["links"] }) {
  const router = useRouter();
  const sources = nativeLinks(links);
  if (!sources.length) return null;
  return (
    <View style={styles.sources}>
      {sources.map(({ href, label }) => (
        <AssistantAction
          key={JSON.stringify(href)}
          label={label}
          icon="link-outline"
          onPress={() => router.push(href)}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  sources: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
});
