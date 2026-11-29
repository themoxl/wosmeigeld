import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DocumentKnowledgeSearch } from "../components/documents/DocumentKnowledgeSearch";
import { useDocumentsContext } from "../components/documents/useDocumentsContext";
import {
  clearDocumentPassages,
  documentEmbeddingStatus,
  findPassages,
  indexDocumentPassages,
} from "../lib/documentPassagesApi";

vi.mock("../components/documents/useDocumentsContext", () => ({ useDocumentsContext: vi.fn() }));
vi.mock("../lib/documentPassagesApi", async (original) => ({
  ...(await original<typeof import("../lib/documentPassagesApi")>()),
  findPassages: vi.fn(),
  documentEmbeddingStatus: vi.fn(),
  indexDocumentPassages: vi.fn(),
  clearDocumentPassages: vi.fn(),
}));

function mount(collectionId: string | null = "akte") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenDocument = vi.fn();
  const component = (id: string | null) => (
    <QueryClientProvider client={client}>
      <DocumentKnowledgeSearch collectionId={id} onOpenDocument={onOpenDocument} />
    </QueryClientProvider>
  );
  const view = render(component(collectionId));
  return { onOpenDocument, changeScope: (id: string | null) => view.rerender(component(id)) };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(useDocumentsContext).mockReturnValue({
    token: "token",
    householdId: "hh",
    enabled: true,
    canEdit: true,
  });
  vi.mocked(documentEmbeddingStatus).mockResolvedValue({
    configured: false,
    eligible_pages: 0,
    indexed_pages: 0,
    oversized_pages: 0,
  });
  vi.mocked(findPassages).mockResolvedValue({
    items: [
      {
        document_id: "doc-1",
        page: 5,
        title: "Förderung",
        snippet: "<b>Kein HTML</b> Fundstelle",
        source: "lexical",
        document_date: null,
        is_superseded: false,
      },
    ],
    mode: "lexical",
    semantic_status: "not_requested",
    scan_capped: false,
    offset: 0,
    has_more: false,
  });
});

describe("DocumentKnowledgeSearch", () => {
  it("searches the chosen collection and opens the exact original page", async () => {
    const { onOpenDocument, changeScope } = mount();
    expect(findPassages).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Suchbegriffe"), { target: { value: "KfW" } });
    fireEvent.click(screen.getByRole("button", { name: "Suchen" }));
    await screen.findByText("Förderung");
    expect(findPassages).toHaveBeenCalledWith(
      "token",
      "hh",
      "KfW",
      "akte",
      "lexical",
      0,
      expect.any(AbortSignal),
    );
    expect(screen.getByText("<b>Kein HTML</b> Fundstelle")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Original öffnen · S. 5" }));
    expect(onOpenDocument).toHaveBeenCalledWith("doc-1", 5);
    changeScope("andere-akte");
    expect(screen.queryByText("Förderung")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Suchmodus")).not.toBeInTheDocument();
  });

  it("indexes only by explicit editor action and requires confirmation before reset", async () => {
    vi.mocked(documentEmbeddingStatus).mockResolvedValue({
      configured: true,
      eligible_pages: 6,
      indexed_pages: 2,
      oversized_pages: 0,
    });
    vi.mocked(indexDocumentPassages).mockResolvedValue({
      indexed_pages: 4,
      indexed_passages: 7,
      skipped_changed_pages: 0,
      has_more: false,
    });
    vi.mocked(clearDocumentPassages).mockResolvedValue(undefined);
    mount();
    const index = await screen.findByRole("button", { name: "Nächste 4 Seiten indexieren" });
    expect(indexDocumentPassages).not.toHaveBeenCalled();
    fireEvent.click(index);
    await waitFor(() => expect(indexDocumentPassages).toHaveBeenCalledWith("token", "hh", "akte"));
    fireEvent.click(await screen.findByRole("button", { name: "Index zurücksetzen" }));
    expect(clearDocumentPassages).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Ja, Index zurücksetzen" }));
    await waitFor(() => expect(clearDocumentPassages).toHaveBeenCalledWith("token", "hh", "akte"));
  });

  it("allows read-only users to search but never to start indexing", async () => {
    vi.mocked(useDocumentsContext).mockReturnValue({
      token: "token",
      householdId: "hh",
      enabled: true,
      canEdit: false,
    });
    vi.mocked(documentEmbeddingStatus).mockResolvedValue({
      configured: true,
      eligible_pages: 6,
      indexed_pages: 2,
      oversized_pages: 0,
    });
    mount(null);
    await screen.findByLabelText("Suchmodus");
    expect(screen.queryByRole("button", { name: /indexieren/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Index zurücksetzen/ })).not.toBeInTheDocument();
  });
});
