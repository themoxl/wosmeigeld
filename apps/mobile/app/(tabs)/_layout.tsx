import { Tabs } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import {
  Platform,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ColorValue,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { radii, space, typeScale, useTheme } from "../../src/theme";

type TabIconName = React.ComponentProps<typeof Ionicons>["name"];

function TabIcon({
  name,
  nameActive,
  color,
  focused,
}: {
  name: TabIconName;
  nameActive: TabIconName;
  color: ColorValue;
  focused: boolean;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.icon, { backgroundColor: focused ? theme.primaryMuted : "transparent" }]}>
      <Ionicons name={focused ? nameActive : name} color={color} size={21} />
    </View>
  );
}

export default function TabLayout() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { fontScale, width } = useWindowDimensions();
  const tabBarWidth = width - 2 * Math.max(insets.left, insets.right);
  const labelFontSize = tabBarWidth <= 344 ? typeScale.nano : typeScale.micro;
  const labelScaleLimit = tabBarWidth <= 390 ? 1.2 : 1.5;
  const labelSpace = Math.max(0, (Math.min(fontScale, labelScaleLimit) - 1) * 20);

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarLabelPosition: "below-icon",
        tabBarStyle: {
          backgroundColor: theme.chrome,
          borderTopColor: theme.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          height: 64 + labelSpace + insets.bottom,
          paddingTop: space.sm,
          paddingBottom: insets.bottom || space.sm,
          elevation: 0,
        },
        tabBarLabel: ({ children, color }) => (
          <Text
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.65}
            maxFontSizeMultiplier={labelScaleLimit}
            style={[styles.label, { color, fontSize: labelFontSize }]}
          >
            {children}
          </Text>
        ),
        tabBarActiveTintColor: theme.primary,
        tabBarInactiveTintColor: theme.textSecondary,
        tabBarHideOnKeyboard: Platform.OS === "android",
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: "Heute",
          tabBarIcon: ({ color, focused }) => (
            <TabIcon name="home-outline" nameActive="home" color={color} focused={focused} />
          ),
        }}
      />
      <Tabs.Screen
        name="berichte"
        options={{
          title: "Berichte",
          tabBarIcon: ({ color, focused }) => (
            <TabIcon
              name="stats-chart-outline"
              nameActive="stats-chart"
              color={color}
              focused={focused}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="budget"
        options={{
          title: "Budget",
          tabBarIcon: ({ color, focused }) => (
            <TabIcon name="disc-outline" nameActive="disc" color={color} focused={focused} />
          ),
        }}
      />
      <Tabs.Screen
        name="vertraege"
        options={{
          title: "Verträge",
          tabBarIcon: ({ color, focused }) => (
            <TabIcon
              name="document-text-outline"
              nameActive="document-text"
              color={color}
              focused={focused}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="dokumente"
        options={{
          title: "DMS",
          tabBarAccessibilityLabel: "Dokumente (DMS)",
          tabBarIcon: ({ color, focused }) => (
            <TabIcon name="folder-outline" nameActive="folder" color={color} focused={focused} />
          ),
        }}
      />
      <Tabs.Screen
        name="mehr"
        options={{
          title: "Mehr",
          tabBarIcon: ({ color, focused }) => (
            <TabIcon
              name="ellipsis-horizontal-circle-outline"
              nameActive="ellipsis-horizontal-circle"
              color={color}
              focused={focused}
            />
          ),
        }}
      />
      {/* Deep Links und Filterziele nutzen weiterhin /buchungen. */}
      <Tabs.Screen name="buchungen" options={{ href: null, title: "Buchungen" }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  label: {
    fontWeight: "700",
    textAlign: "center",
  },
  icon: {
    width: 46,
    height: 28,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center",
  },
});
