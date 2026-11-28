import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HouseholdDocumentDetail,
  HouseholdDocumentExtraction,
  HouseholdDocumentListItem,
} from "../lib/documentsApi";
import { DokumentePage } from "../pages/DokumentePage";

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

function baseDocument(overrides: Partial<HouseholdDocumentListItem> = {}): HouseholdDocumentListItem {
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
    supersedes_id: null,
    uploaded_by: "user-1",
    processed_at: "2026-11-01T10:05:00Z",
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
      { page_number: 1, method: "pdf_text", rotation: 0, width: 595, height: 842, word_count: 400, warnings: [] },
      { page_number: 2, method: "pdf_text", rotation: 0, width: 595, height: 842, word_count: 380, warnings: [] },
      { page_number: 3, method: "pdf_text", rotation: 0, width: 595, height: 842, word_count: 120, warnings: [] },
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
      const url = new URL(typeof input === "string" ? input : input.toString(), "http://test.local");
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname, search: url.searchParams, body: init?.body });
      const path = url.pathname;

      if (path === "/v1/documents" && method === "GET") {
        const q = url.searchParams.get("q");
        if (q) {
          return respond({
            items: [
              {
                ...baseDocument(),
                search_rank: 0.8,
                search_snippet: "… die «Kündigungsfrist» beträgt drei Monate …",
                search_pages: [2],
              },
            ],
            total: 1,
            limit: 50,
            offset: 0,
          });
        }
        return respond({ items: listItems, total: listItems.length, limit: 50, offset: 0 });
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
        return respond(
          {
            document: created,
            duplicate: isCopy,
            duplicates: isCopy
              ? [{ id: "doc-miete", title: "Mietvertrag Wohnung", status: "ready", created_at: "2026-11-01T10:00:00Z" }]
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
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <DokumentePage />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

describe("DokumentePage", () => {
  beforeEach(() => {
    listItems = [baseDocument()];
    detailById = { "doc-miete": detail() };
    currentExtraction = extraction();
    installFetch();
    URL.createObjectURL = vi.fn(() => "blob:seite");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("lädt Dateien mit Typ hoch, zeigt den Fortschritt und meldet Dubletten", async () => {
    const user = userEvent.setup();
    renderAt();
    await screen.findByText("Mietvertrag Wohnung");

    const upload = screen.getByRole("region", { name: "Dokumente hochladen" });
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

  it("meldet einen abgelehnten Upload verständlich", async () => {
    const user = userEvent.setup();
    renderAt();
    await screen.findByText("Mietvertrag Wohnung");
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockImplementationOnce(() =>
      respond({ detail: "household_document_unsupported_type" }, 422) as unknown as Promise<Response>,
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
      calls.some((call) => call.path === "/v1/documents" && call.search.get("q") === "Kündigungsfrist"),
    ).toBe(true);

    // Ein Klick oeffnet das Dokument auf der Trefferseite.
    await user.click(screen.getByRole("button", { name: /Mietvertrag Wohnung/ }));
    const article = await screen.findByRole("article", { name: "Mietvertrag Wohnung" });
    expect(await within(article).findByText("Seite 2 von 3")).toBeInTheDocument();
  });

  it("öffnet per Deep-Link das Dokument mit markierten KI-Fundstellen", async () => {
    const user = userEvent.setup();
    renderAt("/dokumente?document_id=doc-miete");

    const article = await screen.findByRole("article", { name: "Mietvertrag Wohnung" });
    expect(within(article).getByRole("heading", { name: "Mietvertrag Wohnung" })).toBeInTheDocument();
    await waitFor(() =>
      expect(calls.some((call) => call.path === "/v1/documents/doc-miete/pages/1")).toBe(true),
    );
    const providerMark = await within(article).findByLabelText("Fundstelle: Anbieter");
    expect(providerMark).toHaveClass("evidence-viewer-highlight--ai");
    expect(within(article).getByText("Wohnungsmiete")).toHaveAttribute(
      "href",
      "/fixkosten?contract_id=contract-miete",
    );
    expect(
      within(article).getByText("Für „Vertragsbeginn“ wurde keine Fundstelle im gelesenen Text gefunden."),
    ).toBeInTheDocument();

    // Fundstelle eines Felds auf einer anderen Seite: die Seite wechselt.
    await user.click(within(article).getByRole("button", { name: /Seite 2.*Fundstelle von Betrag/ }));
    expect(await within(article).findByText("Seite 2 von 3")).toBeInTheDocument();
    const amountMark = await within(article).findByLabelText("Fundstelle: Betrag");
    expect(amountMark).toHaveClass("evidence-viewer-highlight--active");
  });

  it("korrigiert und bestätigt erkannte Felder mit den vollständigen Werten", async () => {
    const user = userEvent.setup();
    renderAt("/dokumente?document_id=doc-miete");
    const article = await screen.findByRole("article", { name: "Mietvertrag Wohnung" });

    await user.click(await within(article).findByRole("button", { name: "Korrigieren" }));
    const amount = within(article).getByLabelText("Betrag");
    expect(amount).toHaveValue("950,00");
    await user.clear(amount);
    await user.type(amount, "975,50");
    await user.click(within(article).getByRole("button", { name: "Felder bestätigen" }));

    expect(await within(article).findByText("Bestätigt am 28.11.2026.")).toBeInTheDocument();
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
    currentExtraction = extraction({ status: "skipped", reason: "ai_disabled", fields: {}, field_evidence: {}, warnings: [] });
    renderAt("/dokumente?document_id=doc-miete");
    const article = await screen.findByRole("article", { name: "Mietvertrag Wohnung" });
    expect(await within(article).findByText(/Automatisches Auslesen ist aus/)).toBeInTheDocument();
    expect(within(article).getAllByText("nicht erkannt").length).toBeGreaterThan(3);
    expect(within(article).getByRole("button", { name: "Felder eintragen" })).toBeInTheDocument();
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
    const article = await screen.findByRole("article", { name: "Mietvertrag Wohnung" });

    await user.click(within(article).getByRole("button", { name: "Löschen" }));
    const group = within(article).getByRole("group", { name: "Löschen bestätigen" });
    expect(group).toHaveTextContent("Wirklich löschen?");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    await user.click(within(group).getByRole("button", { name: "Ja, endgültig löschen" }));
    await waitFor(() =>
      expect(screen.queryByRole("article", { name: "Mietvertrag Wohnung" })).not.toBeInTheDocument(),
    );
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/v1/documents/doc-miete")).toBe(
      true,
    );
    expect(screen.getByTestId("location").textContent).toBe("/dokumente");
    expect(confirmSpy).not.toHaveBeenCalled();
  });
});
