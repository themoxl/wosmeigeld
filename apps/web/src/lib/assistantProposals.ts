// Vorschlagskarten von Thea (docs/THEA.md 4.3): Register Art -> API-Aufruf.
//
// Thea schreibt nie selbst. Uebernimmt der Mensch eine Karte, ruft die
// Web-App den normalen Endpunkt der Art mit SEINER Sitzung auf (vorhandene
// Web-Funktionen aus lib/api.ts, lib/reimbursementsApi.ts,
// lib/documentsApi.ts und lib/documentAiApi.ts) - erst nach
// einem 2xx wird "accepted" gemeldet. Pfadparameter kommen aus params.path,
// der Koerper aus params.body; beides wird vorher streng geprueft. Passt eine
// Karte nicht zum Register (unbekannte Art, fehlende oder krumme Parameter),
// gibt es keinen Knopf - nur einen Hinweis.

import {
  ApiError,
  applyContractReassign,
  recalculateContractAmountHistory,
  setTransactionCategory,
} from "./api";
import { createAllocation, linkReimbursementDocumentCase } from "./reimbursementsApi";
import {
  addDocumentToCollection,
  createDocumentLink,
  reviewDocuments,
  type DocumentReviewChanges,
  type EntityType,
} from "./documentsApi";
import {
  documentCountLabel,
  moveDocuments,
  requestFiling,
  type DocumentFilingRequest,
} from "./documentAiApi";
import type { AssistantProposal } from "./assistantTypes";

export interface ProposalApplyContext {
  token: string;
  householdId: string;
}

export interface ProposalApplyResult {
  /** Zusatzhinweis nach Erfolg (z. B. Nachrechnung fehlgeschlagen), sonst null */
  note: string | null;
}

interface ProposalSpec<P> {
  /** Kurzname fuer Knopf-Titel und Hinweise */
  label: string;
  /** Methode und Pfad laut Register, nur zur Anzeige im Tooltip */
  endpoint: string;
  parse: (params: AssistantProposal["params"]) => P | null;
  apply: (ctx: ProposalApplyContext, input: P) => Promise<ProposalApplyResult>;
  /**
   * Wurzeln der Query-Keys (erstes Element), die nach dem Uebernehmen neu
   * geladen werden. Ein Eintrag mit "*" am Ende gilt als Praefix.
   */
  invalidate: readonly string[];
}

/** IDs der App sind UUIDs; streng genug, dass nichts in Pfad oder Query rutscht. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asId(value: unknown): string | null {
  return typeof value === "string" && ID_PATTERN.test(value) ? value : null;
}

function asInt(value: unknown, min: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min ? value : null;
}

function parts(params: AssistantProposal["params"]) {
  const record = asRecord(params);
  return { path: asRecord(record?.path), body: asRecord(record?.body) };
}

const NO_NOTE: ProposalApplyResult = { note: null };

const setCategory: ProposalSpec<{
  transactionId: string;
  categoryId: string;
  expectedVersion: number;
}> = {
  label: "Kategorie setzen",
  endpoint: "PUT /v1/transactions/{transaction_id}/category",
  parse: (params) => {
    const { path, body } = parts(params);
    const transactionId = asId(path?.transaction_id);
    const categoryId = asId(body?.category_id);
    const expectedVersion = asInt(body?.expected_version, 0);
    if (!transactionId || !categoryId || expectedVersion === null) return null;
    return { transactionId, categoryId, expectedVersion };
  },
  apply: async ({ token, householdId }, input) => {
    await setTransactionCategory(token, householdId, input.transactionId, {
      category_id: input.categoryId,
      expected_version: input.expectedVersion,
    });
    return NO_NOTE;
  },
  invalidate: [
    "transaction*",
    "budget",
    "insights",
    "overview-report",
    "review-inbox",
    "variable-costs",
    "explorer-rows",
  ],
};

const assignContract: ProposalSpec<{ transactionId: string; contractId: string }> = {
  label: "Vertrag zuordnen",
  endpoint: "POST /v1/contracts/transactions/{transaction_id}/reassign",
  parse: (params) => {
    const { path, body } = parts(params);
    const transactionId = asId(path?.transaction_id);
    const contractId = asId(body?.target_contract_id);
    if (!transactionId || !contractId) return null;
    return { transactionId, contractId };
  },
  apply: async ({ token, householdId }, input) => {
    await applyContractReassign(token, householdId, input.transactionId, input.contractId);
    // Wie der Sammelfluss der Vertragsseite (useAssignTransactionsToContract):
    // danach den Betragsverlauf nachrechnen. Die Zuordnung steht dann schon -
    // scheitert nur die Nachrechnung, ist die Karte trotzdem uebernommen.
    try {
      await recalculateContractAmountHistory(token, householdId, input.contractId);
      return NO_NOTE;
    } catch (error) {
      return {
        note: `Zugeordnet. Der Betragsverlauf des Vertrags wurde nicht neu berechnet: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  },
  invalidate: [
    "contract*",
    "transaction*",
    "budget",
    "insights",
    "overview-report",
    "fixed-costs-trend",
    "review-inbox",
  ],
};

const allocateReimbursement: ProposalSpec<{
  caseId: string;
  transactionId: string;
  amountMinor: number;
}> = {
  label: "Erstattung zuordnen",
  endpoint: "POST /v1/reimbursements/cases/{case_id}/allocations",
  parse: (params) => {
    const { path, body } = parts(params);
    const caseId = asId(path?.case_id);
    const transactionId = asId(body?.transaction_id);
    const amountMinor = asInt(body?.amount_minor, 1);
    if (!caseId || !transactionId || amountMinor === null) return null;
    if (body?.allocation_type !== "reimbursement") return null;
    return { caseId, transactionId, amountMinor };
  },
  apply: async ({ token, householdId }, input) => {
    await createAllocation(
      token,
      householdId,
      input.caseId,
      input.transactionId,
      input.amountMinor,
    );
    return NO_NOTE;
  },
  invalidate: ["reimbursement*", "transaction*", "overview-report", "review-inbox"],
};

const linkDocumentCase: ProposalSpec<{
  documentId: string;
  caseId: string;
  expectedCaseVersion: number | undefined;
  itemIndex: number | undefined;
}> = {
  label: "Beleg dem Fall zuordnen",
  endpoint: "POST /v1/reimbursements/documents/{document_id}/case",
  parse: (params) => {
    const { path, body } = parts(params);
    const documentId = asId(path?.document_id);
    const caseId = asId(body?.case_id);
    if (!documentId || !caseId || body?.apply_decision !== true) return null;
    const hasVersion =
      body.expected_case_version !== undefined && body.expected_case_version !== null;
    const expectedCaseVersion = hasVersion ? asInt(body.expected_case_version, 1) : undefined;
    const hasItem = body.item_index !== undefined && body.item_index !== null;
    const itemIndex = hasItem ? asInt(body.item_index, 0) : undefined;
    if (expectedCaseVersion === null || itemIndex === null) return null;
    return { documentId, caseId, expectedCaseVersion, itemIndex };
  },
  apply: async ({ token, householdId }, input) => {
    // Koerper wie params.body: item_index nur bei Sammelabrechnungen.
    await linkReimbursementDocumentCase(token, householdId, input.documentId, input.caseId, {
      apply_decision: true,
      ...(input.expectedCaseVersion !== undefined
        ? { expected_case_version: input.expectedCaseVersion }
        : {}),
      ...(input.itemIndex !== undefined ? { item_index: input.itemIndex } : {}),
    });
    return NO_NOTE;
  },
  invalidate: ["reimbursement*", "review-inbox", "overview-report"],
};

/** Ziele, die das Werkzeug fuer `link_document` anbietet (docs/THEA.md 4.3). */
const LINK_DOCUMENT_TARGETS: ReadonlySet<string> = new Set([
  "contract",
  "insurance_policy",
  "insurance_claim",
  "transaction",
  "dish",
  "funding_program_version",
]);

const linkDocument: ProposalSpec<{
  documentId: string;
  entityType: EntityType;
  entityId: string;
}> = {
  label: "Dokument verknüpfen",
  endpoint: "POST /v1/documents/{document_id}/links",
  parse: (params) => {
    const { path, body } = parts(params);
    const documentId = asId(path?.document_id);
    const entityId = asId(body?.entity_id);
    const entityType =
      typeof body?.entity_type === "string" && LINK_DOCUMENT_TARGETS.has(body.entity_type)
        ? (body.entity_type as EntityType)
        : null;
    if (!documentId || !entityId || !entityType) return null;
    return { documentId, entityType, entityId };
  },
  apply: async ({ token, householdId }, input) => {
    // `role` bleibt weg (Register); 201 neu, 200 bestand schon - beides 2xx.
    await createDocumentLink(token, householdId, input.documentId, {
      entity_type: input.entityType,
      entity_id: input.entityId,
    });
    return NO_NOTE;
  },
  // Dokumente samt Verknuepfungslisten, die Vertragspruefung ("contract-…")
  // und die Ziele selbst.
  invalidate: ["household-documents", "contract*", "insurance*", "transaction*"],
};

const addToCollection: ProposalSpec<{
  collectionId: string;
  documentId: string;
}> = {
  label: "Dokument in Akte ablegen",
  endpoint: "PUT /v1/documents/collections/{collection_id}/documents/{document_id}",
  parse: (params) => {
    const { path, body } = parts(params);
    const collectionId = asId(path?.collection_id);
    const documentId = asId(path?.document_id);
    const rawBody = asRecord(params)?.body;
    if (
      !collectionId ||
      !documentId ||
      (rawBody !== undefined && (!body || Object.keys(body).length > 0))
    )
      return null;
    return { collectionId, documentId };
  },
  apply: async ({ token, householdId }, input) => {
    await addDocumentToCollection(token, householdId, input.collectionId, input.documentId);
    return NO_NOTE;
  },
  invalidate: ["household-documents"],
};

/** Ziele einer Verknuepfung beim Ablegen (HouseholdDocumentFilingLinkSuggestion). */
const FILING_LINK_TARGETS: ReadonlySet<string> = new Set([
  "contract",
  "insurance_policy",
  "transaction",
]);
/** Wie HouseholdDocumentReviewChanges (schemas/household_document.py). */
const FILING_TITLE_MAX = 200;
const FILING_TAG_LIMIT = 20;
const FILING_TAG_MAX_LENGTH = 48;
const FILING_COLLECTIONS_MAX = 10;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function parseFilingChanges(value: unknown): DocumentReviewChanges | null {
  const record = asRecord(value);
  if (
    !record ||
    !onlyKeys(record, ["expected_updated_at", "title", "add_tags", "link", "collection_ids"])
  )
    return null;
  const expected = record.expected_updated_at;
  if (typeof expected !== "string" || !ISO_TIMESTAMP.test(expected)) return null;
  const changes: DocumentReviewChanges = { expected_updated_at: expected };
  if (record.title !== undefined) {
    const title = record.title;
    if (typeof title !== "string" || !title.trim() || title.length > FILING_TITLE_MAX) return null;
    changes.title = title;
  }
  if (record.add_tags !== undefined) {
    const tags = record.add_tags;
    if (
      !Array.isArray(tags) ||
      tags.length === 0 ||
      tags.length > FILING_TAG_LIMIT ||
      !tags.every(
        (tag) => typeof tag === "string" && tag.trim() && tag.length <= FILING_TAG_MAX_LENGTH,
      )
    )
      return null;
    changes.add_tags = tags as string[];
  }
  if (record.link !== undefined) {
    const link = asRecord(record.link);
    const entityId = asId(link?.entity_id);
    if (
      !link ||
      !onlyKeys(link, ["entity_type", "entity_id"]) ||
      !entityId ||
      typeof link.entity_type !== "string" ||
      !FILING_LINK_TARGETS.has(link.entity_type)
    )
      return null;
    changes.link = { entity_type: link.entity_type as EntityType, entity_id: entityId };
  }
  if (record.collection_ids !== undefined) {
    const ids = record.collection_ids;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > FILING_COLLECTIONS_MAX ||
      !ids.every((id) => asId(id) !== null)
    )
      return null;
    changes.collection_ids = ids as string[];
  }
  return changes;
}

const fileDocument: ProposalSpec<{
  documentId: string;
  changes: DocumentReviewChanges;
}> = {
  label: "Dokument ablegen",
  endpoint: "POST /v1/documents/review",
  parse: (params) => {
    const record = asRecord(params);
    const { body } = parts(params);
    // Keine Pfadparameter; der Koerper genau wie HouseholdDocumentReviewRequest
    // fuer ein einzelnes Dokument im Posteingang.
    if (!record || record.path !== undefined || !body) return null;
    if (!onlyKeys(body, ["document_ids", "state", "changes"]) || body.state !== "filed")
      return null;
    const ids = body.document_ids;
    if (!Array.isArray(ids) || ids.length !== 1) return null;
    const documentId = asId(ids[0]);
    const changes = parseFilingChanges(body.changes);
    if (!documentId || !changes) return null;
    return { documentId, changes };
  },
  apply: async ({ token, householdId }, input) => {
    await reviewDocuments(token, householdId, {
      document_ids: [input.documentId],
      state: "filed",
      changes: input.changes,
    });
    return NO_NOTE;
  },
  // Posteingang, Akten und Verknuepfungslisten sowie die moeglichen Ziele.
  invalidate: ["household-documents", "contract*", "insurance*", "transaction*"],
};

/** Wie FILING_REQUEST_MAX_DOCUMENTS (schemas/household_document_ai.py). */
const FILING_REQUEST_MAX_DOCUMENTS = 500;

/** params.path fehlt oder ist leer: diese Arten haben keine Pfadparameter. */
function noPathParams(params: AssistantProposal["params"]): boolean {
  const raw = asRecord(params)?.path;
  if (raw === undefined) return true;
  const path = asRecord(raw);
  return path !== null && Object.keys(path).length === 0;
}

/** 1 bis 500 IDs ohne Doppelte, alle im strengen ID-Format. */
function asIdList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > FILING_REQUEST_MAX_DOCUMENTS)
    return null;
  const ids = value.map(asId);
  if (ids.some((id) => id === null)) return null;
  return [...new Set(ids as string[])];
}

const startDocumentFiling: ProposalSpec<DocumentFilingRequest> = {
  label: "KI-Ablage starten",
  endpoint: "POST /v1/documents/ai-filing/requests",
  parse: (params) => {
    const { body } = parts(params);
    // Koerper genau wie DocumentFilingRequest: genau eine Auswahl.
    if (!noPathParams(params) || !body) return null;
    if (!onlyKeys(body, ["document_ids", "collection_id", "include_subfolders", "inbox"]))
      return null;
    const request: DocumentFilingRequest = {};
    if (body.document_ids !== undefined) {
      const ids = asIdList(body.document_ids);
      if (!ids) return null;
      request.document_ids = ids;
    }
    if (body.collection_id !== undefined) {
      const collectionId = asId(body.collection_id);
      if (!collectionId) return null;
      request.collection_id = collectionId;
    }
    if (body.include_subfolders !== undefined) {
      if (typeof body.include_subfolders !== "boolean" || !request.collection_id) return null;
      request.include_subfolders = body.include_subfolders;
    }
    if (body.inbox !== undefined) {
      if (typeof body.inbox !== "boolean") return null;
      if (body.inbox) request.inbox = true;
    }
    const chosen = [request.document_ids, request.collection_id, request.inbox].filter(
      (value) => value !== undefined,
    );
    return chosen.length === 1 ? request : null;
  },
  apply: async ({ token, householdId }, input) => {
    const result = await requestFiling(token, householdId, input);
    return {
      note:
        result.requested > 0
          ? `KI-Ablage gestartet – ${documentCountLabel(result.requested)} angefragt.`
          : "Kein Dokument angefragt: Für diese Auswahl gibt es gerade nichts, was die KI-Ablage bearbeiten kann.",
    };
  },
  // Dokumente (Stand "wartet auf die KI-Ablage") und die KI-Warteschlange.
  invalidate: ["household-documents", "ai-task*"],
};

const moveToCollection: ProposalSpec<{
  document_ids: string[];
  collection_id: string;
  from_collection_id?: string;
}> = {
  label: "In Akte verschieben",
  endpoint: "POST /v1/documents/organize/move",
  parse: (params) => {
    const { body } = parts(params);
    if (!noPathParams(params) || !body) return null;
    if (!onlyKeys(body, ["document_ids", "collection_id", "from_collection_id"])) return null;
    const documentIds = asIdList(body.document_ids);
    const collectionId = asId(body.collection_id);
    if (!documentIds || !collectionId) return null;
    if (body.from_collection_id === undefined || body.from_collection_id === null) {
      return { document_ids: documentIds, collection_id: collectionId };
    }
    const fromCollectionId = asId(body.from_collection_id);
    if (!fromCollectionId) return null;
    return {
      document_ids: documentIds,
      collection_id: collectionId,
      from_collection_id: fromCollectionId,
    };
  },
  apply: async ({ token, householdId }, input) => {
    const result = await moveDocuments(token, householdId, input);
    const verb = input.from_collection_id ? "verschoben" : "abgelegt";
    const sentences: string[] = [];
    if (result.moved > 0) sentences.push(`${documentCountLabel(result.moved)} ${verb}.`);
    if (result.unchanged > 0)
      sentences.push(
        `${documentCountLabel(result.unchanged)} ${result.unchanged === 1 ? "lag" : "lagen"} schon dort.`,
      );
    if (result.skipped.length > 0)
      sentences.push(
        `${documentCountLabel(result.skipped.length)} übersprungen (nicht verwaltbar oder passt nicht zur Akte).`,
      );
    return { note: sentences.length ? sentences.join(" ") : "Nichts geändert." };
  },
  // Akten, Posteingang und Zugehoerigkeiten.
  invalidate: ["household-documents"],
};

/** Register Art -> Aufruf (docs/THEA.md 4.3). Neue Arten auch dort eintragen. */
export const PROPOSAL_REGISTER = {
  set_category: setCategory,
  assign_contract: assignContract,
  allocate_reimbursement: allocateReimbursement,
  link_document_case: linkDocumentCase,
  link_document: linkDocument,
  add_document_to_collection: addToCollection,
  file_document: fileDocument,
  start_document_filing: startDocumentFiling,
  move_documents_to_collection: moveToCollection,
} as const;

export type KnownProposalKind = keyof typeof PROPOSAL_REGISTER;

function specOf(kind: string): ProposalSpec<unknown> | null {
  return Object.prototype.hasOwnProperty.call(PROPOSAL_REGISTER, kind)
    ? (PROPOSAL_REGISTER[kind as KnownProposalKind] as unknown as ProposalSpec<unknown>)
    : null;
}

export type ProposalReadiness =
  | {
      ok: true;
      label: string;
      endpoint: string;
      run: (ctx: ProposalApplyContext) => Promise<ProposalApplyResult>;
    }
  | { ok: false; reason: string };

/**
 * Kann die Web-App diese Karte uebernehmen? Liefert den fertigen Aufruf oder
 * den Grund, warum es keinen Knopf gibt.
 */
export function prepareProposal(
  proposal: Pick<AssistantProposal, "kind" | "params">,
): ProposalReadiness {
  const spec = specOf(proposal.kind);
  if (!spec) {
    return {
      ok: false,
      reason:
        "Diese Art von Vorschlag kennt die Web-App noch nicht. Du kannst die Änderung über die Verweise selbst vornehmen.",
    };
  }
  const input = spec.parse(proposal.params ?? {});
  if (input === null) {
    return {
      ok: false,
      reason:
        "Der Vorschlag ist unvollständig und lässt sich nicht automatisch übernehmen. Du kannst die Änderung über die Verweise selbst vornehmen.",
    };
  }
  return {
    ok: true,
    label: spec.label,
    endpoint: spec.endpoint,
    run: (ctx) => spec.apply(ctx, input),
  };
}

/** Query-Key-Wurzeln, die nach dem Uebernehmen einer Art neu geladen werden. */
export function proposalInvalidationRoots(kind: string): readonly string[] {
  return specOf(kind)?.invalidate ?? [];
}

/** Trifft ein Query-Key eine der Wurzeln ("x*" = Praefix)? */
export function matchesInvalidationRoots(
  queryKey: readonly unknown[],
  roots: readonly string[],
): boolean {
  const head = queryKey[0];
  if (typeof head !== "string") return false;
  return roots.some((root) =>
    root.endsWith("*") ? head.startsWith(root.slice(0, -1)) : head === root,
  );
}

// ---------------------------------------------------------------------------
// Fehler beim Uebernehmen verstaendlich machen
// ---------------------------------------------------------------------------

const ERROR_TEXTS: Record<string, string> = {
  version_conflict:
    "Der Stand hat sich geändert: Die Buchung wurde seit dem Vorschlag bearbeitet. Öffne die Buchung oder frag Thea noch einmal.",
  transaction_archived: "Die Buchung wurde inzwischen gelöscht.",
  transaction_has_multiple_splits:
    "Die Buchung ist inzwischen aufgeteilt. Eine Gesamtkategorie würde die Aufteilung überschreiben – bitte die Splits direkt bearbeiten.",
  category_inactive:
    "Die Kategorie ist inzwischen archiviert und kann nicht mehr zugeordnet werden.",
  contract_transaction_not_found:
    "Die Buchung gibt es nicht mehr oder sie ist nicht mehr sichtbar.",
  contract_not_found: "Den Vertrag gibt es nicht mehr.",
  transaction_overallocated:
    "Die Buchung ist schon vollständig zugeordnet – möglicherweise auch Fällen von Personen, die du nicht siehst. Es wurde nichts zugeordnet.",
  transaction_allocation_invalid: "Diese Zuordnung ist nicht (mehr) zulässig.",
  transaction_allocation_currency_mismatch: "Buchung und Fall haben unterschiedliche Währungen.",
  reimbursement_case_changed:
    "Der Fall wurde seit dem Vorschlag geändert. Bitte die Zuordnung im Fall prüfen oder Thea noch einmal fragen.",
  statement_item_already_linked: "Diese Position der Abrechnung ist schon einem Fall zugeordnet.",
  household_role_readonly:
    "Du darfst in diesem Haushalt nur lesen – Übernehmen braucht Schreibrecht.",
  assistant_proposal_settled:
    "Diese Karte ist schon entschieden (vielleicht in einem anderen Fenster). Der aktuelle Stand wird geladen.",
  assistant_not_found: "Diese Karte gibt es nicht mehr.",
  household_document_not_found: "Das Dokument gibt es nicht mehr oder es ist nicht mehr sichtbar.",
  household_document_link_target_not_found:
    "Das Ziel der Verknüpfung gibt es nicht mehr oder es ist nicht mehr sichtbar.",
  household_document_collection_not_found:
    "Die Akte gibt es nicht mehr oder sie ist nicht mehr sichtbar.",
  household_document_collection_smart_membership:
    "Diese Akte ist intelligent (über Filter befüllt) und hat keine von Hand abgelegten Dokumente.",
  household_document_collection_scope: "Eine private Akte nimmt nur Belege ihrer Person auf.",
  collection_scope_mismatch:
    "Das Dokument gehört zu keiner oder einer anderen Person als diese private Akte.",
  household_document_review_conflict:
    "Das Dokument wurde seit dem Vorschlag geändert. Prüfe es auf der Dokumentseite oder frag Thea noch einmal.",
  household_document_not_finished:
    "Das Dokument wird noch gelesen. Bitte versuch es gleich noch einmal.",
  household_document_tags_full:
    "Das Dokument hat schon zu viele Tags. Bitte wähle die Vorschläge auf der Dokumentseite selbst aus.",
};

/** Maschinenlesbare Kennung eines Fehlers: code aus {detail: {code}}, sonst ein detail-Wort. */
export function proposalErrorCode(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code) return error.code;
  if (error.detail && /^[a-z][a-z0-9_]*$/.test(error.detail)) return error.detail;
  return null;
}

/** Deutscher Klartext fuer einen Fehler beim Uebernehmen, Verwerfen oder Melden. */
export function describeProposalError(error: unknown): string {
  const code = proposalErrorCode(error);
  if (code) {
    const known = ERROR_TEXTS[code];
    if (known) return `${known} (Kennung: ${code})`;
    if (code.startsWith("statement_")) {
      return `Die Abrechnung passt nicht zu diesem Fall. (Kennung: ${code})`;
    }
  }
  if (error instanceof ApiError) {
    if (error.isNetworkError) return error.message;
    if (error.status === 404 && !code) {
      return "Ein beteiligter Datensatz ist nicht mehr da oder nicht mehr sichtbar.";
    }
    if (error.status === 409 && !code) {
      return "Die Änderung passt nicht mehr zum aktuellen Stand. Bitte die Verweise prüfen.";
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
