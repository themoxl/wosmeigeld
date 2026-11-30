import type { PropsWithChildren } from "react";
import {
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { fontFamily, radii, space, typeScale, useTheme } from "../theme";
import { ScreenContainer } from "./ScreenContainer";

type Props = PropsWithChildren<{ title: string; subtitle?: string }>;
const SAFE_EDGES = ["top", "bottom", "left", "right"] as const;

export function EntryScreen({ title, subtitle, children }: Props) {
  const theme = useTheme();

  return (
    <ScreenContainer edges={SAFE_EDGES}>
      <KeyboardAvoidingView
        style={styles.screen}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.content}>
            <View style={styles.header}>
              <View style={styles.brand}>
                <Image
                  source={require("../../assets/images/icon.png")}
                  style={styles.mark}
                  accessible={false}
                />
                <Text style={[styles.wordmark, { color: theme.positive }]}>Finanzplaner</Text>
              </View>
              <Text accessibilityRole="header" style={[styles.title, { color: theme.textPrimary }]}>
                {title}
              </Text>
              {subtitle ? (
                <Text style={[styles.subtitle, { color: theme.textSecondary }]}>{subtitle}</Text>
              ) : null}
            </View>
            {children}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  scroll: {
    flexGrow: 1,
    justifyContent: "center",
    padding: space.lg,
    paddingVertical: space.xxxl,
  },
  content: {
    width: "100%",
    maxWidth: 440,
    alignSelf: "center",
    gap: space.xl,
  },
  header: { gap: space.sm },
  brand: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    marginBottom: space.md,
  },
  mark: {
    width: 52,
    height: 52,
    borderRadius: radii.md,
    backgroundColor: "#100E20",
  },
  wordmark: {
    fontFamily: fontFamily.mono,
    fontSize: typeScale.caption,
    fontWeight: "700",
    letterSpacing: 1.15,
    textTransform: "uppercase",
    flexShrink: 1,
  },
  title: {
    fontSize: typeScale.hero,
    fontWeight: "700",
    letterSpacing: -1,
  },
  subtitle: { fontSize: typeScale.base, lineHeight: 21 },
});
