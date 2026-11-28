import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import {
  apiFetch,
  getAIHealth,
  getAIModels,
  getAISettings,
  loadAIModel,
  removeAIProviderKey,
  storeAIProviderKey,
  updateAISettings,
} from "../lib/api";
import type {
  AIHealthResponse,
  AIKeyStatus,
  AIModelCatalog,
  AIModelLoadResult,
  AISettings,
  AISettingsUpdate,
  ProviderId,
} from "../lib/types";

/**
 * KI-Einstellungen eines Haushalts (Migration 0011).
 *
 * Vorher lagen LM-Studio-URL und Schwellenwert ausschliesslich im
 * `localStorage` des Browsers - der Server hat sie nie gesehen. Damit war die
 * Maske faktisch wirkungslos: der Hintergrundlauf im Worker und die Mobile-App
 * wussten nichts davon. Jetzt liegen sie serverseitig je Haushalt.
 */

export const aiSettingsQueryKey = (householdId: string) => ["ai-settings", householdId] as const;
export const aiModelsQueryKey = (householdId: string) => ["ai-models", householdId] as const;
export const aiHealthQueryKey = (householdId: string) => ["ai-health", householdId] as const;
export const aiAvailabilityQueryKey = (householdId: string) =>
  ["ai-availability", householdId] as const;

// ---------------------------------------------------------------------------
// Felder, die der generierte Vertrag (packages/contracts) noch nicht kennt.
// Sie stehen in services/api/app/schemas/ai.py; nach dem naechsten Erzeugen
// der Typen koennen diese Ergaenzungen entfallen.
// ---------------------------------------------------------------------------

/** Verlassen Haushalts- und Gesundheitsdaten mit dem gespeicherten Stand das Heimnetz? */
export interface AIPrivacyInfo {
  leaves_home: boolean;
  /** Ziel zum Lesen, z. B. "https://api.openai.com"; null im Heimnetz. */
  target?: string | null;
  /** Fuer genau dieses Ziel ist die Bestaetigung des Owners gespeichert. */
  confirmed?: boolean;
  confirmed_at?: string | null;
  message?: string | null;
}

export type AISettingsView = AISettings & { privacy?: AIPrivacyInfo | null };

/**
 * Teilaenderung samt Bestaetigung: ohne `confirm_remote` lehnt die API einen
 * Wechsel zu einem neuen Ziel ausserhalb des Heimnetzes mit 409 ab.
 */
export type AISettingsUpdateInput = AISettingsUpdate & { confirm_remote?: boolean };

/** GET /v1/ai/availability - kann Thea gerade antworten? (docs/THEA.md, 4.6) */
export interface AIAvailability {
  state: "ready" | "not_configured" | "unreachable" | "disabled";
  provider: ProviderId;
  model: string | null;
  /** true: die Daten bleiben auf diesem Rechner bzw. im Heimnetz. */
  local: boolean;
  /** null: der Server sagt nicht, ob das Modell Bilder lesen kann. */
  vision: boolean | null;
  context_window: number | null;
  message: string;
  reason_code?: string | null;
  checked_at: string;
}

function useAIContext() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  return {
    token: accessToken ?? "",
    householdId: selectedHouseholdId ?? "",
    enabled: Boolean(accessToken && selectedHouseholdId),
  };
}

export function useAISettings() {
  const { token, householdId, enabled } = useAIContext();
  return useQuery<AISettingsView>({
    queryKey: aiSettingsQueryKey(householdId),
    queryFn: () => getAISettings(token, householdId),
    enabled,
  });
}

/**
 * Modellliste. Kurze `staleTime`, aber kein Dauerpolling: in LM Studio wird
 * ein Modell selten waehrend der Bedienung gewechselt, und jeder Aufruf geht
 * ueber die API an einen lokalen Dienst.
 */
export function useAIModels(provider?: ProviderId) {
  const { token, householdId, enabled } = useAIContext();
  return useQuery<AIModelCatalog>({
    // Gleiches Praefix wie aiModelsQueryKey: Invalidierungen treffen jede Liste.
    queryKey: [...aiModelsQueryKey(householdId), provider ?? "gespeichert"],
    queryFn: () => getAIModels(token, householdId, provider),
    enabled,
    staleTime: 30 * 1000,
  });
}

/**
 * Status inklusive wirksamem Fenster, Antwortreserve und Messung. Haengt an
 * den Einstellungen: nach dem Speichern muss er neu gelesen werden, sonst
 * zeigt er noch Deckel und Reserve des alten Stands.
 *
 * Achtung: der Status fuehrt einen Vorabtest am Modell aus. Deshalb kein
 * Polling - der Laufzeitstreifen der Warteschlange liest /v1/ai/runtime.
 */
export function useAIHealth() {
  const { token, householdId, enabled } = useAIContext();
  return useQuery<AIHealthResponse>({
    queryKey: aiHealthQueryKey(householdId),
    queryFn: () => getAIHealth(token, householdId),
    enabled,
    staleTime: 30 * 1000,
  });
}

/**
 * Verfuegbarkeit fuer Thea (Pille, Eingabefeld): billig und serverseitig
 * zwischengespeichert, deshalb darf sie regelmaessig nachgefragt werden.
 * Ein Fehler der Abfrage selbst ist kein KI-Zustand - die Oberflaeche zeigt
 * dann den letzten bekannten Stand bzw. nichts.
 */
export function useAIAvailability(options: { refetchInterval?: number | false } = {}) {
  const { token, householdId, enabled } = useAIContext();
  return useQuery<AIAvailability>({
    queryKey: aiAvailabilityQueryKey(householdId),
    queryFn: () => apiFetch<AIAvailability>("/v1/ai/availability", { token, householdId }),
    enabled,
    staleTime: 15 * 1000,
    refetchInterval: options.refetchInterval ?? 30 * 1000,
  });
}

export function useUpdateAISettings() {
  const { token, householdId } = useAIContext();
  const queryClient = useQueryClient();
  return useMutation<AISettingsView, Error, AISettingsUpdateInput>({
    mutationFn: (input) => updateAISettings(token, householdId, input),
    onSuccess: (data) => {
      queryClient.setQueryData(aiSettingsQueryKey(householdId), data);
      // Der Status rechnet das Kontextbudget aus genau diesen Werten - ohne
      // Invalidierung stuende dort weiter die alte Warnung.
      void queryClient.invalidateQueries({ queryKey: aiHealthQueryKey(householdId) });
      void queryClient.invalidateQueries({ queryKey: aiModelsQueryKey(householdId) });
      void queryClient.invalidateQueries({ queryKey: aiAvailabilityQueryKey(householdId) });
    },
  });
}

/**
 * Laedt das eingestellte Modell mit dem eingestellten Kontextfenster in LM
 * Studio.
 *
 * Bewusst eine eigene Aktion und kein Nebeneffekt des Speicherns: Laden dauert
 * gemessen 40 Sekunden und mehr und verdraengt die laufende Instanz. Wer nur
 * den Schwellenwert korrigiert, soll nicht ungefragt das Modell neu laden.
 */
export function useLoadAIModel() {
  const { token, householdId } = useAIContext();
  const queryClient = useQueryClient();
  return useMutation<AIModelLoadResult, Error, void>({
    mutationFn: () => loadAIModel(token, householdId),
    onSuccess: () => {
      // Ladezustand und Kontextfenster haben sich geaendert - beide Ansichten
      // lesen sie frisch, statt den alten Stand weiterzuzeigen.
      void queryClient.invalidateQueries({ queryKey: aiModelsQueryKey(householdId) });
      void queryClient.invalidateQueries({ queryKey: aiHealthQueryKey(householdId) });
    },
  });
}

/**
 * Neuer Schluesselstand: sofort in die Einstellungen uebernehmen (die Anzeige
 * soll nicht auf das Nachladen warten) und alles neu lesen, was davon
 * abhaengt - ohne Schluessel gibt es bei Claude weder Modellliste noch Status.
 */
function applyKeyStatus(queryClient: QueryClient, householdId: string, status: AIKeyStatus) {
  queryClient.setQueryData<AISettings>(aiSettingsQueryKey(householdId), (old) => {
    if (!old) return old;
    const others = (old.provider_keys ?? []).filter((entry) => entry.provider !== status.provider);
    return { ...old, provider_keys: [...others, status] };
  });
  void queryClient.invalidateQueries({ queryKey: aiSettingsQueryKey(householdId) });
  void queryClient.invalidateQueries({ queryKey: aiModelsQueryKey(householdId) });
  void queryClient.invalidateQueries({ queryKey: aiHealthQueryKey(householdId) });
  void queryClient.invalidateQueries({ queryKey: aiAvailabilityQueryKey(householdId) });
}

/**
 * Pfad des Schluessels. Beim lokalen/OpenAI-kompatiblen Anbieter ist er an
 * die Adresse gebunden, die mitgeht (auch eine noch nicht gespeicherte).
 */
function keyPath(provider: ProviderId, baseUrl?: string): string {
  const path = `/v1/ai/provider-keys/${encodeURIComponent(provider)}`;
  return baseUrl ? `${path}?base_url=${encodeURIComponent(baseUrl)}` : path;
}

/**
 * Hinterlegt den API-Schluessel eines Anbieters (nur der Owner). Eigene
 * Aktion, nicht Teil von "Speichern": der Schluessel gehoert nicht in den
 * Entwurf der Einstellungen.
 *
 * `gcTime: 0`: der Schluessel steht als Variable in der Mutation - er soll
 * nicht laenger im Cache liegen als noetig.
 */
export function useStoreAIProviderKey() {
  const { token, householdId } = useAIContext();
  const queryClient = useQueryClient();
  return useMutation<
    AIKeyStatus,
    Error,
    { provider: ProviderId; apiKey: string; baseUrl?: string }
  >({
    mutationFn: ({ provider, apiKey, baseUrl }) =>
      baseUrl
        ? apiFetch<AIKeyStatus>(keyPath(provider), {
            token,
            householdId,
            method: "PUT",
            body: JSON.stringify({ api_key: apiKey, base_url: baseUrl }),
          })
        : storeAIProviderKey(token, householdId, provider, apiKey),
    gcTime: 0,
    onSuccess: (status) => applyKeyStatus(queryClient, householdId, status),
  });
}

/** Entfernt den API-Schluessel eines Anbieters (nur der Owner). */
export function useRemoveAIProviderKey() {
  const { token, householdId } = useAIContext();
  const queryClient = useQueryClient();
  return useMutation<AIKeyStatus, Error, ProviderId | { provider: ProviderId; baseUrl?: string }>({
    mutationFn: (input) => {
      const { provider, baseUrl } = typeof input === "string" ? { provider: input } : input;
      return baseUrl
        ? apiFetch<AIKeyStatus>(keyPath(provider, baseUrl), {
            token,
            householdId,
            method: "DELETE",
          })
        : removeAIProviderKey(token, householdId, provider);
    },
    onSuccess: (status) => applyKeyStatus(queryClient, householdId, status),
  });
}
