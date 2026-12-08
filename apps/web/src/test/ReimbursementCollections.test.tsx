import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentInspector } from "../components/reimbursements/DocumentInspector";
import { ReimbursementCollectionFilter } from "../components/reimbursements/ReimbursementCollectionFilter";
import { ReimbursementSourcesDialog } from "../components/reimbursements/ReimbursementSourcesDialog";
import { TheaDraftContext } from "../components/thea/theaDraftContext";
import { safeTheaLink } from "../lib/assistantLinks";
import { documentCollectionsQueryKey, type DocumentCollection } from "../lib/documentsApi";
import {
  WITHOUT_COLLECTION,
  filterReceiptsByCollection,
  receiptLabel,
  reimbursementCollectionCounts,
  reimbursementFilterCollections,
  uploadCollectionFor,
} from "../lib/reimbursementCollections";
import { reimbursementDocumentsQueryKey } from "../lib/reimbursementsApi";
import type { ReimbursementDocumentView } from "../pages/ReimbursementsPage";

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token" }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { role: "owner" },
  }),
}));

function akte(
  id: string,
  name: string,
  extra: Partial<DocumentCollection> = {},
): DocumentCollection {
  return {
    id,
    name,
    description: null,
    kind: "manual",
    tag: null,
    doc_type: null,
    query: null,
    document_count: 0,
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-01T00:00:00Z",
    parent_id: null,
    ...extra,
  };
}

const gesundheit = akte("gesundheit", "Gesundheit", { reimbursement_source: true });
const musterkasse = akte("musterkasse", "Musterkasse", { parent_id: "gesundheit" });
const jahr = akte("jahr", "2026", { parent_id: "musterkasse" });
const steuer = akte("steuer", "Steuer");
const privat = akte("privat", "Privat", {
  reimbursement_source: true,
  health_person_id: "person-b",
  health_person_name: "Testperson Beispiel",
});
const regel = akte("regel", "Nach Kostenträger", { kind: "smart", payer_name: "Musterkasse" });
const collections = [gesundheit, musterkasse, jahr, steuer, privat, regel];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Akten in Erstattungen: Zählen und Filtern", () => {
  const receipts = [
    { id: "a", collection_ids: ["jahr"] },
    { id: "b", collection_ids: ["musterkasse", "gesundheit"] },
    { id: "c", collection_ids: [] },
    { id: "d" },
  ];

  it("zählt einen Beleg für seine Akte und alle Vorfahren, je Akte einmal", () => {
    const counts = reimbursementCollectionCounts(collections, receipts);
    expect(counts.get("gesundheit")).toBe(2);
    expect(counts.get("musterkasse")).toBe(2);
    expect(counts.get("jahr")).toBe(1);
    expect(counts.get("steuer")).toBeUndefined();
  });

  it("filtert nach Akte samt Unterakten und nach „Ohne Akte“", () => {
    expect(
      filterReceiptsByCollection(receipts, collections, "musterkasse").map((r) => r.id),
    ).toEqual(["a", "b"]);
    expect(filterReceiptsByCollection(receipts, collections, "jahr").map((r) => r.id)).toEqual([
      "a",
    ]);
    expect(
      filterReceiptsByCollection(receipts, collections, WITHOUT_COLLECTION).map((r) => r.id),
    ).toEqual(["c", "d"]);
    expect(filterReceiptsByCollection(receipts, collections, null)).toHaveLength(4);
  });

  it("zeigt Quellakten samt Unterakten, Akten mit Belegen und deren Vorfahren", () => {
    const ids = (list: DocumentCollection[]) => list.map((item) => item.id).sort();
    expect(ids(reimbursementFilterCollections(collections, []))).toEqual(
      ["gesundheit", "jahr", "musterkasse", "privat"].sort(),
    );
    const onlyChild = [gesundheit, musterkasse, jahr].map((item) => ({
      ...item,
      reimbursement_source: false,
    }));
    expect(ids(reimbursementFilterCollections(onlyChild, [{ collection_ids: ["jahr"] }]))).toEqual(
      ["gesundheit", "jahr", "musterkasse"].sort(),
    );
    // Private Akten anderer Personen bleiben bei gewählter Person aus.
    expect(
      ids(reimbursementFilterCollections(collections, [], { personId: "person-a" })),
    ).not.toContain("privat");
  });

  it("legt Uploads nur in manuelle Akten, private nur für ihre Person", () => {
    expect(uploadCollectionFor(musterkasse, "person-a")).toBe(musterkasse);
    expect(uploadCollectionFor(regel, "person-a")).toBeNull();
    expect(uploadCollectionFor(privat, "person-a")).toBeNull();
    expect(uploadCollectionFor(privat, "person-b")).toBe(privat);
    expect(uploadCollectionFor(null, "person-a")).toBeNull();
  });

  it("zeigt den Titel und fällt auf den Dateinamen zurück", () => {
    expect(receiptLabel({ title: "Rechnung Musterpraxis", original_filename: "scan.pdf" })).toBe(
      "Rechnung Musterpraxis",
    );
    expect(receiptLabel({ title: null, original_filename: "scan.pdf" })).toBe("scan.pdf");
    expect(receiptLabel({ title: "  ", original_filename: "scan.pdf" })).toBe("scan.pdf");
  });
});

describe("Thea-Verweise auf Akten in Erstattungen", () => {
  it("nennt collection_id und alte folder_id-Verweise „Akte“", () => {
    expect(safeTheaLink({ label: "Musterkasse", path: "/erstattungen?collection_id=c1" })).toEqual({
      label: "Musterkasse",
      path: "/erstattungen?collection_id=c1",
      kind: "Akte",
    });
    expect(safeTheaLink({ label: "Musterkasse", path: "/erstattungen?folder_id=f1" })).toEqual({
      label: "Musterkasse",
      path: "/erstattungen?folder_id=f1",
      kind: "Akte",
    });
  });
});

describe("ReimbursementCollectionFilter", () => {
  it("bietet für die gewählte Akte Thea und die Quellen-Verwaltung an", () => {
    const ask = vi.fn();
    const manage = vi.fn();
    render(
      <TheaDraftContext.Provider value={ask}>
        <ReimbursementCollectionFilter
          collections={collections}
          receipts={[{ collection_ids: ["jahr"] }]}
          selectedId="jahr"
          onSelect={vi.fn()}
          onManageSources={manage}
        />
      </TheaDraftContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Akten für Erstattungen" }));
    expect(manage).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Thea fragen" }));
    expect(ask).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("collection_id: jahr"));
    expect(ask.mock.calls[0]?.[0]).toContain("Gesundheit / Musterkasse / 2026");
  });

  it("zeigt ohne Freigabe keine Quellen-Verwaltung und wählt „Alle Belege“ als null", () => {
    const onSelect = vi.fn();
    render(
      <ReimbursementCollectionFilter
        collections={collections}
        receipts={[]}
        selectedId={WITHOUT_COLLECTION}
        onSelect={onSelect}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Akten für Erstattungen" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Thea fragen" })).not.toBeInTheDocument();
    const tree = screen.getByRole("tree", { name: "Belege nach Akte filtern" });
    expect(within(tree).getByRole("treeitem", { name: /^Ohne Akte/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.click(within(tree).getByRole("treeitem", { name: /^Alle Belege/ }));
    expect(onSelect).toHaveBeenCalledWith(null);
  });
});

describe("ReimbursementSourcesDialog", () => {
  function renderDialog(onClose = vi.fn()) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    render(
      <QueryClientProvider client={client}>
        <ReimbursementSourcesDialog collections={collections} onClose={onClose} />
      </QueryClientProvider>,
    );
    return { invalidate, onClose };
  }

  it("setzt alle Quellakten mit einem PUT und lädt Akten und Belege neu", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { invalidate, onClose } = renderDialog();
    const user = userEvent.setup();

    const dialog = screen.getByRole("dialog", { name: "Akten für Erstattungen" });
    expect(
      within(dialog).getByText(
        "Belege in diesen Akten und ihren Unterakten erscheinen automatisch in Erstattungen.",
      ),
    ).toBeInTheDocument();
    const tree = within(dialog).getByRole("tree", { name: "Quellakten für Erstattungen" });
    const item = (name: RegExp) => within(tree).getByRole("treeitem", { name });
    expect(item(/^Gesundheit/)).toHaveAttribute("aria-checked", "true");
    expect(item(/^Privat/)).toHaveAttribute("aria-checked", "true");
    expect(item(/^Steuer/)).toHaveAttribute("aria-checked", "false");
    // Intelligente Akten lassen sich nicht anhaken.
    expect(item(/^Nach Kostenträger/)).toHaveAttribute("aria-disabled", "true");
    const save = within(dialog).getByRole("button", { name: "Speichern" });
    expect(save).toBeDisabled();

    await user.click(item(/^Steuer/));
    await user.click(item(/^Privat/));
    await user.click(item(/^Nach Kostenträger/));
    await user.click(save);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toMatch(/\/v1\/documents\/collections\/reimbursement-sources$/);
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({ collection_ids: ["gesundheit", "steuer"] });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: documentCollectionsQueryKey("household-1"),
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: reimbursementDocumentsQueryKey("household-1"),
    });
  });

  it("zeigt eine verständliche Meldung, wenn die Freigabe fehlt", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ detail: "reimbursement_source_forbidden" }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
    const { onClose } = renderDialog();
    const user = userEvent.setup();
    const dialog = screen.getByRole("dialog", { name: "Akten für Erstattungen" });
    await user.click(within(dialog).getByRole("treeitem", { name: /^Steuer/ }));
    await user.click(within(dialog).getByRole("button", { name: "Speichern" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Quellen für Erstattungen legt der Owner fest oder wer alle Personen verwalten darf.",
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("schließt per Escape ohne zu speichern", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { onClose } = renderDialog();
    await userEvent.setup().keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("DocumentInspector: Akten des Belegs", () => {
  const receipt: ReimbursementDocumentView = {
    id: "beleg-1",
    insured_person_id: "person-b",
    case_id: null,
    document_type: "invoice",
    original_filename: "scan_0001.pdf",
    title: "Rechnung Musterpraxis",
    mime_type: "application/pdf",
    size_bytes: 1024,
    page_count: 1,
    processing_status: "confirmed",
    extraction_confidence: null,
    error_message: null,
    created_at: "2026-08-01T00:00:00Z",
    household_document_id: "dms-1",
    collection_ids: ["musterkasse"],
  };

  it("zeigt die Akten am Beleg und lädt die Belegliste neu, wenn sie sich ändern", async () => {
    const member = { ...musterkasse, path: [{ id: "gesundheit", name: "Gesundheit" }] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        const body = String(url).includes("document_id=dms-1") ? [member] : collections;
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <DocumentInspector
            document={receipt}
            personName="Testperson Beispiel"
            extraction={null}
            extractionLoading={false}
            extractionError={null}
            fileUrl={null}
            fileLoading={false}
            fileError={null}
            confirmPending={false}
            confirmError={null}
            reprocessPending={false}
            deletePending={false}
            onConfirm={vi.fn()}
            onReprocess={vi.fn()}
            onDelete={vi.fn()}
            caseCandidates={[]}
            caseCandidatesLoading={false}
            linkedCaseLabel={null}
            linkPending={false}
            linkError={null}
            onLinkCase={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole("article", { name: "Dokument Rechnung Musterpraxis" }),
    ).toBeInTheDocument();
    const section = await screen.findByRole("region", { name: "Akten" });
    expect(
      await within(section).findByRole("link", { name: /Gesundheit \/ Musterkasse/ }),
    ).toHaveAttribute("href", "/dokumente?collection_id=musterkasse");
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: reimbursementDocumentsQueryKey("household-1"),
    });

    // Eine geänderte Zugehörigkeit lädt die Belege neu (Akten-Filter und Zahlen).
    fireEvent.click(
      within(section).getByRole("button", { name: "Aus Akte Gesundheit / Musterkasse entfernen" }),
    );
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: reimbursementDocumentsQueryKey("household-1"),
      }),
    );
  });
});
