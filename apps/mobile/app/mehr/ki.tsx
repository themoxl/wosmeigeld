import type { components } from "@finanzplaner/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Stack, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { ApiError, authorizedFetch } from "../../src/api/client";
import { getAvailability } from "../../src/assistant/api";
import { useAuth } from "../../src/auth/AuthProvider";
import { InlineQueryState } from "../../src/components/InlineQueryState";
import { PrimaryButton } from "../../src/components/PrimaryButton";
import { ScreenContainer } from "../../src/components/ScreenContainer";
import { SegmentedControl } from "../../src/components/SegmentedControl";
import { TextField } from "../../src/components/TextField";
import { Badge, Card, CardLabel, DataRow } from "../../src/components/ui";
import { useHousehold } from "../../src/household/HouseholdProvider";
import { leading, space, typeScale, useTheme } from "../../src/theme";

type Settings = components["schemas"]["AISettings"];
type SettingsUpdate = components["schemas"]["AISettingsUpdate"];
type KeyStatus = components["schemas"]["AIKeyStatus"];
type Provider = NonNullable<Settings["provider"]>;
type Scope = { accessToken: string; householdId: string; userId: string };

const SETTINGS_PATH = "/v1/ai/settings";
const STATE_LABELS = {
  ready: "Bereit",
  disabled: "Ausgeschaltet",
  unreachable: "Nicht erreichbar",
  not_configured: "Einrichtung nötig",
} as const;

export default function KiScreen() {
  const { accessToken, session } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  const role = selectedHousehold?.role;
  const userId = session?.user.id;

  return (
    <>
      <Stack.Screen options={{ title: "KI & Thea" }} />
      <ScreenContainer>
        {accessToken && selectedHouseholdId && userId ? (
          <KiSettings
            key={`${userId}:${selectedHouseholdId}`}
            scope={{ accessToken, householdId: selectedHouseholdId, userId }}
            canEdit={role === "owner" || role === "editor"}
            isOwner={role === "owner"}
          />
        ) : null}
      </ScreenContainer>
    </>
  );
}

function KiSettings({
  scope,
  canEdit,
  isOwner,
}: {
  scope: Scope;
  canEdit: boolean;
  isOwner: boolean;
}) {
  const theme = useTheme();
  const router = useRouter();
  const client = useQueryClient();
  const availabilityKey = ["thea", scope.userId, scope.householdId, "availability"] as const;
  const settingsKey = ["aiSettings", scope.userId, scope.householdId] as const;
  const availability = useQuery({
    queryKey: availabilityKey,
    queryFn: ({ signal }) => getAvailability(scope, signal),
    staleTime: 20_000,
    gcTime: 60_000,
    retry: false,
  });
  const settings = useQuery({
    queryKey: settingsKey,
    queryFn: ({ signal }) => authorizedFetch<Settings>(SETTINGS_PATH, { ...scope, signal }),
    gcTime: 60_000,
  });
  const status = availability.data;
  const config = settings.data;
  const currentProvider = config?.provider ?? "local";
  const providerName = config?.providers?.find((item) => item.id === currentProvider)?.name;

  const save = useMutation({
    networkMode: "always",
    mutationFn: (body: SettingsUpdate) =>
      authorizedFetch<Settings>(SETTINGS_PATH, { ...scope, method: "PUT", body }),
    onSuccess: async (next) => {
      client.setQueryData(settingsKey, next);
      await Promise.all([
        client.invalidateQueries({ queryKey: availabilityKey }),
        client.invalidateQueries({ queryKey: ["aiHealth", scope.householdId] }),
      ]);
    },
  });

  function submit(body: SettingsUpdate) {
    save.mutate(body, {
      onError: (error) => {
        if (
          !isOwner ||
          !(error instanceof ApiError) ||
          error.status !== 409 ||
          !error.detail?.includes("verlassen Haushalts- und Gesundheitsdaten das Heimnetz")
        ) {
          return;
        }
        Alert.alert("Externe KI-Verarbeitung bestätigen", error.detail, [
          { text: "Abbrechen", style: "cancel" },
          {
            text: "Bestätigen und speichern",
            onPress: () => save.mutate({ ...body, confirm_remote: true }),
          },
        ]);
      },
    });
  }

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Card>
        <CardLabel>Thea</CardLabel>
        {availability.isError ? (
          <InlineQueryState
            status="error"
            title="KI-Status nicht verfügbar"
            message={availability.error.message}
            onRetry={() => void availability.refetch()}
          />
        ) : status ? (
          <>
            <View style={styles.badgeRow}>
              <Badge
                tone={
                  status.state === "ready"
                    ? "positive"
                    : status.state === "disabled"
                      ? "neutral"
                      : "highlight"
                }
                label={STATE_LABELS[status.state]}
              />
              <Badge
                tone={status.local ? "neutral" : "highlight"}
                label={status.local ? "Im Heimnetz" : "Extern"}
              />
            </View>
            {status.message ? (
              <Text style={[styles.body, { color: theme.textSecondary }]}>{status.message}</Text>
            ) : null}
            {status.model ? (
              <DataRow
                title={status.model}
                subtitle={providerName}
                avatarIcon="hardware-chip-outline"
                divider={false}
              />
            ) : null}
            {!status.local && config?.privacy?.message ? (
              <Text style={[styles.body, { color: theme.highlight }]}>
                {config.privacy.message}
              </Text>
            ) : null}
            <PrimaryButton
              label="Thea öffnen"
              variant="secondary"
              onPress={() => router.push("/assistent")}
            />
            <PrimaryButton
              label="Verbindung prüfen"
              variant="secondary"
              loading={availability.isFetching}
              onPress={() => void availability.refetch()}
            />
          </>
        ) : (
          <InlineQueryState status="loading" skeletonRows={2} />
        )}
      </Card>

      <Card>
        <CardLabel>KI für diesen Haushalt</CardLabel>
        {settings.isError ? (
          <InlineQueryState
            status="error"
            title="KI-Einstellungen nicht verfügbar"
            message={settings.error.message}
            onRetry={() => void settings.refetch()}
          />
        ) : config ? (
          <>
            <View style={styles.switchRow}>
              <View style={styles.switchText}>
                <Text style={[styles.fieldTitle, { color: theme.textPrimary }]}>KI verwenden</Text>
                <Text style={[styles.body, { color: theme.textSecondary }]}>
                  Für Thea und KI-Aufgaben wie Kategorievorschläge.
                </Text>
              </View>
              <Switch
                accessibilityLabel="KI verwenden"
                value={config.is_enabled}
                disabled={!canEdit || save.isPending}
                onValueChange={(is_enabled) => submit({ is_enabled })}
                trackColor={{ false: theme.surfaceHover, true: theme.positiveStrong }}
              />
            </View>
            {isOwner ? (
              <>
                <ProviderForm
                  key={JSON.stringify([
                    currentProvider,
                    config.base_url,
                    config.base_url_source,
                    config.model_name,
                  ])}
                  settings={config}
                  provider={currentProvider}
                  saving={save.isPending}
                  onSave={submit}
                />
                {currentProvider !== "local" || config.base_url_source === "household" ? (
                  <ProviderKeyField
                    key={JSON.stringify([currentProvider, config.base_url])}
                    scope={scope}
                    provider={currentProvider}
                    baseUrl={currentProvider === "local" ? config.base_url : undefined}
                    status={config.provider_keys?.find(
                      (entry) => entry.provider === currentProvider,
                    )}
                    disabled={save.isPending}
                    onChange={() => {
                      void settings.refetch();
                      void client.invalidateQueries({ queryKey: availabilityKey });
                    }}
                  />
                ) : null}
              </>
            ) : null}
            {save.isError ? (
              <Text accessibilityRole="alert" style={[styles.body, { color: theme.warning }]}>
                {save.error.message}
              </Text>
            ) : null}
          </>
        ) : (
          <InlineQueryState status="loading" skeletonRows={2} />
        )}
      </Card>

      <Card density="compact">
        <DataRow
          title="KI-Finanz-Check"
          subtitle="Kategorievorschläge prüfen"
          avatarIcon="file-tray-outline"
          avatarTone="purple"
          divider={false}
          accessibilityRole="link"
          showChevron
          onPress={() => router.push("/mehr/review")}
        />
      </Card>
    </ScrollView>
  );
}

function ProviderForm({
  settings,
  provider,
  saving,
  onSave,
}: {
  settings: Settings;
  provider: Provider;
  saving: boolean;
  onSave: (body: SettingsUpdate) => void;
}) {
  const theme = useTheme();
  const savedUrl = settings.base_url_source === "household" ? settings.base_url : "";
  const savedModel = settings.model_name ?? "";
  const [nextProvider, setNextProvider] = useState(provider);
  const [url, setUrl] = useState(savedUrl);
  const [model, setModel] = useState(savedModel);
  const providers = settings.providers ?? [];
  const selection = providers.find((item) => item.id === nextProvider);
  const isLocal = nextProvider === "local";
  const changed =
    nextProvider !== provider ||
    (isLocal && url.trim() !== savedUrl) ||
    model.trim() !== savedModel;

  function saveConnection() {
    const body: SettingsUpdate = {};
    const clearFields: NonNullable<SettingsUpdate["clear_fields"]> = [];
    if (nextProvider !== provider) body.provider = nextProvider;
    if (isLocal && url.trim() !== savedUrl) {
      if (url.trim()) body.base_url = url.trim();
      else clearFields.push("custom_base_url");
    }
    if (model.trim() !== savedModel) {
      if (model.trim()) body.model_name = model.trim();
      else clearFields.push("model_name");
    }
    if (clearFields.length) body.clear_fields = clearFields;
    onSave(body);
  }

  return (
    <>
      <CardLabel>Modellverbindung</CardLabel>
      {providers.length ? (
        <SegmentedControl
          options={providers.map(({ id, name }) => ({
            value: id,
            label: id === "local" ? "Eigener Server" : name,
          }))}
          value={nextProvider}
          onChange={setNextProvider}
          accessibilityLabel="KI-Anbieter"
        />
      ) : null}
      {isLocal ? (
        <TextField
          label="Adresse des Modellservers"
          placeholder={settings.base_url || "http://192.168.0.10:1234/v1"}
          keyboardType="url"
          autoCapitalize="none"
          autoCorrect={false}
          value={url}
          onChangeText={setUrl}
        />
      ) : null}
      <TextField
        label="Modellname"
        placeholder={selection?.model_required ? "Modell-ID eingeben" : "Automatisch auswählen"}
        autoCapitalize="none"
        autoCorrect={false}
        value={model}
        onChangeText={setModel}
      />
      {selection?.key_required && nextProvider !== provider ? (
        <Text style={[styles.body, { color: theme.textSecondary }]}>
          Nach dem Speichern kannst du den API-Schlüssel für diesen Anbieter hinterlegen.
        </Text>
      ) : null}
      <PrimaryButton
        label="Modellverbindung speichern"
        loading={saving}
        disabled={!changed}
        onPress={saveConnection}
      />
    </>
  );
}

function ProviderKeyField({
  scope,
  provider,
  baseUrl,
  status,
  disabled,
  onChange,
}: {
  scope: Scope;
  provider: Provider;
  baseUrl?: string;
  status: KeyStatus | undefined;
  disabled: boolean;
  onChange: () => void;
}) {
  const theme = useTheme();
  const [value, setValue] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function changeKey(method: "PUT" | "DELETE") {
    setWorking(true);
    setError(undefined);
    try {
      const targetQuery =
        method === "DELETE" && baseUrl ? `?base_url=${encodeURIComponent(baseUrl)}` : "";
      await authorizedFetch<KeyStatus>(`/v1/ai/provider-keys/${provider}${targetQuery}`, {
        ...scope,
        method,
        body: method === "PUT" ? { api_key: value.trim(), base_url: baseUrl } : undefined,
      });
      setValue("");
      onChange();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Schlüssel konnte nicht gespeichert werden.",
      );
    } finally {
      setWorking(false);
    }
  }

  return (
    <>
      <TextField
        label="API-Schlüssel"
        placeholder={status?.stored ? "Neuen Schlüssel eingeben" : "Schlüssel eingeben"}
        value={value}
        onChangeText={setValue}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        secureTextEntry
        editable={!working && !disabled}
        error={error}
        maxLength={1000}
      />
      {status?.stored || status?.problem ? (
        <Text style={[styles.body, { color: theme.textSecondary }]}>
          {status.problem || `Schlüssel hinterlegt${status.ending ? ` (…${status.ending})` : ""}.`}
        </Text>
      ) : null}
      <PrimaryButton
        label="API-Schlüssel speichern"
        variant="secondary"
        loading={working}
        disabled={disabled || !value.trim()}
        onPress={() => void changeKey("PUT")}
      />
      {status?.stored ? (
        <PrimaryButton
          label="API-Schlüssel entfernen"
          variant="danger"
          disabled={working || disabled}
          onPress={() =>
            Alert.alert(
              "API-Schlüssel entfernen?",
              "Der gespeicherte Schlüssel wird vom Server entfernt.",
              [
                { text: "Abbrechen", style: "cancel" },
                {
                  text: "Entfernen",
                  style: "destructive",
                  onPress: () => void changeKey("DELETE"),
                },
              ],
            )
          }
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  content: { padding: space.lg, gap: space.md },
  badgeRow: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  switchRow: { flexDirection: "row", alignItems: "center", gap: space.md },
  switchText: { flex: 1, gap: space.xs },
  fieldTitle: { fontSize: typeScale.base, fontWeight: "700" },
  body: { fontSize: typeScale.base, lineHeight: leading(typeScale.base) },
});
