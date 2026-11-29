import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentRemindersPanel } from "../components/documents/DocumentRemindersPanel";
import { DocumentReminderOverview } from "../components/documents/DocumentReminderOverview";
import type { DocumentReminder, DocumentReminderProposal } from "../lib/documentRemindersApi";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  proposals: vi.fn(),
  confirm: vi.fn(),
  create: vi.fn(),
  status: vi.fn(),
  canEdit: true,
}));

vi.mock("../components/documents/useDocumentsContext", () => ({
  useDocumentsContext: () => ({
    token: "token",
    householdId: "hh",
    enabled: true,
    canEdit: mocks.canEdit,
  }),
}));
vi.mock("../hooks/useProfile", () => ({
  useFormatDate: () => ({ formatDate: (value: string) => value }),
}));
vi.mock("../lib/documentRemindersApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/documentRemindersApi")>()),
  listDocumentReminders: mocks.list,
  getDocumentReminderProposals: mocks.proposals,
  confirmDocumentReminder: mocks.confirm,
  createDocumentReminder: mocks.create,
  setDocumentReminderStatus: mocks.status,
}));

const proposal: DocumentReminderProposal = {
  key: "key-a",
  title: "Zahlungsziel laut Dokument",
  kind: "payment",
  due_on: "2026-11-25",
  source_page: 2,
  source_quote: "Zahlbar bis 25.11.2026",
};
const reminder: DocumentReminder = {
  id: "reminder-1",
  document_id: "doc",
  document_title: "Rechnung",
  title: proposal.title,
  kind: proposal.kind,
  status: "open",
  due_on: proposal.due_on,
  note: null,
  source: "ocr",
  source_page: 2,
  source_quote: proposal.source_quote,
  created_at: "2026-11-29T10:00:00Z",
  updated_at: "2026-11-29T10:00:00Z",
};
let reminders: DocumentReminder[];
let draft: DocumentReminderProposal[];

function renderWithQuery(element: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

function openDetail() {
  const details = screen.getByText("Fristen & Erinnerungen").closest("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
}

describe("DocumentReminders", () => {
  beforeEach(() => {
    mocks.canEdit = true;
    reminders = [];
    draft = [proposal];
    vi.clearAllMocks();
    mocks.list.mockImplementation(async () => ({
      items: reminders,
      total: reminders.length,
      overdue_count: reminders.filter((item) => item.status === "open").length,
      upcoming_count: 0,
      today: "2026-11-29",
      until: null,
    }));
    mocks.proposals.mockImplementation(async () => ({ items: draft, truncated: false }));
    mocks.confirm.mockImplementation(async () => {
      reminders = [reminder];
      draft = [];
      return reminder;
    });
    mocks.create.mockImplementation(async (_token, _household, input) => {
      const item = {
        ...reminder,
        ...input,
        source: "manual",
        source_page: null,
        source_quote: null,
      };
      reminders = [item];
      return item;
    });
    mocks.status.mockImplementation(async (_token, _household, item, status) => {
      reminders = [{ ...item, status }];
      return reminders[0];
    });
  });

  it("shows evidence without creating anything until an explicit confirmation", async () => {
    const openPage = vi.fn();
    renderWithQuery(
      <DocumentRemindersPanel documentId="doc" documentStatus="ready" onOpenPage={openPage} />,
    );
    await screen.findByText("1 Vorschlag");
    expect(mocks.confirm).not.toHaveBeenCalled();
    openDetail();
    await screen.findByText(/Zahlbar bis 25\.11\.2026/);
    expect(mocks.confirm).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Seite 2" }));
    expect(openPage).toHaveBeenCalledWith(2);
    await userEvent.click(screen.getByRole("button", { name: "Als Erinnerung übernehmen" }));
    expect(mocks.confirm).toHaveBeenCalledWith("token", "hh", "doc", "key-a");
    await screen.findByRole("button", { name: "Erledigt" });
    await userEvent.click(screen.getByRole("button", { name: "Erledigt" }));
    expect(mocks.status).toHaveBeenCalledWith("token", "hh", reminder, "done");
    await screen.findByRole("button", { name: "Erneut öffnen" });
  });

  it("allows manual reminders on pending documents without invoking OCR proposals", async () => {
    renderWithQuery(<DocumentRemindersPanel documentId="doc" documentStatus="pending" />);
    openDetail();
    await userEvent.click(screen.getByRole("button", { name: "+ Erinnerung anlegen" }));
    await userEvent.type(screen.getByLabelText("Titel"), "Nachfragen");
    fireEvent.change(screen.getByLabelText("Datum"), { target: { value: "2026-12-01" } });
    await userEvent.click(screen.getByRole("button", { name: "Speichern" }));
    expect(mocks.create).toHaveBeenCalledWith("token", "hh", {
      document_id: "doc",
      title: "Nachfragen",
      due_on: "2026-12-01",
      kind: "other",
      note: null,
    });
    expect(mocks.proposals).not.toHaveBeenCalled();
  });

  it("keeps viewers read only and opens exact document pages from Wiedervorlage", async () => {
    mocks.canEdit = false;
    reminders = [reminder];
    const openDocument = vi.fn();
    renderWithQuery(
      <>
        <DocumentRemindersPanel documentId="doc" documentStatus="ready" />
        <DocumentReminderOverview onOpenDocument={openDocument} />
      </>,
    );
    openDetail();
    await screen.findByText("1 offen");
    expect(screen.queryByRole("button", { name: "Erledigt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "+ Erinnerung anlegen" })).toBeNull();
    await userEvent.click(screen.getByText("Wiedervorlage"));
    await userEvent.click(await screen.findByRole("button", { name: "Rechnung · Seite 2" }));
    expect(openDocument).toHaveBeenCalledWith("doc", 2);
    expect(mocks.proposals).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mocks.list).toHaveBeenCalledWith(
        "token",
        "hh",
        expect.objectContaining({ status: "open", limit: 8 }),
      ),
    );
  });
});
