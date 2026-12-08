import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DocumentCollection,
  DocumentCollectionCreate,
  DocumentCollectionUpdate,
  DocumentFilingSuggestions,
  DocumentMetadataSuggestion,
  DocumentReviewInput,
  HouseholdDocumentDetail,
  HouseholdDocumentExtraction,
  HouseholdDocumentListItem,
  HouseholdDocumentUpdate,
} from "../lib/documentsApi";
import { DokumentePage } from "../pages/DokumentePage";
import { documentSummaryQueryKey } from "../lib/documentsApi";

/**
 * Dokumente-Seite (Haushalts-DMS, docs/THEA.md 4.5). Gefaelscht wird `fetch`
 * und nicht die Datenschicht: geprueft wird auch, WAS die Seite schickt
 * (Upload als multipart mit Typ, Bestaetigung mit den vollstaendigen Feldern).
 */

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token" }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { household_id: "household-1", name: "Test", role: "owner" },
    dateFormat: "de",
  }),
}));

function baseDocument(
  overrides: Partial<HouseholdDocumentListItem> = {},
): HouseholdDocumentListItem {
  return {
    id: "doc-miete",
    title: "Mietvertrag Wohnung",
    doc_type: "contract",
    doc_type_source: "rule",
    original_filename: "mietvertrag.pdf",
    mime_type: "application/pdf",
    size_bytes: 240_000,
    sha256: "sha-miete",
    page_count: 3,
    status: "ready",
    error: null,
    document_date: "2024-03-01",
    notes: null,
    tags: [],
    supersedes_id: null,
    uploaded_by: "user-1",
    processed_at: "2026-11-01T10:05:00Z",
    filed_at: null,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:05:00Z",
    is_superseded: false,
    link_count: 1,
    ...overrides,
  };
}

function detail(overrides: Partial<HouseholdDocumentDetail> = {}): HouseholdDocumentDetail {
  const { search_rank: _r, search_snippet: _s, search_pages: _p, ...plain } = baseDocument();
  return {
    ...plain,
    links: [
      {
        id: "link-1",
        document_id: "doc-miete",
        entity_type: "contract",
        entity_id: "contract-miete",
        role: null,
        entity_label: "Wohnungsmiete",
        created_by: "user-1",
        created_at: "2026-11-01T10:06:00Z",
      },
    ],
    duplicates: [],
    superseded_by: [],
    pages: [
      {
        page_number: 1,
        method: "pdf_text",
        rotation: 0,
        width: 595,
        height: 842,
        word_count: 400,
        warnings: [],
      },
      {
        page_number: 2,
        method: "pdf_text",
        rotation: 0,
        width: 595,
        height: 842,
        word_count: 380,
        warnings: [],
      },
      {
        page_number: 3,
        method: "pdf_text",
        rotation: 0,
        width: 595,
        height: 842,
        word_count: 120,
        warnings: [],
      },
    ],
    ...overrides,
  };
}

function extraction(
  overrides: Partial<HouseholdDocumentExtraction> = {},
): HouseholdDocumentExtraction {
  return {
    id: "extraction-1",
    document_id: "doc-miete",
    extractor_version: "1",
    status: "proposed",
    reason: null,
    doc_type_guess: "contract",
    doc_type_source: "rule",
    model_name: "gemma-4",
    fields: {
      provider: "Hausverwaltung Nord",
      contract_number: "MV-2024-17",
      amount_minor: 95000,
      interval: "monthly",
      start_date: "2024-04-01",
      minimum_term_months: null,
      notice_period_days: 90,
      notice_period_text: "drei Monate zum Monatsende",
      price_guarantee_until: null,
      next_cancellation_date: null,
    },
    field_evidence: {
      _pages: [{ page_number: 1, rotation: 0 }],
      provider: {
        source: "ai",
        locations: [{ page_number: 1, box: [0.1, 0.1, 0.4, 0.13], method: "pdf_text" }],
      },
      amount_minor: {
        source: "ai",
        locations: [{ page_number: 2, box: [0.5, 0.4, 0.7, 0.43], method: "pdf_text" }],
      },
    },
    warnings: ["field_unverified:start_date"],
    confirmed_fields: null,
    corrections: {},
    confirmed_by: null,
    confirmed_at: null,
    created_at: "2026-11-01T10:05:00Z",
    ...overrides,
  };
}

interface Call {
  method: string;
  path: string;
  search: URLSearchParams;
  body: BodyInit | null | undefined;
}

let calls: Call[] = [];
let listItems: HouseholdDocumentListItem[] = [];
let currentExtraction: HouseholdDocumentExtraction | null = null;
let detailById: Record<string, HouseholdDocumentDetail> = {};
let documentsOffline = false;
let filingSuggestions: Record<string, DocumentFilingSuggestions> = {};
let reviewFailure: string | null = null;
let collections: DocumentCollection[] = [];
let collectionMembers: Record<string, Set<string>> = {};
let filingSettings: Record<string, unknown> | null = null;

function subtreeIds(rootId: string): string[] {
  const children = collections.filter((entry) => entry.parent_id === rootId);
  return [rootId, ...children.flatMap((child) => subtreeIds(child.id))];
}

function collectionContains(
  collection: DocumentCollection,
  item: HouseholdDocumentListItem,
  includeSubfolders = false,
) {
  if (collection.kind === "manual") {
    const ids = includeSubfolders ? subtreeIds(collection.id) : [collection.id];
    return ids.some((id) => collectionMembers[id]?.has(item.id) ?? false);
  }
  return (
    (!collection.tag ||
      item.tags.some((tag) => tag.toLowerCase() === collection.tag?.toLowerCase())) &&
    (!collection.doc_type || item.doc_type === collection.doc_type) &&
    (!collection.query || item.title.toLowerCase().includes(collection.query.toLowerCase()))
  );
}

function pathOf(collection: DocumentCollection): { id: string; name: string }[] {
  const parent = collections.find((entry) => entry.id === collection.parent_id);
  return parent ? [...pathOf(parent), { id: parent.id, name: parent.name }] : [];
}

function counted(collection: DocumentCollection) {
  return {
    ...collection,
    document_count: listItems.filter((item) => collectionContains(collection, item)).length,
    total_count: listItems.filter((item) => collectionContains(collection, item, true)).length,
    child_count: collections.filter((entry) => entry.parent_id === collection.id).length,
    path: pathOf(collection),
  };
}
const metadataSuggestion: DocumentMetadataSuggestion = {
  title: "Mietvertrag vom März",
  doc_type: "receipt",
  document_date: "2024-03-05",
  tags: ["miete", "Wohnung"],
};

function respond(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(data === undefined ? "" : JSON.stringify(data)),
    blob: () => Promise.resolve(new Blob(["png"], { type: "image/png" })),
  });
}

function installFetch() {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://test.local",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname, search: url.searchParams, body: init?.body });
      const path = url.pathname;

      if (
        documentsOffline &&
        method === "GET" &&
        ["/v1/documents", "/v1/documents/tags", "/v1/documents/summary"].includes(path)
      ) {
        return Promise.reject(new TypeError("Failed to fetch"));
      }

      if (path === "/v1/documents" && method === "GET") {
        const q = url.searchParams.get("q");
        const tag = url.searchParams.get("tag");
        const linkState = url.searchParams.get("link_state");
        const sort = url.searchParams.get("sort");
        const status = url.searchParams.get("status");
        const type = url.searchParams.get("doc_type");
        const reviewState = url.searchParams.get("review_state");
        const collectionId = url.searchParams.get("collection_id");
        const collection = collections.find((entry) => entry.id === collectionId);
        const includeSubfolders = url.searchParams.get("include_subfolders") !== "false";
        const duplicates = url.searchParams.get("duplicates") ?? "hide";
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const found = listItems.filter(
          (item) =>
            (!collectionId ||
              (collection && collectionContains(collection, item, includeSubfolders))) &&
            (duplicates === "include" ||
              (duplicates === "only" ? Boolean(item.duplicate_of_id) : !item.duplicate_of_id)) &&
            (!tag || item.tags.includes(tag)) &&
            (!status || item.status === status) &&
            (!type || item.doc_type === type) &&
            (!reviewState ||
              (reviewState === "inbox" ? item.filed_at === null : item.filed_at !== null)) &&
            (!q || item.id === "doc-miete" || item.title.toLowerCase().includes(q.toLowerCase())) &&
            (!linkState || (linkState === "linked" ? item.link_count > 0 : item.link_count === 0)),
        );
        if (sort === "title_asc") found.sort((a, b) => a.title.localeCompare(b.title));
        return respond({
          items: found.slice(offset, offset + limit).map((item) =>
            q && item.id === "doc-miete"
              ? {
                  ...item,
                  search_rank: 0.8,
                  search_snippet: "… die «Kündigungsfrist» beträgt drei Monate …",
                  search_pages: [2],
                }
              : item,
          ),
          total: found.length,
          limit,
          offset,
        });
      }
      if (path === "/v1/documents/ai-filing/settings" && method === "GET") {
        return filingSettings ? respond(filingSettings) : respond({ detail: "not_found" }, 404);
      }
      if (path === "/v1/documents/ai-filing/runs" && method === "GET") {
        return respond({ items: [] });
      }
      if (path === "/v1/ai/settings" && method === "GET") {
        return respond({
          is_enabled: true,
          provider: "local",
          providers: [
            { id: "local", name: "Lokales Modell", leaves_house: false, key_required: false },
          ],
          privacy: { leaves_home: false, target: null },
        });
      }
      if (path === "/v1/documents/tags" && method === "GET") {
        return respond([...new Set(listItems.flatMap((item) => item.tags))].sort());
      }
      if (path === "/v1/documents/reminders" && method === "GET") {
        return respond({
          items: [],
          total: 0,
          overdue_count: 0,
          upcoming_count: 0,
          today: "2026-11-29",
          until: null,
        });
      }
      if (path === "/v1/documents/collections") {
        if (method === "GET") {
          const docId = url.searchParams.get("document_id");
          const item = listItems.find((entry) => entry.id === docId);
          return respond(
            collections
              .filter((collection) => !docId || (item && collectionContains(collection, item)))
              .map(counted),
          );
        }
        if (method === "POST") {
          const body = JSON.parse(String(init?.body)) as DocumentCollectionCreate;
          const created: DocumentCollection = {
            name: body.name,
            kind: body.kind,
            id: `akte-${collections.length + 1}`,
            description: body.description ?? null,
            tag: body.tag ?? null,
            doc_type: body.doc_type ?? null,
            query: body.query ?? null,
            parent_id: body.parent_id ?? null,
            document_count: 0,
            created_at: "2026-11-29T12:00:00Z",
            updated_at: "2026-11-29T12:00:00Z",
          };
          collections.push(created);
          return respond(counted(created), 201);
        }
      }
      const membershipMatch = path.match(
        /^\/v1\/documents\/collections\/([^/]+)\/documents\/([^/]+)$/,
      );
      if (membershipMatch) {
        const id = membershipMatch[1]!;
        const docId = membershipMatch[2]!;
        const members = (collectionMembers[id] ??= new Set());
        if (method === "PUT") members.add(docId);
        else if (method === "DELETE") members.delete(docId);
        return respond(undefined, 204);
      }
      const collectionMatch = path.match(/^\/v1\/documents\/collections\/([^/]+)$/);
      if (collectionMatch) {
        const id = collectionMatch[1]!;
        const collection = collections.find((entry) => entry.id === id);
        if (!collection) return respond({ detail: "household_document_collection_not_found" }, 404);
        if (method === "PATCH") {
          const updated = {
            ...collection,
            ...(JSON.parse(String(init?.body)) as DocumentCollectionUpdate),
          };
          collections = collections.map((entry) => (entry.id === id ? updated : entry));
          return respond(counted(updated));
        }
        if (method === "DELETE") {
          collections = collections.filter((entry) => entry.id !== id);
          delete collectionMembers[id];
          return respond(undefined, 204);
        }
      }
      if (path === "/v1/documents/summary" && method === "GET") {
        const inbox = listItems.filter((item) => item.filed_at === null);
        return respond({
          total: listItems.length,
          inbox: inbox.length,
          inbox_ready: inbox.filter((item) => item.status === "ready").length,
          inbox_waiting: inbox.filter(
            (item) => item.status === "pending" || item.status === "processing",
          ).length,
          inbox_failed: inbox.filter((item) => item.status === "failed").length,
          failed: listItems.filter((item) => item.status === "failed").length,
          duplicates: listItems.filter((item) => item.duplicate_of_id).length,
        });
      }
      if (path === "/v1/documents/review" && method === "POST") {
        const body = JSON.parse(String(init?.body)) as DocumentReviewInput;
        if (reviewFailure) return respond({ detail: reviewFailure }, 409);
        const chosen = listItems.filter((item) => body.document_ids.includes(item.id));
        if (chosen.length !== body.document_ids.length)
          return respond({ detail: "household_document_not_found" }, 404);
        if (
          body.state === "filed" &&
          chosen.some((item) => !item.filed_at && ["pending", "processing"].includes(item.status))
        )
          return respond({ detail: "household_document_not_finished" }, 409);
        const updated = chosen.map((item) => ({
          ...item,
          filed_at: body.state === "filed" ? "2026-11-29T11:00:00Z" : null,
          updated_at: "2026-11-29T11:00:00Z",
          title: body.changes?.title ?? item.title,
          tags: [...new Set([...item.tags, ...(body.changes?.add_tags ?? [])])],
        }));
        listItems = listItems.map((item) => updated.find((next) => next.id === item.id) ?? item);
        for (const item of updated)
          if (detailById[item.id]) detailById[item.id] = { ...detailById[item.id]!, ...item };
        return respond({
          items: updated.map(({ id, filed_at, updated_at, title, tags }) => ({
            id,
            filed_at,
            updated_at,
            title,
            tags,
          })),
        });
      }
      const filingMatch = path.match(/^\/v1\/documents\/([^/]+)\/filing-suggestions$/);
      if (filingMatch && method === "GET")
        return respond(filingSuggestions[filingMatch[1]!] ?? { title: null, tags: [], link: null });
      if (/^\/v1\/documents\/[^/]+\/metadata\/suggest$/.test(path) && method === "POST") {
        return respond(metadataSuggestion);
      }
      if (path === "/v1/documents" && method === "POST") {
        const form = init?.body as FormData;
        const file = form.get("file") as File;
        const isCopy = file.name.startsWith("kopie");
        const created = detail({
          id: isCopy ? "doc-kopie" : "doc-neu",
          title: file.name.replace(/\.[^.]+$/, ""),
          original_filename: file.name,
          status: "pending",
          links: [],
        });
        listItems = [...listItems, created];
        detailById[created.id] = created;
        // Mit Akte legt der Server die Mitgliedschaft in derselben Transaktion an.
        const collectionId = form.get("collection_id");
        if (typeof collectionId === "string") {
          (collectionMembers[collectionId] ??= new Set()).add(created.id);
        }
        return respond(
          {
            document: created,
            duplicate: isCopy,
            duplicates: isCopy
              ? [
                  {
                    id: "doc-miete",
                    title: "Mietvertrag Wohnung",
                    status: "ready",
                    created_at: "2026-11-01T10:00:00Z",
                  },
                ]
              : [],
          },
          201,
        );
      }
      const pageMatch = path.match(/^\/v1\/documents\/([^/]+)\/pages\/(\d+)$/);
      if (pageMatch) return respond(undefined);
      const extractionConfirm = path.match(/^\/v1\/documents\/([^/]+)\/extraction\/confirm$/);
      if (extractionConfirm && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { fields: Record<string, unknown> };
        currentExtraction = extraction({
          status: "confirmed",
          confirmed_fields: body.fields,
          confirmed_at: "2026-11-28T09:00:00Z",
        });
        return respond(currentExtraction);
      }
      if (/^\/v1\/documents\/[^/]+\/extraction$/.test(path)) {
        return currentExtraction
          ? respond(currentExtraction)
          : respond({ detail: "household_document_extraction_not_found" }, 404);
      }
      const detailMatch = path.match(/^\/v1\/documents\/([^/]+)$/);
      if (detailMatch) {
        const id = decodeURIComponent(detailMatch[1] ?? "");
        if (method === "DELETE") {
          listItems = listItems.filter((item) => item.id !== id);
          delete detailById[id];
          return respond(undefined, 204);
        }
        const found = detailById[id];
        if (found && method === "PATCH") {
          const input = JSON.parse(String(init?.body)) as HouseholdDocumentUpdate;
          const updated = { ...found, ...input };
          detailById[id] = updated;
          listItems = listItems.map((item) => (item.id === id ? updated : item));
          return respond(updated);
        }
        return found ? respond(found) : respond({ detail: "household_document_not_found" }, 404);
      }
      return respond([]);
    }),
  );
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderAt(path = "/dokumente") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <DokumentePage />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...rendered, client };
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

describe("DokumentePage", () => {
  beforeEach(() => {
    listItems = [baseDocument()];
    detailById = { "doc-miete": detail() };
    currentExtraction = extraction();
    documentsOffline = false;
    filingSuggestions = {};
    reviewFailure = null;
    collections = [];
    collectionMembers = {};
    filingSettings = null;
    // Gespeicherte Ansichten (etwa der eingeklappte Akten-Baum) nicht in den
    // nächsten Test mitnehmen.
    window.localStorage.clear();
    installFetch();
    URL.createObjectURL = vi.fn(() => "blob:seite");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("legt eine vorbefüllte Akte erst nach Bestätigung an und verwaltet die Dokumentreferenzen", async () => {
    const user = userEvent.setup();
    renderAt("/dokumente?new_collection=1&collection_name=KfW%20Hausbau");
    expect(await screen.findByLabelText("Name der Akte")).toHaveValue("KfW Hausbau");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Akte anlegen" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("/dokumente?collection_id=akte-1"),
    );
    expect(await screen.findByText("Diese Akte ist noch leer")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Dokument hinzufügen/ }));
    await user.click(
      await screen.findByRole("button", { name: "Mietvertrag Wohnung zur Akte hinzufügen" }),
    );
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === "PUT" &&
            call.path === "/v1/documents/collections/akte-1/documents/doc-miete",
        ),
      ).toBe(true),
    );
    await user.click(screen.getByRole("button", { name: "Fertig" }));
    await user.click(await screen.findByRole("button", { name: /Mietvertrag Wohnung/ }));
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    expect(await within(panel).findByRole("link", { name: "KfW Hausbau" })).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Aus Akte KfW Hausbau entfernen" }));
    await waitFor(() =>
      expect(within(panel).queryByRole("link", { name: "KfW Hausbau" })).not.toBeInTheDocument(),
    );
    expect(listItems).toHaveLength(1);
    expect(collectionMembers["akte-1"]?.size).toBe(0);
  });

  it("filtert eine intelligente Akte und speichert geänderte Kriterien ohne Typwechsel", async () => {
    const user = userEvent.setup();
    listItems = [
      baseDocument({ tags: ["Haus"] }),
      baseDocument({
        id: "doc-rechnung",
        title: "Baurechnung",
        doc_type: "invoice",
        tags: ["Haus"],
      }),
    ];
    renderAt();
    await user.click(screen.getByRole("button", { name: "+ Neue Akte" }));
    await user.type(screen.getByLabelText("Name der Akte"), "Hausverträge");
    await user.selectOptions(screen.getByLabelText("Art"), "smart");
    expect(screen.getByRole("button", { name: "Akte anlegen" })).toBeDisabled();
    await user.type(screen.getByLabelText("Tag"), "Haus");
    await user.selectOptions(screen.getByLabelText("Dokumenttyp"), "contract");
    await user.click(screen.getByRole("button", { name: "Akte anlegen" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("collection_id=akte-1"),
    );
    expect(await screen.findByRole("button", { name: /Mietvertrag Wohnung/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Baurechnung/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Dokument hinzufügen/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Akte bearbeiten" }));
    await user.selectOptions(screen.getByLabelText("Dokumenttyp"), "");
    await user.click(screen.getByRole("button", { name: "Änderungen speichern" }));
    expect(await screen.findByRole("button", { name: /Baurechnung/ })).toBeInTheDocument();
    const patch = calls.find(
      (call) => call.method === "PATCH" && call.path.endsWith("collections/akte-1"),
    );
    const payload = JSON.parse(String(patch?.body));
    expect(payload.doc_type).toBeNull();
    expect(payload.kind).toBeUndefined();
  });

  it("zeigt den Aktenpfad, bezieht Unterakten ein und legt Unterakten an", async () => {
    const user = userEvent.setup();
    const akte = (id: string, name: string, parent_id: string | null = null) => ({
      id,
      name,
      kind: "manual" as const,
      description: null,
      doc_type: null,
      tag: null,
      query: null,
      parent_id,
      document_count: 0,
      created_at: "2026-11-29",
      updated_at: "2026-11-29",
    });
    collections = [akte("haus", "Haus"), akte("strom", "Strom", "haus")];
    listItems = [
      baseDocument({ id: "doc-haus", title: "Grundsteuer", filed_at: "2026-11-02T10:00:00Z" }),
      baseDocument({ id: "doc-strom", title: "Abschlag Strom", filed_at: "2026-11-02T10:00:00Z" }),
    ];
    collectionMembers = { haus: new Set(["doc-haus"]), strom: new Set(["doc-strom"]) };
    renderAt("/dokumente?collection_id=strom");
    const path = await screen.findByRole("navigation", { name: "Aktenpfad" });
    await waitFor(() =>
      expect(within(path).getByRole("button", { name: "Haus" })).toBeInTheDocument(),
    );
    expect(within(path).getByText("Strom")).toHaveAttribute("aria-current", "page");
    await user.click(within(path).getByRole("button", { name: "Haus" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("collection_id=haus"),
    );
    expect(await screen.findByRole("button", { name: /Abschlag Strom/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Grundsteuer/ })).toBeInTheDocument();

    const subfolders = screen.getByRole("checkbox", { name: "Unterakten einbeziehen (1)" });
    expect(subfolders).toBeChecked();
    await user.click(subfolders);
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("subfolders=0"));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Abschlag Strom/ })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: /Grundsteuer/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "+ Unterakte" }));
    expect(screen.getByLabelText("Übergeordnete Akte")).toHaveValue("haus");
    await user.type(screen.getByLabelText("Name der Akte"), "Gas");
    await user.click(screen.getByRole("button", { name: "Akte anlegen" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("collection_id=akte-3"),
    );
    const post = calls.find(
      (call) => call.method === "POST" && call.path === "/v1/documents/collections",
    );
    expect(JSON.parse(String(post?.body))).toMatchObject({ name: "Gas", parent_id: "haus" });
    expect(
      within(screen.getByRole("navigation", { name: "Aktenpfad" })).getByRole("button", {
        name: "Haus",
      }),
    ).toBeInTheDocument();

    const tree = screen.getByRole("tree", { name: "Akten" });
    await user.click(within(tree).getByRole("treeitem", { name: /Strom/ }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("collection_id=strom"),
    );
    const toggle = screen.getByRole("button", { name: /^Akten/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await user.click(toggle);
    expect(screen.queryByRole("tree", { name: "Akten" })).not.toBeInTheDocument();
  });

  it("bietet das Aufräumen mit KI in der Gesamtansicht an und öffnet die KI-Ablage", async () => {
    const user = userEvent.setup();
    filingSettings = {
      enabled: false,
      scope: "new",
      new_folder_share: 0.25,
      enabled_at: null,
      can_change: true,
      pending: 0,
      task_id: null,
    };
    collections = [
      {
        id: "akte-1",
        name: "Rechnungen",
        kind: "manual",
        description: null,
        doc_type: null,
        tag: null,
        query: null,
        document_count: 0,
        created_at: "2026-11-29",
        updated_at: "2026-11-29",
      },
    ];
    renderAt();
    expect(await screen.findByRole("region", { name: "Mit KI aufräumen" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "KI-Ablage" }));
    expect(screen.getByRole("button", { name: "KI-Ablage" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const tree = screen.getByRole("tree", { name: "Akten" });
    await user.click(within(tree).getByRole("treeitem", { name: /Rechnungen/ }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Mit KI aufräumen" })).not.toBeInTheDocument(),
    );
  });

  it("blendet Duplikate aus und zeigt sie in einer eigenen Ansicht", async () => {
    const user = userEvent.setup();
    listItems = [
      baseDocument(),
      baseDocument({
        id: "doc-doppelt",
        title: "Mietvertrag Kopie",
        duplicate_of_id: "doc-miete",
        duplicate_of_title: "Mietvertrag Wohnung",
      }),
    ];
    renderAt();
    expect(await screen.findByRole("button", { name: /Mietvertrag Wohnung/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Mietvertrag Kopie/ })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /Duplikate/ }));
    expect(await screen.findByRole("button", { name: /Mietvertrag Kopie/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Mietvertrag Wohnung/ })).not.toBeInTheDocument();
    expect(screen.getByTitle("Duplikat von „Mietvertrag Wohnung“")).toHaveTextContent("Duplikat");
    expect(
      calls.some(
        (call) => call.path === "/v1/documents" && call.search.get("duplicates") === "only",
      ),
    ).toBe(true);
  });

  it("lädt in eine ausgewählte eigene Akte hoch und löscht später nur die Akte", async () => {
    const user = userEvent.setup();
    collections = [
      {
        id: "akte-1",
        name: "Rechnungen",
        kind: "manual",
        description: null,
        doc_type: null,
        tag: null,
        query: null,
        document_count: 0,
        created_at: "2026-11-29",
        updated_at: "2026-11-29",
      },
    ];
    renderAt("/dokumente?collection_id=akte-1");
    expect(await screen.findByRole("button", { name: "In Akte hochladen" })).toBeInTheDocument();
    await user.upload(
      screen.getByLabelText("Dokumente auswählen"),
      new File(["Test"], "neu.pdf", { type: "application/pdf" }),
    );
    await waitFor(() => expect(collectionMembers["akte-1"]?.has("doc-neu")).toBe(true));
    await user.click(screen.getByRole("button", { name: "Akte löschen" }));
    const confirmation = screen.getByRole("group", { name: "Akte löschen bestätigen" });
    expect(confirmation).toHaveTextContent("Die Originaldokumente bleiben erhalten");
    await user.click(within(confirmation).getByRole("button", { name: "Akte endgültig löschen" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/dokumente"));
    expect(
      await screen.findByText("neu", { selector: ".documents-row-title" }),
    ).toBeInTheDocument();
    expect(
      calls.some((call) => call.method === "DELETE" && call.path === "/v1/documents/doc-neu"),
    ).toBe(false);
  });

  it("aktualisiert eine zunächst leere intelligente Akte, sobald das Auslesen abgeschlossen ist", async () => {
    collections = [
      {
        id: "akte-1",
        name: "KfW",
        kind: "smart",
        description: null,
        doc_type: null,
        tag: "KfW",
        query: null,
        document_count: 0,
        created_at: "2026-11-29",
        updated_at: "2026-11-29",
      },
    ];
    listItems = [baseDocument({ status: "processing", tags: [] })];
    const { client } = renderAt("/dokumente?collection_id=akte-1");
    expect(await screen.findByText("Diese Akte ist noch leer")).toBeInTheDocument();
    const summaryKey = documentSummaryQueryKey("household-1");
    await waitFor(() =>
      expect(client.getQueryData(summaryKey)).toMatchObject({ inbox_waiting: 1 }),
    );
    listItems = [baseDocument({ status: "ready", tags: ["KfW"] })];
    act(() => {
      client.setQueryData(summaryKey, {
        total: 1,
        inbox: 1,
        inbox_waiting: 0,
        inbox_ready: 1,
        inbox_failed: 0,
        failed: 0,
      });
    });
    expect(await screen.findByRole("button", { name: /Mietvertrag Wohnung/ })).toBeInTheDocument();
  });

  it("lädt Dateien mit Typ hoch, zeigt den Fortschritt und meldet Dubletten", async () => {
    const user = userEvent.setup();
    renderAt();
    await screen.findByText("Mietvertrag Wohnung");

    const upload = screen.getByRole("region", { name: "Dokumente hochladen" });
    expect(within(upload).getByRole("button", { name: "Hochladen" })).toBeInTheDocument();
    expect(within(upload).queryByLabelText("Typ")).not.toBeInTheDocument();
    await user.click(within(upload).getByRole("button", { name: "Upload-Optionen" }));
    await user.selectOptions(within(upload).getByLabelText("Typ"), "contract");
    await user.upload(within(upload).getByLabelText("Dokumente auswählen"), [
      new File(["%PDF-1.7"], "neuer-vertrag.pdf", { type: "application/pdf" }),
      new File(["%PDF-1.7"], "kopie-mietvertrag.pdf", { type: "application/pdf" }),
    ]);

    expect(await within(upload).findByText("2 von 2 Dateien fertig")).toBeInTheDocument();
    const posts = calls.filter((call) => call.method === "POST" && call.path === "/v1/documents");
    expect(posts).toHaveLength(2);
    const form = posts[0]?.body as FormData;
    expect((form.get("file") as File).name).toBe("neuer-vertrag.pdf");
    expect(form.get("doc_type")).toBe("contract");

    expect(within(upload).getByText(/Gleicher Inhalt liegt schon vor/)).toHaveTextContent(
      "„Mietvertrag Wohnung“ vom 01.11.2026",
    );
    // Die Liste ist neu geladen und zeigt die neuen Dokumente samt Status.
    expect(await screen.findByRole("button", { name: /neuer-vertrag/ })).toHaveTextContent(
      "Wartet auf Verarbeitung",
    );
  });

  it("nimmt Dateien direkt auf der Arbeitsfläche an und erkennt den Typ standardmäßig selbst", async () => {
    const { container } = renderAt();
    await screen.findByText("Mietvertrag Wohnung");
    const workspace = container.querySelector(".documents-page")!;
    const dataTransfer = {
      types: ["Files"],
      files: [new File(["%PDF-1.7"], "eingang.pdf", { type: "application/pdf" })],
      dropEffect: "none",
    };
    expect(screen.queryByText("Dokumente hier ablegen")).not.toBeInTheDocument();
    fireEvent.dragEnter(workspace, { dataTransfer });
    expect(screen.getByText("Dokumente hier ablegen")).toBeInTheDocument();
    fireEvent.drop(workspace, { dataTransfer });
    expect(screen.queryByText("Dokumente hier ablegen")).not.toBeInTheDocument();
    await screen.findByText("1 von 1 Datei fertig");
    const post = calls.find((call) => call.method === "POST" && call.path === "/v1/documents");
    expect((post?.body as FormData).get("doc_type")).toBeNull();
    expect(await screen.findByRole("button", { name: /^eingang\b/ })).toHaveTextContent(
      "Wartet auf Verarbeitung",
    );
  });

  it("meldet einen abgelehnten Upload verständlich", async () => {
    const user = userEvent.setup();
    renderAt();
    await screen.findByText("Mietvertrag Wohnung");
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockImplementationOnce(
      () =>
        respond(
          { detail: "household_document_unsupported_type" },
          422,
        ) as unknown as Promise<Response>,
    );

    const upload = screen.getByRole("region", { name: "Dokumente hochladen" });
    await user.upload(within(upload).getByLabelText("Dokumente auswählen"), [
      new File(["x"], "foto.pdf", { type: "application/pdf" }),
    ]);
    expect(
      await within(upload).findByText("Nur PDF, JPEG und PNG werden angenommen."),
    ).toBeInTheDocument();
  });

  it("sucht im Volltext und hebt die Trefferstelle im Ausschnitt hervor", async () => {
    const user = userEvent.setup();
    const { container } = renderAt();
    await screen.findByText("Mietvertrag Wohnung");

    await user.type(screen.getByRole("searchbox"), "Kündigungsfrist{Enter}");

    expect(await screen.findByText("1 Treffer für „Kündigungsfrist“")).toBeInTheDocument();
    const marks = container.querySelectorAll("mark.documents-hit");
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveTextContent("Kündigungsfrist");
    // Die Markierung aus «…» steht nicht mehr als Zeichen im Text.
    expect(container.querySelector(".documents-snippet")?.textContent).not.toContain("«");
    expect(screen.getByText("Treffer auf Seite 2")).toBeInTheDocument();
    expect(
      calls.some(
        (call) => call.path === "/v1/documents" && call.search.get("q") === "Kündigungsfrist",
      ),
    ).toBe(true);

    // Ein Klick oeffnet das Dokument auf der Trefferseite.
    await user.click(screen.getByRole("button", { name: /Mietvertrag Wohnung/ }));
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    expect(await within(panel).findByText("Seite 2 von 3")).toBeInTheDocument();
  });

  it("sendet Sortierung und Filter gemeinsam an den Server und findet Tags hinter der ersten Seite", async () => {
    const user = userEvent.setup();
    listItems = Array.from({ length: 50 }, (_, index) =>
      baseDocument({ id: `doc-${index}`, title: `Vertrag ${index}`, sha256: `sha-${index}` }),
    );
    listItems.push(baseDocument({ title: "Archivbeleg", tags: ["Archiv"], link_count: 0 }));
    renderAt();
    await screen.findByText("51 Dokumente");
    expect(screen.queryByText("Archivbeleg")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Filter" }));
    await screen.findByRole("option", { name: "Archiv" });
    await user.selectOptions(screen.getByLabelText("Tag"), "Archiv");
    await user.selectOptions(screen.getByLabelText("Verknüpfung"), "unlinked");
    await user.selectOptions(screen.getByLabelText("Sortieren"), "title_asc");

    await waitFor(() =>
      expect(
        calls.some(
          ({ path, search }) =>
            path === "/v1/documents" &&
            search.get("tag") === "Archiv" &&
            search.get("link_state") === "unlinked" &&
            search.get("sort") === "title_asc",
        ),
      ).toBe(true),
    );
    expect(await screen.findByRole("button", { name: /Archivbeleg/ })).toHaveTextContent("Archiv");
    expect(screen.getByText("1 Dokument")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Filter zurücksetzen" }));
    expect(screen.getByLabelText("Tag")).toHaveValue("");
    expect(screen.getByLabelText("Verknüpfung")).toHaveValue("");
    expect(screen.getByLabelText("Sortieren")).toHaveValue("");
    expect(await screen.findByText("51 Dokumente")).toBeInTheDocument();
  });

  it("zeigt mit den Schnellansichten tatsächlich serverseitig gefilterte Dokumente", async () => {
    const user = userEvent.setup();
    listItems.push(
      baseDocument({
        id: "doc-flug",
        title: "Flugrechnung",
        doc_type: "invoice",
        link_count: 0,
        sha256: "sha-flug",
      }),
      baseDocument({
        id: "doc-scan",
        title: "Fehlerhafter Scan",
        status: "failed",
        error: "ocr_failed",
        sha256: "sha-scan",
      }),
    );
    renderAt();
    await screen.findByText("3 Dokumente");
    const views = screen.getByRole("navigation", { name: "Dokumentansichten" });
    await user.click(within(views).getByRole("button", { name: "Ohne Zuordnung" }));
    await screen.findByText("1 Dokument");
    expect(screen.getByText("Flugrechnung")).toBeInTheDocument();
    expect(screen.queryByText("Mietvertrag Wohnung")).not.toBeInTheDocument();
    expect(calls.some(({ search }) => search.get("link_state") === "unlinked")).toBe(true);

    await user.click(within(views).getByRole("button", { name: "Fehler" }));
    await screen.findByText("Fehlerhafter Scan");
    expect(screen.queryByText("Flugrechnung")).not.toBeInTheDocument();
    expect(
      calls.some(({ search }) => search.get("status") === "failed" && !search.has("link_state")),
    ).toBe(true);
    expect(within(views).getByRole("button", { name: "Fehler" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await user.click(within(views).getByRole("button", { name: "Alle" }));
    expect(await screen.findByText("3 Dokumente")).toBeInTheDocument();
  });

  it("unterscheidet Eingang, abgelegte Dokumente und tatsächlichen Verarbeitungsstand", async () => {
    const user = userEvent.setup();
    listItems.push(
      baseDocument({
        id: "doc-alt",
        title: "Archivierter Beleg",
        filed_at: "2026-11-20T10:00:00Z",
      }),
      baseDocument({ id: "doc-pending", title: "Noch lesender Scan", status: "processing" }),
      baseDocument({
        id: "doc-failed",
        title: "Lesefehler",
        status: "failed",
        error: "ocr_failed",
      }),
    );
    renderAt();
    await screen.findByText("4 Dokumente");
    const views = screen.getByRole("navigation", { name: "Dokumentansichten" });
    await waitFor(() =>
      expect(within(views).getByRole("button", { name: "Posteingang" })).toBeEnabled(),
    );
    expect(within(views).getByRole("button", { name: "Posteingang" })).toHaveTextContent("3");
    await user.click(within(views).getByRole("button", { name: "Posteingang" }));
    await screen.findByText("3 Dokumente");
    expect(screen.getByText("1 bereit · 1 in Verarbeitung · 1 mit Fehler")).toBeInTheDocument();
    expect(screen.queryByText("Archivierter Beleg")).not.toBeInTheDocument();
    expect(calls.some(({ search }) => search.get("review_state") === "inbox")).toBe(true);
    await user.click(within(views).getByRole("button", { name: "Abgelegt" }));
    expect(await screen.findByText("Archivierter Beleg")).toBeInTheDocument();
    expect(screen.queryByText("Mietvertrag Wohnung")).not.toBeInTheDocument();
    expect(calls.some(({ search }) => search.get("review_state") === "filed")).toBe(true);
  });

  it("übernimmt ausgewählte Ablagevorschläge in einer Anfrage und öffnet das nächste bereite Dokument", async () => {
    const user = userEvent.setup();
    const second = detail({ id: "doc-zweit", title: "Zweiter Vertrag", sha256: "sha-zweit" });
    listItems.push(second);
    detailById[second.id] = second;
    filingSuggestions["doc-miete"] = {
      title: "Hausverwaltung Nord – Vertrag",
      tags: ["Wohnen"],
      link: {
        entity_type: "contract",
        entity_id: "contract-miete",
        entity_label: "Miete Nord",
        reason: "provider",
      },
      collections: [
        { collection_id: "folder-wohnen", collection_name: "Wohnung", reason: "title" },
        { collection_id: "folder-belege", collection_name: "Belegakte", reason: "text" },
      ],
    };
    renderAt();
    await screen.findByText("2 Dokumente");
    await user.click(screen.getByRole("button", { name: "Posteingang" }));
    await screen.findByText("2 bereit");
    await user.click(screen.getByRole("button", { name: /Mietvertrag Wohnung/ }));
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    const proposals = await within(panel).findByRole("group", { name: "Ablagevorschläge" });
    expect(within(proposals).getByRole("checkbox", { name: /^Titel / })).toBeChecked();
    expect(within(proposals).getByRole("checkbox", { name: /Miete Nord/ })).not.toBeChecked();
    expect(
      within(proposals).getByRole("checkbox", { name: /Belegakte hinzufügen/ }),
    ).not.toBeChecked();
    await user.click(within(proposals).getByRole("checkbox", { name: /Wohnen/ }));
    await user.click(within(proposals).getByRole("checkbox", { name: /Miete Nord/ }));
    await user.click(within(proposals).getByRole("checkbox", { name: /Wohnung hinzufügen/ }));
    expect(
      calls.some(({ path, method }) => path === "/v1/documents/review" && method === "POST"),
    ).toBe(false);
    await user.click(within(panel).getByRole("button", { name: "Ablegen & weiter" }));
    expect(await screen.findByRole("dialog", { name: "Zweiter Vertrag" })).toBeInTheDocument();
    const posts = calls.filter(
      ({ path, method }) => path === "/v1/documents/review" && method === "POST",
    );
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]!.body))).toEqual({
      document_ids: ["doc-miete"],
      state: "filed",
      changes: {
        expected_updated_at: "2026-11-01T10:05:00Z",
        title: "Hausverwaltung Nord – Vertrag",
        link: { entity_type: "contract", entity_id: "contract-miete" },
        collection_ids: ["folder-wohnen"],
      },
    });
    expect(
      calls.some(({ path, method }) => path.endsWith("/metadata/suggest") && method === "POST"),
    ).toBe(false);
    expect(await screen.findByText("1 Dokument abgelegt.")).toBeInTheDocument();
    await screen.findByText("1 Dokument");
    expect(listItems.find((item) => item.id === "doc-miete")?.filed_at).not.toBeNull();
  });

  it("legt nur fertige ausgewählte Dokumente in einer Sammelanfrage ab und holt sie zurück", async () => {
    const user = userEvent.setup();
    listItems.push(
      baseDocument({ id: "doc-beleg", title: "Fertiger Beleg", sha256: "sha-beleg" }),
      baseDocument({
        id: "doc-offen",
        title: "Scan offen",
        status: "pending",
        sha256: "sha-offen",
      }),
      baseDocument({
        id: "doc-alt",
        title: "Alter Beleg",
        filed_at: "2026-11-20T09:00:00Z",
        sha256: "sha-alt",
      }),
    );
    renderAt();
    await screen.findByText("4 Dokumente");
    await user.click(screen.getByRole("button", { name: "Posteingang" }));
    await screen.findByText("3 Dokumente");
    await user.click(screen.getByRole("button", { name: "Auswahl" }));
    const bulk = screen.getByRole("group", { name: "Mehrfachauswahl" });
    expect(
      screen.getByRole("checkbox", { name: /Scan offen auswählen|Scan offen.*auswählen/ }),
    ).toBeDisabled();
    await user.click(within(bulk).getByRole("button", { name: "Bereite auswählen (2)" }));
    expect(bulk).toHaveTextContent("2 ausgewählt");
    await user.click(within(bulk).getByRole("button", { name: "2 ablegen" }));
    await screen.findByText("2 Dokumente abgelegt.");
    await screen.findByText("1 Dokument");
    expect(screen.queryByText("Fertiger Beleg")).not.toBeInTheDocument();
    const posts = () =>
      calls.filter(({ path, method }) => path === "/v1/documents/review" && method === "POST");
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(String(posts()[0]!.body))).toEqual({
      document_ids: ["doc-miete", "doc-beleg"],
      state: "filed",
    });
    await user.click(screen.getByRole("button", { name: "Abgelegt" }));
    await screen.findByText("3 Dokumente");
    expect(bulk).toHaveTextContent("0 ausgewählt");
    await user.click(screen.getByRole("checkbox", { name: /Mietvertrag Wohnung.*auswählen/ }));
    await user.click(within(bulk).getByRole("button", { name: "1 in Eingang verschieben" }));
    expect(await screen.findByText("1 Dokument in den Eingang verschoben.")).toBeInTheDocument();
    expect(JSON.parse(String(posts()[1]!.body))).toEqual({
      document_ids: ["doc-miete"],
      state: "inbox",
    });
  });

  it("zeigt einen Ablagekonflikt an und wechselt nicht zum nächsten Dokument", async () => {
    const user = userEvent.setup();
    reviewFailure = "household_document_review_conflict";
    filingSuggestions["doc-miete"] = { title: "Neuer Titel", tags: [], link: null };
    renderAt("/dokumente?document_id=doc-miete");
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    await within(panel).findByRole("group", { name: "Ablagevorschläge" });
    await user.click(within(panel).getByRole("button", { name: "Ablegen" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent("inzwischen geändert");
    expect(screen.getByTestId("location")).toHaveTextContent("/dokumente?document_id=doc-miete");
    expect(listItems[0]?.filed_at).toBeNull();
  });

  it("unterscheidet Verbindungsfehler von einer leeren Ablage und lädt Liste und Tags zusammen neu", async () => {
    const user = userEvent.setup();
    documentsOffline = true;
    renderAt();
    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent("Dokumente momentan nicht verfügbar");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText("0 Dokumente")).not.toBeInTheDocument();
    expect(screen.queryByText("Noch keine Dokumente")).not.toBeInTheDocument();
    documentsOffline = false;
    await user.click(within(error).getByRole("button", { name: "Erneut laden" }));
    expect(await screen.findByText("Mietvertrag Wohnung")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(calls.filter(({ path }) => path === "/v1/documents/tags")).toHaveLength(2);
  });

  it("lädt echte Seitenbilder erst beim Wechsel in die Vorschauansicht", async () => {
    const user = userEvent.setup();
    const { container } = renderAt();
    await screen.findByText("Mietvertrag Wohnung");
    expect(calls.some(({ path }) => path.includes("/pages/"))).toBe(false);
    await user.click(screen.getByRole("button", { name: "Vorschauansicht" }));
    await waitFor(() =>
      expect(container.querySelector(".documents-thumbnail img")).toHaveAttribute(
        "src",
        "blob:seite",
      ),
    );
    expect(calls.some(({ path }) => path === "/v1/documents/doc-miete/pages/1")).toBe(true);
    expect(
      calls.some(
        ({ path, search }) =>
          path === "/v1/documents/doc-miete/pages/1" && search.get("max_edge") === "384",
      ),
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Listenansicht" }));
    expect(container.querySelector(".documents-thumbnail")).not.toBeInTheDocument();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:seite");
  });

  it("begrenzt kleine Galerievorschauen auf vier gleichzeitige Abrufe und bricht beim Ansichtswechsel ab", async () => {
    const user = userEvent.setup();
    listItems = Array.from({ length: 9 }, (_, index) =>
      baseDocument({ id: `doc-${index}`, title: `Beleg ${index}`, sha256: `sha-${index}` }),
    );
    const fetchMock = vi.mocked(globalThis.fetch);
    const fallback = fetchMock.getMockImplementation()!;
    const started: string[] = [];
    let inflight = 0;
    fetchMock.mockImplementation((input, init) => {
      const url = new URL(String(input), "http://test.local");
      if (!url.pathname.endsWith("/pages/1")) return fallback(input, init);
      started.push(url.searchParams.get("max_edge") ?? "");
      inflight += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            inflight -= 1;
            reject(new DOMException("Abgebrochen", "AbortError"));
          },
          { once: true },
        );
      });
    });
    renderAt();
    await screen.findByText("9 Dokumente");
    await user.click(screen.getByRole("button", { name: "Vorschauansicht" }));
    await waitFor(() => expect(started).toHaveLength(4));
    expect(started).toEqual(["384", "384", "384", "384"]);
    await user.click(screen.getByRole("button", { name: "Listenansicht" }));
    await waitFor(() => expect(inflight).toBe(0));
    expect(started).toHaveLength(4);
  });

  it("übernimmt gewählte KI-Vorschläge und manuelle Tags erst beim Speichern", async () => {
    const user = userEvent.setup();
    detailById["doc-miete"] = detail({ tags: ["Miete", "Entfernen"] });
    renderAt("/dokumente?document_id=doc-miete");
    const detailPanel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    await user.click(within(detailPanel).getByRole("button", { name: "Metadaten bearbeiten" }));
    const form = within(detailPanel).getByRole("form", { name: "Metadaten bearbeiten" });
    await user.click(within(form).getByRole("button", { name: "KI-Vorschlag" }));
    const proposal = await within(form).findByRole("group", { name: "KI-Vorschlag" });
    expect(within(form).getByLabelText("Titel")).toHaveValue("Mietvertrag Wohnung");
    await user.click(within(proposal).getByRole("checkbox", { name: /Typ/ }));
    await user.click(within(proposal).getByRole("button", { name: "In Formular übernehmen" }));
    expect(within(form).getByLabelText("Titel")).toHaveValue("Mietvertrag vom März");
    expect(within(form).getByLabelText("Typ")).toHaveValue("contract");
    expect(within(form).getByLabelText("Datum des Dokuments")).toHaveValue("2024-03-05");
    await user.click(within(form).getByRole("button", { name: "Tag „Entfernen“ entfernen" }));
    await user.type(within(form).getByLabelText("Tags"), " Privat{Enter}");
    await user.type(within(form).getByLabelText("Tags"), "Testtag");
    await user.click(within(form).getByRole("button", { name: "Hinzufügen" }));
    expect(within(form).getByRole("status")).toHaveTextContent("Vorschlag im Entwurf.");
    expect(calls.filter(({ method }) => method === "PATCH")).toHaveLength(0);
    expect(
      calls.filter(
        ({ method, path }) =>
          method === "POST" && path === "/v1/documents/doc-miete/metadata/suggest",
      ),
    ).toHaveLength(1);

    await user.click(within(form).getByRole("button", { name: "Speichern" }));
    const namedPanel = await screen.findByRole("dialog", { name: "Mietvertrag vom März" });
    expect(within(namedPanel).getByText("Wohnung")).toBeInTheDocument();
    const updates = calls.filter(({ method }) => method === "PATCH");
    expect(updates).toHaveLength(1);
    expect(JSON.parse(String(updates[0]?.body))).toEqual({
      title: "Mietvertrag vom März",
      document_date: "2024-03-05",
      tags: ["Miete", "Wohnung", "Privat", "Testtag"],
    });
  });

  it("startet den KI-Metadatenvorschlag mit einem Klick, ohne etwas zu speichern", async () => {
    const user = userEvent.setup();
    renderAt("/dokumente?document_id=doc-miete");
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    await user.click(within(panel).getByRole("button", { name: "KI-Vorschlag für Metadaten" }));
    const form = within(panel).getByRole("form", { name: "Metadaten bearbeiten" });
    expect(await within(form).findByRole("group", { name: "KI-Vorschlag" })).toBeInTheDocument();
    expect(
      calls.filter(({ path, method }) => path.endsWith("/metadata/suggest") && method === "POST"),
    ).toHaveLength(1);
    expect(calls.some(({ method }) => method === "PATCH")).toBe(false);
    await user.click(within(form).getByRole("button", { name: "Abbrechen" }));
    expect(
      within(panel).queryByRole("form", { name: "Metadaten bearbeiten" }),
    ).not.toBeInTheDocument();
    expect(calls.some(({ method }) => method === "PATCH")).toBe(false);
  });

  it("wechselt zwischen geladenen Dokumenten und vergrößert Seiten mit Fundstellen", async () => {
    const user = userEvent.setup();
    listItems.push(baseDocument({ id: "doc-strom", title: "Stromvertrag", sha256: "sha-strom" }));
    detailById["doc-strom"] = detail({ id: "doc-strom", title: "Stromvertrag" });
    const { container } = renderAt("/dokumente?document_id=doc-miete");
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    const nav = await within(panel).findByRole("navigation", { name: "Dokument wechseln" });
    expect(nav).toHaveTextContent("Dokument 1 von 2");
    await within(panel).findByLabelText("Fundstelle: Anbieter");
    await user.click(within(panel).getByRole("button", { name: "Vergrößern" }));
    expect(within(panel).getByText("125%")).toBeInTheDocument();
    expect(container.querySelector(".evidence-viewer-sheet")).toHaveStyle({ width: "125%" });
    await user.click(within(nav).getByRole("button", { name: "Nächstes Dokument" }));
    const next = await screen.findByRole("dialog", { name: "Stromvertrag" });
    expect(screen.getByTestId("location")).toHaveTextContent("/dokumente?document_id=doc-strom");
    expect(
      await within(next).findByRole("navigation", { name: "Dokument wechseln" }),
    ).toHaveTextContent("Dokument 2 von 2");
  });

  it("öffnet per Deep-Link das Dokument mit markierten KI-Fundstellen", async () => {
    const user = userEvent.setup();
    renderAt("/dokumente?document_id=doc-miete");

    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    expect(within(panel).getByRole("heading", { name: "Mietvertrag Wohnung" })).toBeInTheDocument();
    await waitFor(() =>
      expect(calls.some((call) => call.path === "/v1/documents/doc-miete/pages/1")).toBe(true),
    );
    const providerMark = await within(panel).findByLabelText("Fundstelle: Anbieter");
    expect(providerMark).toHaveClass("evidence-viewer-highlight--ai");
    expect(within(panel).getByText("Wohnungsmiete")).toHaveAttribute(
      "href",
      "/fixkosten?contract_id=contract-miete",
    );
    expect(
      within(panel).getByText(
        "Für „Vertragsbeginn“ wurde keine Fundstelle im gelesenen Text gefunden.",
      ),
    ).toBeInTheDocument();

    // Fundstelle eines Felds auf einer anderen Seite: die Seite wechselt.
    await user.click(within(panel).getByRole("button", { name: /Seite 2.*Fundstelle von Betrag/ }));
    expect(await within(panel).findByText("Seite 2 von 3")).toBeInTheDocument();
    const amountMark = await within(panel).findByLabelText("Fundstelle: Betrag");
    expect(amountMark).toHaveClass("evidence-viewer-highlight--active");
  });

  it("öffnet einen Quellenverweis direkt auf der angegebenen Seite", async () => {
    const user = userEvent.setup();
    renderAt("/dokumente?document_id=doc-miete&page=2");
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    await waitFor(() =>
      expect(calls.some((call) => call.path === "/v1/documents/doc-miete/pages/2")).toBe(true),
    );
    await user.click(within(panel).getByRole("button", { name: "Schließen" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/dokumente"));
  });

  it("lädt erweiterte Werkzeuge erst bei Bedarf und bietet die mobile Fotoauswahl an", async () => {
    const user = userEvent.setup();
    renderAt();
    await screen.findByText("Mietvertrag Wohnung");
    expect(calls.some(({ path }) => path.startsWith("/v1/documents/automation"))).toBe(false);
    await user.click(screen.getByRole("button", { name: "Wissen & Werkzeuge" }));
    // Der Werkzeug-Chunk wird erst jetzt geladen; im vollen Testlauf dauert
    // der dynamische Import unter Last länger als die übliche Sekunde.
    expect(
      await screen.findByRole("button", { name: "E-Mail-Anhänge" }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Wissen & Werkzeuge" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Upload-Optionen" }));
    expect(screen.getByRole("button", { name: "Foto aufnehmen / wählen" })).toBeInTheDocument();
    expect(screen.getByLabelText("Dokumentfoto aufnehmen oder auswählen")).toHaveAttribute(
      "capture",
      "environment",
    );
  });

  it("korrigiert und bestätigt erkannte Felder mit den vollständigen Werten", async () => {
    const user = userEvent.setup();
    renderAt("/dokumente?document_id=doc-miete");
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });

    await user.click(await within(panel).findByRole("button", { name: "Korrigieren" }));
    const amount = within(panel).getByLabelText("Betrag");
    expect(amount).toHaveValue("950,00");
    await user.clear(amount);
    await user.type(amount, "975,50");
    await user.click(within(panel).getByRole("button", { name: "Felder bestätigen" }));

    expect(await within(panel).findByText("Bestätigt am 28.11.2026.")).toBeInTheDocument();
    const confirmCall = calls.find((call) => call.path.endsWith("/extraction/confirm"));
    const body = JSON.parse(String(confirmCall?.body)) as { fields: Record<string, unknown> };
    expect(body.fields).toEqual({
      provider: "Hausverwaltung Nord",
      contract_number: "MV-2024-17",
      amount_minor: 97550,
      interval: "monthly",
      start_date: "2024-04-01",
      minimum_term_months: null,
      notice_period_days: 90,
      notice_period_text: "drei Monate zum Monatsende",
      price_guarantee_until: null,
      next_cancellation_date: null,
    });
  });

  it("sagt ohne KI, dass das automatische Auslesen aus ist", async () => {
    currentExtraction = extraction({
      status: "skipped",
      reason: "ai_disabled",
      fields: {},
      field_evidence: {},
      warnings: [],
    });
    renderAt("/dokumente?document_id=doc-miete");
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });
    expect(await within(panel).findByText(/Automatisches Auslesen ist aus/)).toBeInTheDocument();
    expect(within(panel).getAllByText("nicht erkannt").length).toBeGreaterThan(3);
    expect(within(panel).getByRole("button", { name: "Felder eintragen" })).toBeInTheDocument();
  });

  it("zeigt bei unbekanntem Deep-Link einen Hinweis statt einer Fehlerseite", async () => {
    renderAt("/dokumente?document_id=weg");
    expect(await screen.findByText(/Das Dokument wurde nicht gefunden/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Dokumente" })).toBeInTheDocument();
  });

  it("löscht erst nach Rückfrage im Seitenstil", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    renderAt("/dokumente?document_id=doc-miete");
    const panel = await screen.findByRole("dialog", { name: "Mietvertrag Wohnung" });

    await user.click(within(panel).getByRole("button", { name: "Löschen" }));
    const group = within(panel).getByRole("group", { name: "Löschen bestätigen" });
    expect(group).toHaveTextContent("Wirklich löschen?");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    await user.click(within(group).getByRole("button", { name: "Ja, endgültig löschen" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Mietvertrag Wohnung" })).not.toBeInTheDocument(),
    );
    expect(
      calls.some((call) => call.method === "DELETE" && call.path === "/v1/documents/doc-miete"),
    ).toBe(true);
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/dokumente"));
    expect(confirmSpy).not.toHaveBeenCalled();
  });
});
