import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentVersionCompare } from "../components/documents/DocumentVersionCompare";
import { useDocumentsContext } from "../components/documents/useDocumentsContext";
import { compareDocumentVersions, suggestDocumentVersions } from "../lib/documentVersionsApi";
import { getDocument, listDocuments, updateDocument } from "../lib/documentsApi";

vi.mock("../components/documents/useDocumentsContext", () => ({ useDocumentsContext: vi.fn() }));
vi.mock("../hooks/useProfile", () => ({ useFormatDate: () => ({ formatDate: String }) }));
vi.mock("../lib/documentVersionsApi", () => ({
  compareDocumentVersions: vi.fn(),
  suggestDocumentVersions: vi.fn(),
}));
vi.mock("../lib/documentsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/documentsApi")>()),
  getDocument: vi.fn(),
  listDocuments: vi.fn(),
  updateDocument: vi.fn(),
}));

const older = {
  id: "older",
  title: "Vertrag Stand 2025",
  doc_type: "contract",
  document_date: "2025-11-01",
  page_count: 2,
} as const;
const newer = {
  id: "newer",
  title: "Vertrag Stand 2026",
  doc_type: "contract",
  document_date: "2026-11-01",
  page_count: 2,
} as const;

function comparison(olderPage = 1, newerPage = 1) {
  return {
    older: { document: older, page_number: olderPage, page_available: true, truncated: false },
    newer: { document: newer, page_number: newerPage, page_available: true, truncated: false },
    same_file_content: false,
    compared_text_identical: false,
    unchanged_lines: 1,
    changes: [
      {
        kind: "changed" as const,
        older_start_line: 2,
        newer_start_line: 2,
        older_lines: ["Betrag 100 EUR"],
        newer_lines: ["Betrag 120 EUR"],
      },
    ],
  };
}

function renderCompare(canEdit = true) {
  vi.mocked(useDocumentsContext).mockReturnValue({
    token: "token",
    householdId: "household",
    enabled: true,
    canEdit,
  });
  const onOpenDocument = vi.fn();
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
      }
    >
      <DocumentVersionCompare
        documentId="newer"
        documentStatus="ready"
        supersedesId={null}
        onOpenDocument={onOpenDocument}
      />
    </QueryClientProvider>,
  );
  return { onOpenDocument };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(suggestDocumentVersions).mockResolvedValue({
    candidates: [{ ...older, reason: "verified_identity" }],
  });
  vi.mocked(compareDocumentVersions).mockImplementation(
    async (_t, _h, _o, _n, olderPage, newerPage) => comparison(olderPage, newerPage),
  );
  vi.mocked(getDocument).mockResolvedValue({
    id: "newer",
    supersedes_id: null,
    is_superseded: false,
  } as Awaited<ReturnType<typeof getDocument>>);
  vi.mocked(updateDocument).mockResolvedValue({ id: "newer", supersedes_id: "older" } as Awaited<
    ReturnType<typeof updateDocument>
  >);
  vi.mocked(listDocuments).mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 });
});

async function chooseComparison() {
  await userEvent.click(screen.getByRole("button", { name: "Vergleichen" }));
  await screen.findByText(/Gleiche belegte Nummer/);
  await userEvent.click(screen.getByRole("button", { name: "Vergleichen" }));
  await screen.findByText("Betrag 100 EUR");
}

describe("DMS Versionsvergleich", () => {
  it("lädt bei Bedarf OCR-Vergleich, öffnet Quellen und schreibt nur nach ausdrücklicher Bestätigung", async () => {
    const { onOpenDocument } = renderCompare();
    expect(suggestDocumentVersions).not.toHaveBeenCalled();
    await chooseComparison();
    expect(screen.getByText("Betrag 120 EUR")).toBeInTheDocument();
    expect(updateDocument).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Vergleich nächste Seite" }));
    await waitFor(() =>
      expect(compareDocumentVersions).toHaveBeenLastCalledWith(
        "token",
        "household",
        "older",
        "newer",
        2,
        1,
        expect.anything(),
      ),
    );
    const sources = await screen.findAllByRole("button", { name: "Quelle öffnen" });
    await userEvent.click(sources[0]!);
    expect(onOpenDocument).toHaveBeenCalledWith("older", 2);
    await userEvent.click(screen.getByRole("button", { name: /Als Vorgänger übernehmen/ }));
    expect(updateDocument).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Vorgänger verknüpfen" }));
    await waitFor(() =>
      expect(updateDocument).toHaveBeenCalledExactlyOnceWith("token", "household", "newer", {
        supersedes_id: "older",
      }),
    );
    await screen.findByText("Vorgänger verknüpft. Beide Originale bleiben erhalten.");
  });

  it("erlaubt lesender Rolle den Vergleich, aber keine Versionsänderung", async () => {
    renderCompare(false);
    await chooseComparison();
    expect(
      screen.queryByRole("button", { name: /Als Vorgänger übernehmen/ }),
    ).not.toBeInTheDocument();
    expect(updateDocument).not.toHaveBeenCalled();
  });

  it("überschreibt eine inzwischen angelegte Vorgängerverknüpfung nicht", async () => {
    vi.mocked(getDocument).mockResolvedValue({ id: "newer", supersedes_id: "other" } as Awaited<
      ReturnType<typeof getDocument>
    >);
    renderCompare();
    await chooseComparison();
    await userEvent.click(screen.getByRole("button", { name: /Als Vorgänger übernehmen/ }));
    await userEvent.click(screen.getByRole("button", { name: "Vorgänger verknüpfen" }));
    await screen.findByText(/Versionskette wurde bereits geändert/);
    expect(updateDocument).not.toHaveBeenCalled();
  });
});
