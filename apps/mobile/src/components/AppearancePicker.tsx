import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  MIN_TOUCH,
  darkTheme,
  leading,
  lightTheme,
  radii,
  space,
  typeScale,
  useTheme,
  useThemeMode,
  type MobileThemeTokens,
  type ThemeMode,
} from "../theme";
import { themeDesigns, type ThemeDesign } from "../theme/designs";
import { SheetModal } from "./SheetModal";
import { DataRow } from "./ui/DataRow";

type AppearanceOption = {
  mode: ThemeMode;
  name: string;
  description: string;
  palette: MobileThemeTokens;
  secondary: string;
};

const standardOptions: readonly AppearanceOption[] = [
  {
    mode: "system",
    name: "System",
    description: "Folgt der Geräteeinstellung",
    palette: lightTheme,
    secondary: darkTheme.background,
  },
  {
    mode: "light",
    name: "Hell",
    description: "Die helle Standardpalette der App",
    palette: lightTheme,
    secondary: lightTheme.highlight,
  },
  {
    mode: "dark",
    name: "Dunkel",
    description: "Die dunkle Standardpalette der App",
    palette: darkTheme,
    secondary: darkTheme.highlight,
  },
];

const groups: readonly ThemeDesign["group"][] = [
  "Kosmos",
  "Helle Designs",
  "Dunkle Designs",
  "Grüntöne",
];

export function AppearancePicker() {
  const theme = useTheme();
  const { mode, setMode } = useThemeMode();
  const [open, setOpen] = useState(false);
  const current =
    standardOptions.find((option) => option.mode === mode) ??
    themeDesigns.find((design) => design.mode === mode) ??
    standardOptions[0]!;

  function pick(next: ThemeMode) {
    setMode(next);
    setOpen(false);
  }

  return (
    <>
      <DataRow
        title="Farbschema"
        subtitle={current.name}
        accessibilityLabel={`Farbschema, aktuell ${current.name}`}
        leading={<PaletteSample option={current} />}
        onPress={() => setOpen(true)}
        showChevron
        divider={false}
      />
      <SheetModal title="Farbschema" size="full" visible={open} onClose={() => setOpen(false)}>
        <ScrollView keyboardShouldPersistTaps="handled">
          <View accessibilityRole="radiogroup" accessibilityLabel="Farbschema" style={styles.list}>
            <View>
              {standardOptions.map((option) => (
                <AppearanceRow
                  key={option.mode}
                  option={option}
                  checked={mode === option.mode}
                  onPick={pick}
                />
              ))}
            </View>
            {groups.map((group) => (
              <View key={group}>
                <Text accessibilityRole="header" style={[styles.group, { color: theme.textMuted }]}>
                  {group}
                </Text>
                {themeDesigns
                  .filter((design) => design.group === group)
                  .map((design) => (
                    <AppearanceRow
                      key={design.mode}
                      option={design}
                      checked={mode === design.mode}
                      onPick={pick}
                    />
                  ))}
              </View>
            ))}
          </View>
        </ScrollView>
      </SheetModal>
    </>
  );
}

function AppearanceRow({
  option,
  checked,
  onPick,
}: {
  option: AppearanceOption;
  checked: boolean;
  onPick: (mode: ThemeMode) => void;
}) {
  const theme = useTheme();

  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked }}
      accessibilityLabel={option.name}
      accessibilityHint={option.description}
      onPress={() => onPick(option.mode)}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: pressed
            ? theme.surfaceHover
            : checked
              ? theme.primaryMuted
              : theme.chrome,
        },
      ]}
    >
      <PaletteSample option={option} />
      <View style={styles.copy}>
        <Text style={[styles.name, { color: theme.textPrimary }]}>{option.name}</Text>
        <Text style={[styles.description, { color: theme.textSecondary }]}>
          {option.description}
        </Text>
      </View>
      {checked ? <Ionicons name="checkmark" size={21} color={theme.primary} /> : null}
    </Pressable>
  );
}

function PaletteSample({ option }: { option: AppearanceOption }) {
  const theme = useTheme();
  const { palette, secondary } = option;

  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.sample,
        { backgroundColor: palette.background, borderColor: theme.borderStrong },
      ]}
    >
      <View style={[styles.sampleHeader, { backgroundColor: palette.chrome }]} />
      <View style={styles.sampleBody}>
        <View style={[styles.samplePanel, { backgroundColor: palette.surface }]} />
        <View style={styles.sampleDots}>
          <View style={[styles.dot, { backgroundColor: palette.primary }]} />
          <View style={[styles.dot, { backgroundColor: secondary }]} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  list: {
    paddingHorizontal: space.lg,
    paddingBottom: space.lg,
    gap: space.lg,
  },
  group: {
    paddingHorizontal: space.sm,
    marginBottom: space.xs,
    fontSize: typeScale.caption,
    fontWeight: "700",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: MIN_TOUCH,
    gap: space.md,
    paddingHorizontal: space.sm,
    paddingVertical: space.sm,
    borderRadius: radii.md,
  },
  copy: { flex: 1, gap: space.hair },
  name: { fontSize: typeScale.base, fontWeight: "700" },
  description: { fontSize: typeScale.caption, lineHeight: leading(typeScale.caption) },
  sample: {
    width: 49,
    height: 34,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.sm,
    overflow: "hidden",
  },
  sampleHeader: { height: 8 },
  sampleBody: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.xs,
  },
  samplePanel: { width: 18, height: 13, borderRadius: 3 },
  sampleDots: { flexDirection: "row", alignItems: "center", gap: 3 },
  dot: { width: 7, height: 7, borderRadius: 4 },
});
