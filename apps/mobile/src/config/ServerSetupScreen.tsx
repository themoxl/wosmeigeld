import { useState } from "react";
import { StyleSheet, Text } from "react-native";
import { HAS_CLOUD_PRESET } from "../api/config";
import { discoverServerConfig } from "../api/discovery";
import { EntryScreen } from "../components/EntryScreen";
import { PrimaryButton } from "../components/PrimaryButton";
import { TextField } from "../components/TextField";
import { Card } from "../components/ui";
import { space, typeScale, useTheme } from "../theme";
import { useServerConfig } from "./ServerConfigProvider";

// Discovery-Timeout: eine NAS im eigenen Netz antwortet ueblicherweise sehr
// schnell; 8s deckt einen kurzzeitig aufwachenden Server (Standby) ab, ohne
// bei einer wirklich falschen Adresse ewig zu haengen.
const DISCOVERY_TIMEOUT_MS = 8000;

/** Gate vor der eigentlichen App (siehe app/_layout.tsx, ServerGate): kein
 * eigener Router-Screen, weil er noch vor Auth/Haushalt entscheidet, WELCHEN
 * Server die App ueberhaupt anspricht. */
export function ServerSetupScreen() {
  const theme = useTheme();
  const serverConfig = useServerConfig();

  const [cloudLoading, setCloudLoading] = useState(false);
  const [serverUrl, setServerUrl] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleCloud() {
    setError(null);
    setCloudLoading(true);
    try {
      await serverConfig.useCloudPreset();
    } catch {
      setError("Die Serverauswahl konnte nicht gespeichert werden. Versuche es erneut.");
    } finally {
      setCloudLoading(false);
    }
  }

  async function handleConnect() {
    const trimmed = serverUrl.trim();
    if (!/^https?:\/\/.+/i.test(trimmed)) {
      setError("Bitte eine vollständige Adresse eingeben, z. B. http://192.168.0.10:8882");
      return;
    }

    setError(null);
    setConnecting(true);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);

    try {
      const discovery = await discoverServerConfig(trimmed, controller.signal);
      await serverConfig.useSelfHosted(trimmed, discovery);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Verbindung fehlgeschlagen.");
    } finally {
      clearTimeout(timeout);
      setConnecting(false);
    }
  }

  const showInsecureWarning = /^http:\/\//i.test(serverUrl.trim());

  return (
    <EntryScreen
      title="Server verbinden"
      subtitle={
        HAS_CLOUD_PRESET
          ? "Wähle die Finanzplaner Cloud oder verbinde deinen eigenen Server."
          : "Gib die Adresse deiner Finanzplaner-Installation ein."
      }
    >
      {error ? (
        <Card tone="warning" density="compact">
          <Text style={[styles.warning, { color: theme.warning }]} accessibilityRole="alert">
            {error}
          </Text>
        </Card>
      ) : null}
      {HAS_CLOUD_PRESET ? (
        <PrimaryButton
          label="Finanzplaner Cloud"
          onPress={() => void handleCloud()}
          loading={cloudLoading}
          disabled={connecting}
        />
      ) : null}

      <Card style={styles.section}>
        {HAS_CLOUD_PRESET ? (
          <Text
            accessibilityRole="header"
            style={[styles.sectionTitle, { color: theme.textPrimary }]}
          >
            Eigener Server
          </Text>
        ) : null}
        <TextField
          label="Serveradresse"
          value={serverUrl}
          onChangeText={setServerUrl}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          placeholder="http://192.168.0.10:8882"
          testID="server-setup-url"
          editable={!connecting && !cloudLoading}
        />
        {showInsecureWarning ? (
          <Text style={[styles.warning, { color: theme.highlight }]}>
            HTTP ist unverschlüsselt. Verwende diese Adresse nur im eigenen Netzwerk.
          </Text>
        ) : null}
        <PrimaryButton
          label="Verbinden"
          onPress={() => void handleConnect()}
          loading={connecting}
          disabled={cloudLoading}
          variant={HAS_CLOUD_PRESET ? "secondary" : "primary"}
        />
      </Card>
    </EntryScreen>
  );
}

const styles = StyleSheet.create({
  section: {
    gap: space.lg,
  },
  sectionTitle: {
    fontSize: typeScale.medium,
    fontWeight: "700",
  },
  warning: {
    fontSize: typeScale.body,
  },
});
