import { API_BASE, apiFetch, apiFetchResponse } from "./api";

// Home-Assistant-Integration: Zugangsschluessel verwalten, Installationspaket
// und Dashboard-Vorlage laden (Einstellungen → Home Assistant).
//
// Die Verwaltungsendpunkte unter /v1/home-assistant laufen wie der Rest der
// App mit dem Supabase-Token und X-Household-Id. Nur der Verbindungstest
// (testHomeAssistantToken) spricht die Bruecke mit dem frisch erzeugten
// Zugangsschluessel an - und ausschliesslich mit diesem.

export type HomeAssistantScope =
  | "ha.read"
  | "ha.accounts"
  | "ha.cashflow"
  | "ha.budgets"
  | "ha.contracts"
  | "ha.payments"
  | "ha.savings"
  | "ha.wealth"
  | "ha.forecast"
  | "ha.notifications"
  | "ha.notes"
  | "ha.thea"
  | "ha.thea.cloud"
  | "ha.write.expense"
  | "ha.write.note"
  | "ha.login";

export type HomeAssistantScopeGroup = "base" | "read" | "ai" | "write" | "login";

export interface HomeAssistantScopeInfo {
  scope: string;
  group: HomeAssistantScopeGroup;
  requires_editor: boolean;
  requires: string[];
}

export type HouseholdRole = "owner" | "editor" | "viewer" | "child";

export interface HomeAssistantSetupInfo {
  role: HouseholdRole;
  can_write: boolean;
  is_owner: boolean;
  integration_version: string;
  server_version: string;
  scopes: HomeAssistantScopeInfo[];
}

export type HomeAssistantTokenStatus = "active" | "revoked" | "expired" | "inactive";

export interface HomeAssistantToken {
  id: string;
  name: string;
  token_hint: string;
  scopes: string[];
  effective_scopes: string[];
  user_id: string;
  user_label: string;
  is_own: boolean;
  status: HomeAssistantTokenStatus;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  last_client: string | null;
  revoked_at: string | null;
}

/** Nur die Antwort auf das Anlegen traegt den Klartext - genau einmal. */
export interface HomeAssistantTokenCreated extends HomeAssistantToken {
  token: string;
}

export interface HomeAssistantTokenCreate {
  name: string;
  scopes: string[];
  expires_in_days: number | null;
}

export interface HomeAssistantTokenUpdate {
  name?: string;
  scopes?: string[];
}

/** Antwort der Bruecke auf GET /v1/home-assistant/status (Verbindungstest). */
export interface HomeAssistantStatus {
  api_version: number;
  household_id: string;
  household_label: string;
  user_id: string;
  user_label: string;
  role: string;
  token_id: string;
  token_name: string;
  currency: string;
  capabilities: string[];
  ai_mode: string;
  change_cursor: string;
  server_version: string;
  integration_version: string;
}

export type DashboardCharts = "builtin" | "apexcharts";

export interface DashboardOptions {
  prefix: string;
  tokenId?: string | null;
  charts: DashboardCharts;
}

const BASE = "/v1/home-assistant";

export function getHomeAssistantSetup(
  token: string,
  householdId: string,
): Promise<HomeAssistantSetupInfo> {
  return apiFetch<HomeAssistantSetupInfo>(`${BASE}/setup`, { token, householdId });
}

export async function listHomeAssistantTokens(
  token: string,
  householdId: string,
): Promise<HomeAssistantToken[]> {
  const result = await apiFetch<{ items: HomeAssistantToken[] }>(`${BASE}/tokens`, {
    token,
    householdId,
  });
  return result?.items ?? [];
}

export function createHomeAssistantToken(
  token: string,
  householdId: string,
  input: HomeAssistantTokenCreate,
): Promise<HomeAssistantTokenCreated> {
  return apiFetch<HomeAssistantTokenCreated>(`${BASE}/tokens`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateHomeAssistantToken(
  token: string,
  householdId: string,
  tokenId: string,
  input: HomeAssistantTokenUpdate,
): Promise<HomeAssistantToken> {
  return apiFetch<HomeAssistantToken>(`${BASE}/tokens/${encodeURIComponent(tokenId)}`, {
    token,
    householdId,
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function revokeHomeAssistantToken(
  token: string,
  householdId: string,
  tokenId: string,
): Promise<HomeAssistantToken> {
  return apiFetch<HomeAssistantToken>(`${BASE}/tokens/${encodeURIComponent(tokenId)}/revoke`, {
    token,
    householdId,
    method: "POST",
  });
}

export function deleteHomeAssistantToken(
  token: string,
  householdId: string,
  tokenId: string,
): Promise<void> {
  return apiFetch<void>(`${BASE}/tokens/${encodeURIComponent(tokenId)}`, {
    token,
    householdId,
    method: "DELETE",
  });
}

function filenameFrom(response: Response, fallback: string): string {
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  return match?.[1] ?? fallback;
}

/** Installationspaket (ZIP) der nativen Integration. Enthaelt keine Daten und keinen Schluessel. */
export async function downloadHomeAssistantPackage(
  token: string,
  householdId: string,
): Promise<{ blob: Blob; filename: string }> {
  const response = await apiFetchResponse(`${BASE}/package`, {
    token,
    householdId,
    headers: { Accept: "application/zip" },
  });
  return {
    blob: await response.blob(),
    filename: filenameFrom(response, "wosmeigeld-home-assistant.zip"),
  };
}

export function dashboardPath({ prefix, tokenId, charts }: DashboardOptions): string {
  const params = new URLSearchParams({ prefix, charts });
  if (tokenId) params.set("token_id", tokenId);
  return `${BASE}/dashboard?${params.toString()}`;
}

/** Dashboard-Vorlage als YAML-Text, passend zu den Konten, Budgets und Zielen des Haushalts. */
export async function fetchHomeAssistantDashboard(
  token: string,
  householdId: string,
  options: DashboardOptions,
): Promise<{ text: string; filename: string }> {
  const response = await apiFetchResponse(dashboardPath(options), {
    token,
    householdId,
    headers: { Accept: "text/yaml, text/plain, */*" },
  });
  return {
    text: await response.text(),
    filename: filenameFrom(response, "wosmeigeld-dashboard.yaml"),
  };
}

export type ConnectionTestResult =
  | { ok: true; status: HomeAssistantStatus }
  | { ok: false; reason: "network" | "unauthorized" | "forbidden" | "mismatch" | "invalid" };

/**
 * Verbindungstest wie ihn Home Assistant macht: nur der Zugangsschluessel im
 * Kopf, keine Anmeldedaten der Web-App (credentials: "omit"), kein Cache,
 * keine Weiterleitung. Der Schluessel wird nirgends gespeichert.
 */
export async function testHomeAssistantToken(
  secret: string,
  expectedHouseholdId: string,
): Promise<ConnectionTestResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${BASE}/status`, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: { Authorization: `Bearer ${secret}` },
    });
  } catch {
    return { ok: false, reason: "network" };
  }
  if (response.status === 401) return { ok: false, reason: "unauthorized" };
  if (response.status === 403) return { ok: false, reason: "forbidden" };
  if (!response.ok) return { ok: false, reason: "invalid" };
  let status: HomeAssistantStatus;
  try {
    status = (await response.json()) as HomeAssistantStatus;
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (
    !status ||
    status.api_version !== 1 ||
    !Array.isArray(status.capabilities) ||
    !status.capabilities.includes("ha.read")
  ) {
    return { ok: false, reason: "invalid" };
  }
  if (status.household_id !== expectedHouseholdId) {
    return { ok: false, reason: "mismatch" };
  }
  return { ok: true, status };
}
