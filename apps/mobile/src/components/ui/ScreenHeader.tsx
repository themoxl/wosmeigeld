import type { ReactNode } from "react";
import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { fontFamily, letterSpacingLabel, space, typeScale, useTheme } from "../../theme";

type Props = {
  title: string;
  /** Kleine Zeile ueber dem Titel, z. B. "SAMSTAG, 15. AUGUST". */
  eyebrow?: string;
  /** Erklaerung unter dem Titel. */
  subtitle?: string;
  /** Symbolknoepfe rechts. */
  actions?: ReactNode;
};

/**
 * Bildschirm-Kopfzeile, die bei engen Platzverhältnissen die Aktionen unter
 * Titel und Datum stellt.
 */
export function ScreenHeader({ title, eyebrow, subtitle, actions }: Props) {
  const theme = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const stackActions = Boolean(actions) && (width < 350 || fontScale > 1.2);

  return (
    <View style={[styles.row, stackActions && styles.stacked]}>
      <View style={[styles.textColumn, !stackActions && styles.grow]}>
        {eyebrow ? (
          <Text style={[styles.eyebrow, { color: theme.textSecondary }]}>
            {eyebrow.toUpperCase()}
          </Text>
        ) : null}
        <Text accessibilityRole="header" style={[styles.title, { color: theme.textPrimary }]}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>{subtitle}</Text>
        ) : null}
      </View>
      {actions ? <View style={styles.actions}>{actions}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingTop: space.lg,
    paddingBottom: space.xs,
  },
  stacked: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  textColumn: {
    gap: space.hair,
  },
  grow: { flex: 1 },
  eyebrow: {
    fontFamily: fontFamily.mono,
    fontSize: typeScale.micro,
    fontWeight: "500",
    letterSpacing: letterSpacingLabel,
  },
  title: {
    fontSize: 26,
    fontWeight: "700",
    letterSpacing: -0.7,
  },
  subtitle: {
    fontSize: typeScale.caption,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.xs,
  },
});
