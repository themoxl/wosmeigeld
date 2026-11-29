import type { ProjectStatus, ProjectType } from "./types";

export const PROJECT_TYPE_OPTIONS: { value: ProjectType; label: string }[] = [
  { value: "home_build", label: "Hausbau" },
  { value: "property_purchase", label: "Immobilienkauf" },
  { value: "renovation", label: "Sanierung" },
  { value: "vehicle", label: "Fahrzeug" },
  { value: "solar", label: "Photovoltaik" },
  { value: "education", label: "Ausbildung" },
  { value: "business", label: "Gründung" },
  { value: "other", label: "Sonstiges" },
];

export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  idea: "Idee",
  planning: "Planung",
  approved: "Bestätigt",
  active: "Aktiv",
  completed: "Abgeschlossen",
  cancelled: "Storniert",
  archived: "Archiviert",
};

export const PROJECT_WARNING_LABELS: Record<string, string> = {
  cost_schedule_incomplete:
    "Zahlungsplan unvollständig – die geplanten Zahlungen passen noch nicht zu allen Kostenpositionen.",
  calculation_horizon_reached: "Rechenhorizont erreicht, obwohl noch Schulden offen sind.",
  secured_funding_gap: "Ein Teil der Finanzierung ist noch nicht gesichert.",
  funding_gap: "Die geplanten Finanzierungsquellen decken noch nicht alle Kosten.",
  equity_overallocated: "Eigenkapital ist mehrfach verplant oder übersteigt den Kontostand.",
  goal_protection_breached: "Mindestens ein Sparziel unterschreitet sein Schutzminimum.",
  liquidity_reserve_breached: "Die geplante Liquiditätsreserve wird unterschritten.",
  assumed_followup_rate: "Der Anschlusszins ist eine Annahme und noch nicht zugesagt.",
  payment_free_interest_open: "Während der zahlungsfreien Zeit laufen noch Zinsen auf.",
  loan_negative_amortization: "Die Darlehensrate deckt zeitweise die Zinsen nicht.",
};

export type ProjectTab =
  | "uebersicht"
  | "kosten"
  | "import-export"
  | "finanzierung"
  | "annahmen"
  | "vergleich"
  | "dokumente";

export function projectTypeLabel(type: ProjectType) {
  return PROJECT_TYPE_OPTIONS.find((option) => option.value === type)?.label ?? type;
}

export function projectStatusTone(status: ProjectStatus) {
  if (status === "active" || status === "completed") return "positive";
  if (status === "planning" || status === "approved") return "highlight";
  return "neutral";
}

export function isPlanningProject(status: ProjectStatus) {
  return status === "idea" || status === "planning" || status === "approved";
}

export function projectHref(projectId: string, tab?: ProjectTab, scenarioId?: string | null) {
  const params = new URLSearchParams();
  if (tab) params.set("tab", tab);
  if (scenarioId) params.set("scenario_id", scenarioId);
  return `/vorhaben/${encodeURIComponent(projectId)}${params.size ? `?${params}` : ""}`;
}

export function fundingCheckHref(projectId: string, scenarioId?: string | null) {
  const params = new URLSearchParams({ tab: "pruefung", project_id: projectId });
  if (scenarioId) params.set("scenario_id", scenarioId);
  return `/foerderungen?${params}`;
}

export function fundingProgramHref(programId: string) {
  return `/foerderungen?${new URLSearchParams({ program_id: programId })}`;
}

/** Nur Objekt-IDs, keine privaten Formulareingaben oder Geldbeträge in der Kontextfrage. */
export function projectQuestion(question: string, projectId: string, scenarioId?: string | null) {
  return `${question}\nNutze die gespeicherten Daten zum Vorhaben (ID ${projectId})${scenarioId ? ` und zum Szenario (ID ${scenarioId})` : ""}.`;
}
