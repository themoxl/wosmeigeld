import { ActivityIndicator, Pressable, StyleSheet, Text } from "react-native";
import { MIN_TOUCH, radii, space, typeScale, useTheme } from "../theme";

type Variant = "primary" | "secondary" | "danger";

type Props = {
  label: string;
  onPress: () => void;
  loading?: boolean;
  disabled?: boolean;
  variant?: Variant;
  /** Kompakte Aktion innerhalb einer Karte. */
  size?: "default" | "compact";
};

/** Aktions-Button mit Ladezustand. */
export function PrimaryButton({
  label,
  onPress,
  loading = false,
  disabled = false,
  variant = "primary",
  size = "default",
}: Props) {
  const theme = useTheme();
  const isDisabled = disabled || loading;

  const compact = size === "compact";
  const secondary = variant === "secondary";
  const textColor = secondary ? theme.textPrimary : theme.onAccent;
  const fill = {
    primary: theme.primaryDeep,
    secondary: theme.surfaceRaised,
    danger: theme.warningDeep,
  }[variant];

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        compact && styles.buttonCompact,
        {
          backgroundColor: fill,
          borderColor: secondary ? theme.borderStrong : fill,
          opacity: isDisabled ? 0.5 : pressed ? 0.82 : 1,
        },
      ]}
    >
      {loading ? (
        <ActivityIndicator color={textColor} />
      ) : (
        <Text style={[styles.label, compact && styles.labelCompact, { color: textColor }]}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: 48,
    borderWidth: 1,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    overflow: "hidden",
  },
  buttonCompact: {
    minHeight: MIN_TOUCH,
    paddingHorizontal: space.md,
  },
  label: {
    fontSize: typeScale.base,
    fontWeight: "700",
    textAlign: "center",
  },
  labelCompact: {
    fontSize: typeScale.caption,
  },
});
