import { Ionicons } from "@expo/vector-icons";
import type { ComponentProps } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { MIN_TOUCH, radii, space, useTheme } from "../theme";

export function AssistantAction({
  label,
  icon,
  onPress,
  emphasis = false,
  disabled = false,
}: {
  label: string;
  icon?: ComponentProps<typeof Ionicons>["name"];
  onPress: () => void;
  emphasis?: boolean;
  disabled?: boolean;
}) {
  const theme = useTheme();
  const color = emphasis ? theme.purple : theme.textSecondary;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        {
          backgroundColor: emphasis ? theme.purpleMuted : theme.surface,
          borderColor: emphasis ? theme.purpleMuted : theme.borderStrong,
          opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
        },
      ]}
    >
      {icon ? <Ionicons name={icon} color={color} size={16} /> : null}
      <Text style={[styles.label, { color }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  action: {
    alignItems: "center",
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignSelf: "flex-start",
    minHeight: MIN_TOUCH,
    maxWidth: "100%",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  label: { fontSize: 14, fontWeight: "600", flexShrink: 1 },
});
