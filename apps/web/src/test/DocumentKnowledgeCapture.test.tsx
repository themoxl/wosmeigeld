import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DocumentKnowledgeCapture } from "../components/documents/DocumentKnowledgeCapture";
import { useDocumentsContext } from "../components/documents/useDocumentsContext";
import {
  captureKnowledgeDocument,
  type KnowledgeDocumentResult,
} from "../lib/documentKnowledgeApi";

vi.mock("../components/documents/useDocumentsContext", () => ({ useDocumentsContext: vi.fn() }));
vi.mock("../lib/documentKnowledgeApi", async (original) => ({
  ...(await original<typeof import("../lib/documentKnowledgeApi")>()),
  captureKnowledgeDocument: vi.fn(),
}));

function mount() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const onCreated = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <DocumentKnowledgeCapture
        collectionId="akte-1"
        collectionName="Förderung"
        onCreated={onCreated}
      />
    </QueryClientProvider>,
  );
  return { onCreated };
}

function openAndFill() {
  fireEvent.click(screen.getByRole("button", { name: "+ Wissensquelle" }));
  fireEvent.change(screen.getByLabelText("Titel"), { target: { value: "Förderbedingungen" } });
  fireEvent.change(screen.getByLabelText(/Text \/ Notiz/), {
    target: { value: "  Frist 2026\nBeleg hinzufügen.  " },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(useDocumentsContext).mockReturnValue({
    token: "token",
    householdId: "haushalt",
    canEdit: true,
    enabled: true,
  });
  vi.mocked(captureKnowledgeDocument).mockResolvedValue({
    document: { id: "doc-1" },
    reused: false,
  } as KnowledgeDocumentResult);
});

describe("DocumentKnowledgeCapture", () => {
  it("stores pasted text, source date and manual collection only after clicking save", async () => {
    const { onCreated } = mount();
    expect(captureKnowledgeDocument).not.toHaveBeenCalled();
    openAndFill();
    fireEvent.change(screen.getByLabelText("Quell-URL (optional)"), {
      target: { value: "https://example.invalid/stand" },
    });
    fireEvent.change(screen.getByLabelText("Quellenstand (optional)"), {
      target: { value: "2026-11-01" },
    });
    expect(captureKnowledgeDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Als Dokument speichern" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("doc-1"));
    expect(captureKnowledgeDocument).toHaveBeenCalledExactlyOnceWith("token", "haushalt", {
      title: "Förderbedingungen",
      text: "  Frist 2026\nBeleg hinzufügen.  ",
      source_url: "https://example.invalid/stand",
      source_date: "2026-11-01",
      collection_id: "akte-1",
    });
  });

  it("rejects invalid source URLs and oversized text without trimming pasted content", () => {
    mount();
    openAndFill();
    const save = screen.getByRole("button", { name: "Als Dokument speichern" });
    fireEvent.change(screen.getByLabelText(/Quell-URL/), {
      target: { value: "javascript:alert(1)" },
    });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Quell-URL/), { target: { value: "" } });
    const tooLarge = "A".repeat(40_001);
    fireEvent.change(screen.getByLabelText(/Text \/ Notiz/), { target: { value: tooLarge } });
    expect(screen.getByLabelText(/Text \/ Notiz/)).toHaveValue(tooLarge);
    expect(save).toBeDisabled();
    expect(captureKnowledgeDocument).not.toHaveBeenCalled();
  });

  it("can reuse existing document without adding it to an unselected collection", async () => {
    vi.mocked(captureKnowledgeDocument).mockResolvedValue({
      document: { id: "doc-exists" },
      reused: true,
    } as KnowledgeDocumentResult);
    mount();
    openAndFill();
    fireEvent.click(screen.getByRole("checkbox", { name: /Förderung.*hinzufügen/ }));
    fireEvent.click(screen.getByRole("button", { name: "Als Dokument speichern" }));
    expect(await screen.findByText("Vorhandenes Dokument wiederverwendet.")).toBeVisible();
    expect(captureKnowledgeDocument).toHaveBeenCalledExactlyOnceWith("token", "haushalt", {
      title: "Förderbedingungen",
      text: "  Frist 2026\nBeleg hinzufügen.  ",
    });
  });

  it("does not offer capture to viewers", () => {
    vi.mocked(useDocumentsContext).mockReturnValue({
      token: "token",
      householdId: "haushalt",
      canEdit: false,
      enabled: true,
    });
    mount();
    expect(screen.queryByRole("button", { name: "+ Wissensquelle" })).not.toBeInTheDocument();
  });
});
