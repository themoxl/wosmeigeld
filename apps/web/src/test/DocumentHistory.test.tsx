import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DocumentHistory } from "../components/documents/DocumentHistory";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("../components/documents/useDocumentsContext", () => ({
  useDocumentsContext: () => ({ token: "token", householdId: "hh", enabled: true, canEdit: false }),
}));
vi.mock("../auth/AuthProvider", () => ({ useAuth: () => ({ session: { user: { id: "me" } } }) }));
vi.mock("../hooks/useProfile", () => ({
  useFormatDate: () => ({
    formatDate: (value: string) => value,
    formatDateTime: (value: string) => value,
  }),
}));
vi.mock("../lib/documentHistoryApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/documentHistoryApi")>()),
  listDocumentHistory: mocks.list,
}));

describe("DocumentHistory", () => {
  it("loads history only when opened, shows actor and safe changes, and pages read-only", async () => {
    mocks.list.mockImplementation(async (_token, _household, documentId, limit, offset) => ({
      total: 25,
      limit,
      offset,
      items:
        offset === 0
          ? [
              {
                id: "one",
                document_id: documentId,
                actor_user_id: "me",
                event: "document_updated",
                facts: {
                  fields: ["title", "notes", "filed_at"],
                  filed_before: false,
                  filed_after: true,
                },
                created_at: "2026-11-29T10:00:00Z",
              },
            ]
          : [
              {
                id: "two",
                document_id: documentId,
                actor_user_id: null,
                event: "document_updated",
                facts: { fields: ["status"], status_before: "processing", status_after: "ready" },
                created_at: "2026-11-29T09:00:00Z",
              },
            ],
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DocumentHistory documentId="doc" />
      </QueryClientProvider>,
    );
    expect(mocks.list).not.toHaveBeenCalled();
    const details = screen.getByText("Änderungsverlauf").closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await screen.findByText("Titel, Notiz, Ablagestatus");
    expect(screen.getByText("Du")).toBeInTheDocument();
    expect(screen.getByText("Posteingang → Abgelegt")).toBeInTheDocument();
    expect(mocks.list).toHaveBeenCalledWith("token", "hh", "doc", 20, 0);
    await userEvent.click(screen.getByRole("button", { name: "Weiter" }));
    await screen.findByText("Wird gelesen → Bereit");
    expect(screen.getByText("System")).toBeInTheDocument();
    expect(mocks.list).toHaveBeenCalledWith("token", "hh", "doc", 20, 20);
    expect(screen.queryByRole("button", { name: "Löschen" })).toBeNull();
  });
});
