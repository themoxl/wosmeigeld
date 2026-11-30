import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import {
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { radii, space, typeScale, useTheme } from "../theme";
import { displayedDocumentBox, type ExtractionField } from "../utils/documentEvidence";
import { InlineQueryState } from "./InlineQueryState";
import { IconButton } from "./ui";

type Props = {
  uri: string;
  page: number;
  rotation: number;
  field: ExtractionField | null;
};

export function DocumentPagePreview({ uri, page, rotation, field }: Props) {
  const theme = useTheme();
  const [frame, setFrame] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { width } = useWindowDimensions();
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);

  if (failed) {
    return (
      <InlineQueryState
        status="error"
        title="Seitenbild konnte nicht angezeigt werden"
        onRetry={() => {
          setAttempt((current) => current + 1);
          setFailed(false);
        }}
      />
    );
  }

  const location = field?.location;
  const label = field ? `Fundstelle: ${field.label}` : null;
  const box = frame && location?.box ? displayedDocumentBox(location.box, rotation) : null;
  const highlight = box ? (
    <View
      pointerEvents="none"
      style={[
        styles.highlight,
        {
          left: `${box[0] * 100}%`,
          top: `${box[1] * 100}%`,
          width: `${(box[2] - box[0]) * 100}%`,
          height: `${(box[3] - box[1]) * 100}%`,
          borderColor: theme.purpleStrong,
          borderStyle: location?.approximate ? "dashed" : "solid",
        },
      ]}
    />
  ) : null;

  function sheet(fixedWidth?: number) {
    return (
      <View
        style={[
          styles.frame,
          {
            width: fixedWidth ?? "100%",
            aspectRatio: frame ?? 0.8,
            backgroundColor: theme.surfaceRaised,
          },
        ]}
      >
        <Image
          key={attempt}
          source={{ uri }}
          resizeMode="contain"
          fadeDuration={0}
          accessibilityLabel={`Originalansicht, Seite ${page}`}
          onLoad={({ nativeEvent: { source } }) => {
            if (source?.width > 0 && source?.height > 0) setFrame(source.width / source.height);
          }}
          onError={() => {
            setExpanded(false);
            setFailed(true);
          }}
          style={StyleSheet.absoluteFill}
        />
        {highlight}
      </View>
    );
  }

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Seite ${page} vergrößern`}
        onPress={() => {
          setZoom(1);
          setExpanded(true);
        }}
        style={({ pressed }) => pressed && styles.pressed}
      >
        {sheet()}
        {frame ? (
          <View
            style={[
              styles.expandHint,
              { backgroundColor: theme.chrome, borderColor: theme.border },
            ]}
          >
            <Ionicons name="expand-outline" color={theme.textPrimary} size={16} />
            <Text style={[styles.expandLabel, { color: theme.textPrimary }]}>Vergrößern</Text>
          </View>
        ) : null}
      </Pressable>
      {label ? (
        <Text accessibilityLiveRegion="polite" style={[styles.caption, { color: theme.purple }]}>
          {label}
          {location?.approximate ? " · ungefähre Markierung" : ""}
        </Text>
      ) : null}
      {expanded ? (
        <Modal visible animationType="fade" onRequestClose={() => setExpanded(false)}>
          <SafeAreaView style={[styles.modal, { backgroundColor: theme.background }]}>
            <View accessibilityViewIsModal style={styles.modal}>
              <View
                style={[
                  styles.toolbar,
                  { borderColor: theme.border, backgroundColor: theme.chrome },
                ]}
              >
                <Text
                  accessibilityRole="header"
                  style={[styles.heading, { color: theme.textPrimary }]}
                >
                  Seite {page}
                </Text>
                <View style={styles.zoomControls}>
                  <IconButton
                    icon="remove"
                    accessibilityLabel="Verkleinern"
                    size={44}
                    disabled={zoom <= 1}
                    onPress={() => setZoom(zoom - 0.5)}
                  />
                  <Text
                    accessibilityLiveRegion="polite"
                    style={[styles.caption, { color: theme.textSecondary }]}
                  >
                    {Math.round(zoom * 100)} %
                  </Text>
                  <IconButton
                    icon="add"
                    accessibilityLabel="Vergrößern"
                    size={44}
                    disabled={zoom >= 2.5}
                    onPress={() => setZoom(zoom + 0.5)}
                  />
                  <IconButton
                    icon="close"
                    accessibilityLabel="Seitenbild schließen"
                    size={44}
                    onPress={() => setExpanded(false)}
                  />
                </View>
              </View>
              <ScrollView nestedScrollEnabled contentContainerStyle={styles.expandedSheet}>
                <ScrollView horizontal nestedScrollEnabled scrollEnabled={zoom > 1}>
                  {sheet(Math.max(200, width - space.lg * 2) * zoom)}
                </ScrollView>
              </ScrollView>
            </View>
          </SafeAreaView>
        </Modal>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  frame: { overflow: "hidden", borderRadius: radii.sm },
  highlight: { position: "absolute", borderWidth: 2 },
  caption: { fontSize: typeScale.caption, paddingTop: space.xs },
  modal: { flex: 1 },
  toolbar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    padding: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  heading: { fontSize: typeScale.base, fontWeight: "700" },
  zoomControls: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs },
  expandedSheet: { padding: space.lg },
  pressed: { opacity: 0.8 },
  expandHint: {
    position: "absolute",
    bottom: space.sm,
    right: space.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
  },
  expandLabel: { fontSize: typeScale.caption, fontWeight: "600" },
});
