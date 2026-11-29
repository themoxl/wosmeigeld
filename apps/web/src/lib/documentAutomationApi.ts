import { apiFetch, ApiError } from "./api";
import type { DocType } from "./documentsApi";

const PATH = "/v1/documents/automation";

export interface AutomationRuleInput {
  name: string;
  active: boolean;
  match_doc_type: DocType | null;
  match_tag: string | null;
  match_text: string | null;
  collection_id: string | null;
  add_tags: string[];
}

export interface AutomationRule extends AutomationRuleInput {
  id: string;
  collection_name: string | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationPreviewItem {
  id: string;
  title: string;
  updated_at: string;
  current_tags: string[];
  add_tags: string[];
  add_to_collection: boolean;
  tag_limit_reached: boolean;
}

export interface AutomationPreview {
  rule: AutomationRule;
  documents: AutomationPreviewItem[];
  has_more: boolean;
}

export interface AutomationApplyResult {
  document_count: number;
  collection_count: number;
  tags_count: number;
}

export const automationQueryKey = (householdId: string) =>
  ["household-document-automation", householdId] as const;

export function listAutomationRules(token: string, householdId: string) {
  return apiFetch<AutomationRule[]>(PATH, { token, householdId });
}

export function createAutomationRule(
  token: string,
  householdId: string,
  input: AutomationRuleInput,
) {
  return apiFetch<AutomationRule>(PATH, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateAutomationRule(
  token: string,
  householdId: string,
  rule: AutomationRule,
  input: AutomationRuleInput,
) {
  return apiFetch<AutomationRule>(`${PATH}/${encodeURIComponent(rule.id)}`, {
    token,
    householdId,
    method: "PUT",
    body: JSON.stringify({ ...input, expected_updated_at: rule.updated_at }),
  });
}

export function deleteAutomationRule(token: string, householdId: string, ruleId: string) {
  return apiFetch<void>(`${PATH}/${encodeURIComponent(ruleId)}`, {
    token,
    householdId,
    method: "DELETE",
  });
}

export function previewAutomationRule(token: string, householdId: string, ruleId: string) {
  return apiFetch<AutomationPreview>(`${PATH}/${encodeURIComponent(ruleId)}/preview`, {
    token,
    householdId,
  });
}

export function applyAutomationRule(
  token: string,
  householdId: string,
  preview: AutomationPreview,
  selectedIds: ReadonlySet<string>,
) {
  return apiFetch<AutomationApplyResult>(`${PATH}/${encodeURIComponent(preview.rule.id)}/apply`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({
      expected_rule_updated_at: preview.rule.updated_at,
      documents: preview.documents
        .filter((item) => selectedIds.has(item.id) && !item.tag_limit_reached)
        .map(({ id, updated_at, add_to_collection, add_tags }) => ({
          id,
          updated_at,
          add_to_collection,
          add_tags,
        })),
    }),
  });
}

export function automationError(error: unknown): string {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      document_automation_preview_stale:
        "Die Regel oder ein Dokument wurde geändert. Bitte erneut prüfen.",
      document_automation_rule_not_found: "Diese Regel existiert nicht mehr.",
      document_automation_rule_inactive: "Diese Regel ist pausiert.",
      document_automation_name_taken: "Diesen Regelnamen gibt es bereits.",
      document_automation_rule_limit: "Es sind höchstens 100 Ablageregeln pro Haushalt möglich.",
      household_document_collection_smart_membership: "Das Ziel muss eine manuelle Akte sein.",
      household_document_collection_not_found: "Diese Akte existiert nicht mehr.",
    };
    return messages[error.detail ?? ""] ?? error.message;
  }
  return "Ablageautomation ist momentan nicht verfügbar.";
}
