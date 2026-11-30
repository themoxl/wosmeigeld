import type { PropsWithChildren } from "react";
import { StyleSheet } from "react-native";
import { SafeAreaView, type Edge } from "react-native-safe-area-context";
import { useTheme } from "../theme";

type Props = PropsWithChildren<{
  /**
   * Die native Kopfzeile deckt den oberen Rand ab. Der untere Rand bleibt
   * für die Android-Systemnavigation und den iOS-Home-Indikator frei.
   *
   * Tabs ohne native Kopfzeile verwenden SCREEN_EDGES_WITH_TOP. Dort
   * berücksichtigt die Tableiste den unteren Rand.
   */
  edges?: readonly Edge[];
}>;

const DEFAULT_EDGES: readonly Edge[] = ["bottom", "left", "right"];

/** Fuer Bildschirme ohne native Kopfzeile (Tab-Wurzeln). */
export const SCREEN_EDGES_WITH_TOP: readonly Edge[] = ["top", "left", "right"];

/** Themed Grundcontainer fuer Screens: respektiert Safe-Area und Hell-/Dunkelmodus. */
export function ScreenContainer({ children, edges = DEFAULT_EDGES }: Props) {
  const theme = useTheme();

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.background }]} edges={edges}>
      {children}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
