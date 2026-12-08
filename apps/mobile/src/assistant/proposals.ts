import type { components } from "@finanzplaner/contracts";
import { authorizedFetch, updateTransactionCategory } from "../api/client";
import { addDocumentToCollection } from "../api/documents";
import type { AssistantContext, Proposal } from "./api";
import { entityId } from "./navigation";

type Operation = {
  label: string;
  apply: (scope: AssistantContext) => Promise<unknown>;
  cacheRoots: string[];
};

const documentEntities = new Set([
  "contract",
  "insurance_policy",
  "insurance_claim",
  "transaction",
  "dish",
  "funding_program_version",
]);
const filingEntities = ["contract", "insurance_policy", "transaction"] as const;
const documentRoots = [
  "household-documents",
  "contract-history",
  "transactionDetail",
  "transactionProvenance",
  "insurance",
];
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

type FilingChanges = components["schemas"]["HouseholdDocumentReviewChanges"];

/** Vorschläge, die nur die Web-App übernimmt (KI-Ablage starten, Dokumente
 * in eine Akte verschieben). proposalOperation liefert für sie null; die
 * Karte nennt die Aktion und verweist zum Bestätigen auf die Web-App. */
const WEB_ONLY_PROPOSALS = new Map<string, string>([
  ["start_document_filing", "KI-Ablage starten"],
  ["move_documents_to_collection", "In Akte verschieben"],
]);

export function webOnlyProposalLabel(kind: string): string | null {
  return WEB_ONLY_PROPOSALS.get(kind) ?? null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function filingChanges(value: unknown): FilingChanges | null {
  const data = record(value);
  const expected = data?.expected_updated_at;
  if (!data || typeof expected !== "string" || !ISO_TIMESTAMP.test(expected)) return null;
  const changes: FilingChanges = { expected_updated_at: expected };
  if (data.title !== undefined) {
    if (typeof data.title !== "string" || !data.title.trim() || data.title.length > 200)
      return null;
    changes.title = data.title;
  }
  if (data.add_tags !== undefined) {
    const tags = data.add_tags;
    if (
      !Array.isArray(tags) ||
      tags.length === 0 ||
      tags.length > 20 ||
      !tags.every((tag) => typeof tag === "string" && tag.trim() && tag.length <= 48)
    )
      return null;
    changes.add_tags = tags;
  }
  if (data.link !== undefined) {
    const link = record(data.link);
    const id = entityId(link?.entity_id);
    const type = filingEntities.find((candidate) => candidate === link?.entity_type);
    if (!id || !type) return null;
    changes.link = { entity_type: type, entity_id: id };
  }
  if (data.collection_ids !== undefined) {
    const ids = data.collection_ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 10 || !ids.every(entityId))
      return null;
    changes.collection_ids = ids;
  }
  return changes;
}

/** A proposal can call only its fixed endpoint, with checked path IDs and fields. */
export function proposalOperation(proposal: Proposal): Operation | null {
  const path = record(proposal.params?.path);
  const body = record(proposal.params?.body);
  const documentId = entityId(path?.document_id);
  const transactionId = entityId(path?.transaction_id);
  switch (proposal.kind) {
    case "set_category": {
      const categoryId = entityId(body?.category_id);
      const version = body?.expected_version;
      if (
        !transactionId ||
        !categoryId ||
        typeof version !== "number" ||
        !Number.isSafeInteger(version) ||
        version < 0
      )
        return null;
      return {
        label: "Kategorie übernehmen",
        apply: ({ accessToken, householdId }) =>
          updateTransactionCategory(accessToken, householdId, transactionId, {
            category_id: categoryId,
            expected_version: version,
          }),
        cacheRoots: [
          "transactions",
          "transactionDetail",
          "transactionProvenance",
          "budget",
          "review",
          "overviewReport",
          "reports",
        ],
      };
    }
    case "assign_contract": {
      const contractId = entityId(body?.target_contract_id);
      if (!transactionId || !contractId) return null;
      return {
        label: "Vertrag zuordnen",
        apply: async (scope) => {
          await authorizedFetch(`/v1/contracts/transactions/${transactionId}/reassign`, {
            ...scope,
            method: "POST",
            body: { target_contract_id: contractId },
          });
          try {
            await authorizedFetch(`/v1/contracts/${contractId}/amount-history/recalculate`, {
              ...scope,
              method: "POST",
            });
          } catch {
            return "Der Vertrag ist zugeordnet. Der Betragsverlauf konnte gerade nicht neu berechnet werden.";
          }
          return null;
        },
        cacheRoots: [
          "contracts",
          "contract-summary",
          "contract-history",
          "contract-forecast",
          "transactions",
          "transactionDetail",
          "transactionProvenance",
          "overviewReport",
          "budget",
          "review",
        ],
      };
    }
    case "link_document": {
      const id = entityId(body?.entity_id);
      const type = body?.entity_type;
      if (!documentId || !id || typeof type !== "string" || !documentEntities.has(type)) {
        return null;
      }
      return {
        label: "Dokument verknüpfen",
        apply: (scope) =>
          authorizedFetch(`/v1/documents/${documentId}/links`, {
            ...scope,
            method: "POST",
            body: { entity_id: id, entity_type: type },
          }),
        cacheRoots: documentRoots,
      };
    }
    case "add_document_to_collection": {
      const collectionId = entityId(path?.collection_id);
      if (
        !documentId ||
        !collectionId ||
        (proposal.params?.body !== undefined && (!body || Object.keys(body).length > 0))
      )
        return null;
      return {
        label: "Zur Akte hinzufügen",
        apply: (scope) => addDocumentToCollection(scope, collectionId, documentId),
        cacheRoots: ["household-documents"],
      };
    }
    case "file_document": {
      const ids = body?.document_ids;
      const id = Array.isArray(ids) && ids.length === 1 ? entityId(ids[0]) : null;
      const changes = filingChanges(body?.changes);
      if (proposal.params?.path !== undefined || body?.state !== "filed" || !id || !changes) {
        return null;
      }
      return {
        label: "Dokument ablegen",
        apply: (scope) =>
          authorizedFetch("/v1/documents/review", {
            ...scope,
            method: "POST",
            body: { document_ids: [id], state: "filed", changes },
          }),
        cacheRoots: documentRoots,
      };
    }
    default:
      return null;
  }
}
