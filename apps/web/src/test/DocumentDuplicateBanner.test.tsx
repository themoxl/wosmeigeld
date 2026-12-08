import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DocumentDuplicateBanner,
  type DocumentDuplicateBannerProps,
} from "../components/documents/DocumentDuplicateBanner";

/** Duplikat-Hinweis in der Detailansicht: Original öffnen und "Kein Duplikat". */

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

let calls: { method: string; path: string }[] = [];
let failure: string | null = null;

function respond(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  });
}

beforeEach(() => {
  calls = [];
  failure = null;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://test.local",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname });
      if (url.pathname === "/v1/documents/doc-copy/not-duplicate" && method === "POST")
        return failure
          ? respond({ detail: failure }, 409)
          : respond({ applied: 1, conflicts: 0, skipped: 0 });
      return respond({ detail: "not_found" }, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const DUPLICATE: DocumentDuplicateBannerProps["document"] = {
  id: "doc-copy",
  duplicate_of_id: "doc-original",
  duplicate_of_title: "Mietvertrag Musterstraße",
};

function renderBanner(props: Partial<DocumentDuplicateBannerProps> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onOpenDocument = vi.fn();
  const element = (next: Partial<DocumentDuplicateBannerProps>) => (
    <QueryClientProvider client={client}>
      <DocumentDuplicateBanner
        document={DUPLICATE}
        canEdit
        onOpenDocument={onOpenDocument}
        {...next}
      />
    </QueryClientProvider>
  );
  const rendered = render(element(props));
  return {
    ...rendered,
    client,
    onOpenDocument,
    rerenderWith: (next: Partial<DocumentDuplicateBannerProps>) =>
      rendered.rerender(element({ ...props, ...next })),
  };
}

describe("DocumentDuplicateBanner", () => {
  it("nennt das Original und öffnet es", async () => {
    const user = userEvent.setup();
    const { onOpenDocument } = renderBanner();
    expect(screen.getByRole("note")).toHaveTextContent("Duplikat von „Mietvertrag Musterstraße“");
    await user.click(screen.getByRole("button", { name: "Original öffnen" }));
    expect(onOpenDocument).toHaveBeenCalledWith("doc-original");
  });

  it("nimmt die Markierung mit „Kein Duplikat“ zurück und lädt die Dokumente neu", async () => {
    const user = userEvent.setup();
    const { client, rerenderWith } = renderBanner();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await user.click(screen.getByRole("button", { name: "Kein Duplikat" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: "POST",
        path: "/v1/documents/doc-copy/not-duplicate",
      }),
    );
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["household-documents", "household-1"] }),
    );
    // Das neu geladene Dokument ist kein Duplikat mehr.
    rerenderWith({ document: { ...DUPLICATE, duplicate_of_id: null, duplicate_of_title: null } });
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Das Dokument erscheint wieder in den Listen",
    );
  });

  it("zeigt bei einem unsichtbaren Original keinen Öffnen-Knopf", () => {
    renderBanner({ document: { ...DUPLICATE, duplicate_of_title: null } });
    expect(screen.getByRole("note")).toHaveTextContent(
      "Duplikat eines Dokuments, das du nicht sehen kannst",
    );
    expect(screen.queryByRole("button", { name: "Original öffnen" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Kein Duplikat" })).toBeInTheDocument();
  });

  it("bietet ohne Schreibrecht nur das Öffnen an", () => {
    renderBanner({ canEdit: false });
    expect(screen.getByRole("button", { name: "Original öffnen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Kein Duplikat" })).not.toBeInTheDocument();
  });

  it("meldet einen Fehler verständlich", async () => {
    const user = userEvent.setup();
    failure = "household_document_not_duplicate";
    renderBanner();
    await user.click(screen.getByRole("button", { name: "Kein Duplikat" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Dieses Dokument ist nicht als Duplikat markiert.",
    );
  });

  it("zeigt ohne Markierung nichts", () => {
    const { container } = renderBanner({
      document: { id: "doc-copy", duplicate_of_id: null, duplicate_of_title: null },
    });
    expect(container).toBeEmptyDOMElement();
  });
});
