import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentExport } from "../components/documents/DocumentExport";
import { ApiError } from "../lib/api";

const state = vi.hoisted(() => ({ canEdit: true, info: vi.fn(), download: vi.fn() }));
vi.mock("../components/documents/useDocumentsContext", () => ({
  useDocumentsContext: () => ({
    token: "token",
    householdId: "household",
    enabled: true,
    canEdit: state.canEdit,
  }),
}));
vi.mock("../lib/documentExportApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/documentExportApi")>()),
  getDocumentExportInfo: state.info,
  downloadDocumentExport: state.download,
}));

function renderExport(collectionId?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DocumentExport collectionId={collectionId} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.canEdit = true;
  state.info.mockReset();
  state.download.mockReset();
  state.info.mockResolvedValue({
    total_documents: 120,
    total_size_bytes: 100_000,
    batch_documents: 100,
    batch_size_bytes: 80_000,
    max_size_bytes: 128 * 1024 ** 2,
    offset: 0,
    limit: 100,
    exportable: true,
    selection: "a".repeat(64),
  });
});

describe("Portabler DMS-Export", () => {
  it("bietet Viewern keinen Massenexport an", () => {
    state.canEdit = false;
    const { container } = renderExport();
    expect(container).toBeEmptyDOMElement();
    expect(state.info).not.toHaveBeenCalled();
  });

  it("lädt die Vorschau erst bei Bedarf und nutzt die aktuelle Akte, dann explizit das ganze DMS", async () => {
    renderExport("akte-1");
    expect(state.info).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Originale exportieren" }));
    await screen.findByText(/Dokumente 1–100 von 120/);
    expect(state.info).toHaveBeenCalledWith("token", "household", {
      collectionId: "akte-1",
      offset: 0,
      limit: 100,
    });
    await userEvent.selectOptions(screen.getByLabelText("Umfang"), "all");
    await waitFor(() =>
      expect(state.info).toHaveBeenLastCalledWith("token", "household", {
        collectionId: null,
        offset: 0,
        limit: 100,
      }),
    );
    await userEvent.selectOptions(screen.getByLabelText("Dokumente je Archiv"), "5");
    await waitFor(() =>
      expect(state.info).toHaveBeenLastCalledWith("token", "household", {
        collectionId: null,
        offset: 0,
        limit: 5,
      }),
    );
  });

  it("verwendet den geprüften Auswahlfingerabdruck und erklärt eine veraltete Vorschau", async () => {
    state.download.mockRejectedValue(
      new ApiError("Fehler", 409, false, "document_export_selection_changed"),
    );
    renderExport();
    await userEvent.click(screen.getByRole("button", { name: "Originale exportieren" }));
    await screen.findByText(/Dokumente 1–100 von 120/);
    await userEvent.click(screen.getByRole("button", { name: "ZIP herunterladen" }));
    expect(state.download).toHaveBeenCalledWith(
      "token",
      "household",
      { collectionId: null, offset: 0, limit: 100 },
      "a".repeat(64),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Die Auswahl hat sich geändert");
  });

  it("verhindert einen zu großen Export, statt Dateien still zu überspringen", async () => {
    state.info.mockResolvedValue({
      total_documents: 120,
      total_size_bytes: 900_000_000,
      batch_documents: 100,
      batch_size_bytes: 700_000_000,
      max_size_bytes: 128 * 1024 ** 2,
      offset: 0,
      limit: 100,
      exportable: false,
      selection: "a".repeat(64),
    });
    renderExport();
    await userEvent.click(screen.getByRole("button", { name: "Originale exportieren" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Dieser Abschnitt ist zu groß");
    expect(screen.getByRole("button", { name: "ZIP herunterladen" })).toBeDisabled();
    expect(state.download).not.toHaveBeenCalled();
  });
});
