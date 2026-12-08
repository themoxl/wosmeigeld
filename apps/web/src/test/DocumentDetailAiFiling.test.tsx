import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentDetail } from "../components/documents/DocumentDetail";
import type { HouseholdDocumentDetail } from "../lib/documentsApi";

/**
 * Detailansicht und KI-Ablage: Gesundheitsbelege bekommen KI-Vorschlag und
 * Akten (die DMS-KI liest sie unter RLS), offene Vorschläge bleiben gesperrt;
 * Duplikat-Banner, Titelquelle und KI-Abschnitt.
 */

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token", session: { access_token: "test-token" } }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { household_id: "household-1", name: "Test", role: "owner" },
    dateFormat: "de",
  }),
}));

function detail(overrides: Partial<HouseholdDocumentDetail> = {}): HouseholdDocumentDetail {
  return {
    id: "doc-1",
    title: "Beitragsbescheid Musterkasse 2026",
    doc_type: "policy",
    doc_type_source: "model",
    original_filename: "scan_0042.pdf",
    mime_type: "application/pdf",
    size_bytes: 120_000,
    sha256: "sha-1",
    page_count: 1,
    status: "ready",
    error: null,
    document_date: "2026-01-15",
    notes: null,
    tags: [],
    supersedes_id: null,
    uploaded_by: "user-1",
    processed_at: "2026-12-07T09:00:00Z",
    filed_at: "2026-12-07T09:30:00Z",
    created_at: "2026-12-07T08:59:00Z",
    updated_at: "2026-12-07T09:30:00Z",
    is_superseded: false,
    link_count: 0,
    links: [],
    duplicates: [],
    superseded_by: [],
    pages: [],
    ...overrides,
  };
}

let current: HouseholdDocumentDetail = detail();

function respond(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
    blob: () => Promise.resolve(new Blob(["png"], { type: "image/png" })),
  });
}

beforeEach(() => {
  current = detail();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://test.local",
      );
      const path = url.pathname;
      if (path === "/v1/documents/doc-1") return respond(current);
      if (path === "/v1/documents/doc-1/extraction")
        return respond({ detail: "household_document_extraction_not_found" }, 404);
      if (path === "/v1/documents/doc-1/ai-filing")
        return respond({
          outcome: "applied",
          reason: null,
          run_id: "run-1",
          possible_duplicate_of: null,
          possible_duplicate_title: null,
          checked_at: "2026-12-07T09:30:00Z",
          changes: [],
          can_revert: false,
        });
      if (/^\/v1\/documents\/doc-1\/pages\/\d+$/.test(path)) return respond(undefined);
      return respond([]);
    }),
  );
  URL.createObjectURL = vi.fn(() => "blob:seite");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDetail() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onOpenDocument = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DocumentDetail
          documentId="doc-1"
          onClose={vi.fn()}
          onDeleted={vi.fn()}
          onOpenDocument={onOpenDocument}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onOpenDocument };
}

describe("DocumentDetail – KI-Ablage", () => {
  it("bietet für Gesundheitsbelege KI-Vorschlag und Akten an", async () => {
    current = detail({
      health_person_id: "person-1",
      health_person_name: "Testperson Beispiel",
      can_edit: true,
    });
    renderDetail();
    expect(
      await screen.findByRole("button", { name: "KI-Vorschlag für Metadaten" }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Akten" })).toBeInTheDocument();
  });

  it("zeigt im Formular den KI-Vorschlag auch für Gesundheitsbelege und den KI-Titel-Hinweis", async () => {
    const user = userEvent.setup();
    current = detail({
      health_person_id: "person-1",
      health_person_name: "Testperson Beispiel",
      can_edit: true,
      title_source: "model",
    });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Metadaten bearbeiten" }));
    const form = screen.getByRole("form", { name: "Metadaten bearbeiten" });
    expect(within(form).getByRole("button", { name: "KI-Vorschlag" })).toBeInTheDocument();
    const title = within(form).getByRole("textbox", { name: "Titel" });
    expect(title).toHaveAccessibleDescription(
      "Titel von der KI vorgeschlagen – du kannst ihn ändern.",
    );
    await user.type(title, " (geprüft)");
    expect(
      within(form).queryByText("Titel von der KI vorgeschlagen – du kannst ihn ändern."),
    ).not.toBeInTheDocument();
  });

  it("sperrt KI-Vorschlag und Akten für einen offenen Gesundheitsbeleg-Vorschlag", async () => {
    current = detail({ health_suggested: true, health_suggested_person_id: "person-1" });
    renderDetail();
    expect(await screen.findByRole("button", { name: "Metadaten bearbeiten" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "KI-Vorschlag für Metadaten" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Akten" })).not.toBeInTheDocument();
  });

  it("zeigt ein markiertes Duplikat als Banner und das Original nicht doppelt", async () => {
    const user = userEvent.setup();
    current = detail({
      duplicate_of_id: "doc-original",
      duplicate_of_title: "Beitragsbescheid Musterkasse 2026 (Original)",
      duplicates: [
        {
          id: "doc-original",
          title: "Beitragsbescheid Musterkasse 2026 (Original)",
          status: "ready",
          created_at: "2026-11-01T10:00:00Z",
        },
        {
          id: "doc-dritte",
          title: "Beitragsbescheid dritte Kopie",
          status: "ready",
          created_at: "2026-11-02T10:00:00Z",
        },
      ],
    });
    const { onOpenDocument } = renderDetail();
    const notes = await screen.findAllByRole("note");
    const banner = notes.find((note) => note.textContent?.includes("Duplikat von"))!;
    expect(banner).toHaveTextContent("Duplikat von „Beitragsbescheid Musterkasse 2026 (Original)“");
    const copies = notes.find((note) => note.textContent?.includes("Gleiche Datei"))!;
    expect(copies).toHaveTextContent(
      "Gleiche Datei liegt außerdem vor: „Beitragsbescheid dritte Kopie“",
    );
    expect(copies).not.toHaveTextContent("(Original)");

    await user.click(within(banner).getByRole("button", { name: "Original öffnen" }));
    expect(onOpenDocument).toHaveBeenCalledWith("doc-original", 1);
  });

  it("nennt die Titelquelle und den Stand der KI-Ablage", async () => {
    current = detail({
      title_source: "model",
      ai_filing: "applied",
      document_date_source: "model",
    });
    renderDetail();
    const facts = await screen.findByText("Titel");
    expect(facts.closest("div")).toHaveTextContent("Titelvon der KI");
    const section = await screen.findByRole("region", { name: "KI-Ablage" });
    expect(within(section).getByText("Von der KI bearbeitet")).toBeInTheDocument();
    expect(
      await within(section).findByText("Die KI hat an diesem Dokument nichts geändert."),
    ).toBeInTheDocument();
  });
});
