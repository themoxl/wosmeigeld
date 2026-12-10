import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { OpenPaymentsPage } from "../pages/OpenPaymentsPage";
import { ApiError } from "../lib/api";
import type { OpenPayment, OpenPaymentList } from "../lib/openPaymentsApi";
import type { PaperlessDocumentItem } from "../lib/paperlessApi";

const api = vi.hoisted(() => ({
  listOpenPayments: vi.fn(),
  reviewOpenPayment: vi.fn(),
  updateOpenPayment: vi.fn(),
  createOpenPayment: vi.fn(),
  deleteOpenPayment: vi.fn(),
  markOpenPaymentPaid: vi.fn(),
  reopenOpenPayment: vi.fn(),
  dismissOpenPayment: vi.fn(),
  listPaymentCandidates: vi.fn(),
  confirmPaymentMatch: vi.fn(),
  rejectPaymentMatch: vi.fn(),
  reconcileOpenPayments: vi.fn(),
}));

const paperless = vi.hoisted(() => ({
  listPaperlessDocuments: vi.fn(),
  recheckPaperlessDocument: vi.fn(),
  createPaymentFromDocument: vi.fn(),
  requestPaperlessSync: vi.fn(),
  fetchPaperlessDocumentFile: vi.fn(),
}));

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "jwt-token" }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { household_id: "household-1", name: "Testhaushalt", role: "editor" },
    dateFormat: "de",
  }),
}));

vi.mock("../lib/openPaymentsApi", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/openPaymentsApi")>();
  return { ...original, ...api };
});

vi.mock("../lib/paperlessApi", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/paperlessApi")>();
  return { ...original, ...paperless };
});

function payment(overrides: Partial<OpenPayment> = {}): OpenPayment {
  return {
    id: "pay-1",
    source: "paperless",
    kind: "transfer",
    status: "open",
    due_state: "overdue",
    days_until_due: -2,
    is_reminder: false,
    reminder_of_id: null,
    title: "Rechnung 4711",
    creditor_name: "Stadtwerke Muster",
    creditor_iban: "DE89370400440532013000",
    creditor_bic: "COBADEFFXXX",
    amount_minor: 12345,
    fee_minor: null,
    currency: "EUR",
    invoice_number: "4711",
    invoice_date: "2026-11-20",
    due_date: "2026-12-08",
    payment_reference: "RE 4711",
    evidence: { amount_minor: "Gesamtbetrag 123,45 EUR" },
    warnings: [],
    reviewed_at: null,
    review_note: "Mit Original verglichen",
    paid_on: null,
    paid_via: null,
    dismissed_reason: null,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    paperless: null,
    match: null,
    ...overrides,
  };
}

function list(items: OpenPayment[], overrides: Partial<OpenPaymentList> = {}): OpenPaymentList {
  return {
    items,
    summary: {
      open_count: 3,
      open_total_minor: 32345,
      overdue_count: 1,
      overdue_total_minor: 12345,
      due_soon_count: 1,
      due_soon_total_minor: 5000,
      expected_count: 1,
      expected_total_minor: 15000,
      unreviewed_count: 3,
      suggested_count: 1,
      without_amount_count: 0,
    },
    paperless: {
      connected: true,
      status: "active",
      status_message: null,
      sync_enabled: true,
      last_success_at: null,
      pending_count: 2,
      failed_count: 0,
      ai_note: null,
    },
    can_edit: true,
    ...overrides,
  };
}

const overdue = payment();
const dueSoon = payment({
  id: "pay-2",
  due_state: "due_soon",
  days_until_due: 3,
  title: "Handwerker",
  creditor_name: "Maler Beispiel",
  source: "manual",
  amount_minor: 5000,
  due_date: "2026-12-13",
  review_note: null,
  warnings: ["duplicate_of:pay-1", "iban_invalid", "something_new"],
  match: {
    id: "match-1",
    transaction_id: "tx-1",
    status: "suggested",
    source: "rule",
    score: 0.9,
    evidence: "Betrag stimmt",
    booked_date: "2026-12-09",
    amount_minor: -5000,
    currency: "EUR",
    payee: "Maler Beispiel",
    purpose: "Rechnung 17",
    account_name: "Girokonto",
  },
});
const debit = payment({
  id: "pay-3",
  kind: "direct_debit",
  due_state: "expected",
  days_until_due: 5,
  title: "Versicherung",
  creditor_name: "Versicherung AG",
  amount_minor: 15000,
  review_note: null,
});
const paid = payment({
  id: "pay-4",
  status: "paid",
  due_state: "done",
  days_until_due: null,
  title: "Strom November",
  creditor_name: "Energie GmbH",
  paid_on: "2026-12-01",
  paid_via: "transaction",
  review_note: null,
});

function renderPage(path = "/zahlungen") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <OpenPaymentsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("OpenPaymentsPage", () => {
  beforeEach(() => {
    api.listOpenPayments.mockResolvedValue(list([overdue, dueSoon, debit, paid]));
    api.reviewOpenPayment.mockImplementation((_t, _h, id: string, input) =>
      Promise.resolve(
        payment({
          id,
          reviewed_at: input.reviewed ? "2026-12-10T08:00:00Z" : null,
          review_note: input.note,
        }),
      ),
    );
    paperless.listPaperlessDocuments.mockResolvedValue({ items: [], total: 0 });
    // jsdom kennt keine Object-URLs.
    URL.createObjectURL = vi.fn(() => "blob:preview");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("zeigt Summen und gruppiert die offenen Zahlungen nach Fälligkeit", async () => {
    renderPage();
    const overdueSection = await screen.findByRole("region", { name: /^Überfällig/ });
    expect(within(overdueSection).getByText("Stadtwerke Muster")).toBeInTheDocument();
    expect(within(overdueSection).getByText("seit 2 Tagen überfällig")).toBeInTheDocument();

    const headings = screen
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent?.replace(/\s*\d+$/, ""));
    expect(headings).toEqual(["Überfällig", "Bald fällig (7 Tage)", "Wird abgebucht"]);

    const soon = screen.getByRole("region", { name: /^Bald fällig/ });
    expect(within(soon).getByText("in 3 Tagen")).toBeInTheDocument();
    expect(within(soon).getByText("Möglicherweise doppelt")).toBeInTheDocument();
    expect(within(soon).getByText("IBAN ungültig – nicht übernommen")).toBeInTheDocument();
    expect(within(soon).getByText("something_new")).toBeInTheDocument();
    expect(within(soon).getByText("von Hand")).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: /^Wird abgebucht/ })).getByText("Lastschrift"),
    ).toBeInTheDocument();

    const sums = screen.getByLabelText("Summen");
    expect(within(sums).getByText("Diese Woche fällig")).toBeInTheDocument();
    expect(within(sums).getByText("323,45 €")).toBeInTheDocument();
    // Erledigtes steht nur im eigenen Register.
    expect(screen.queryByText("Energie GmbH")).not.toBeInTheDocument();
  });

  it("bestätigt eine gefundene Zahlung einzeln", async () => {
    const user = userEvent.setup();
    api.confirmPaymentMatch.mockResolvedValue({ ...dueSoon, status: "paid", due_state: "done" });
    renderPage();
    const match = await screen.findByRole("group", { name: "Gefundene Zahlung" });
    expect(match).toHaveTextContent(
      "Zahlung gefunden: 09.12.2026 -50,00 € · Maler Beispiel · Girokonto (Betrag stimmt)",
    );
    await user.click(within(match).getByRole("button", { name: "Bestätigen" }));
    await waitFor(() =>
      expect(api.confirmPaymentMatch).toHaveBeenCalledWith("jwt-token", "household-1", "match-1"),
    );
    expect(api.rejectPaymentMatch).not.toHaveBeenCalled();
    // Der Klick auf den Knopf öffnet nicht nebenbei die Seitenleiste.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("verwirft eine gefundene Zahlung mit „Nicht diese“", async () => {
    const user = userEvent.setup();
    api.rejectPaymentMatch.mockResolvedValue({ ...dueSoon, match: null });
    renderPage();
    const match = await screen.findByRole("group", { name: "Gefundene Zahlung" });
    await user.click(within(match).getByRole("button", { name: "Nicht diese" }));
    await waitFor(() =>
      expect(api.rejectPaymentMatch).toHaveBeenCalledWith("jwt-token", "household-1", "match-1"),
    );
  });

  it("hakt eine Zeile ab und behält den Vermerk", async () => {
    const user = userEvent.setup();
    renderPage();
    const checkbox = await screen.findByRole("checkbox", { name: "Stadtwerke Muster geprüft" });
    expect(checkbox).not.toBeChecked();
    api.listOpenPayments.mockResolvedValue(
      list([{ ...overdue, reviewed_at: "2026-12-10T08:00:00Z" }, dueSoon, debit, paid]),
    );
    await user.click(checkbox);
    await waitFor(() =>
      expect(api.reviewOpenPayment).toHaveBeenCalledWith("jwt-token", "household-1", "pay-1", {
        reviewed: true,
        note: "Mit Original verglichen",
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Stadtwerke Muster geprüft" })).toBeChecked(),
    );
  });

  it("bietet nirgends ein „alle übernehmen“ oder „alle bestätigen“ an", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("region", { name: /^Überfällig/ });
    expect(screen.queryByRole("button", { name: /alle/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Erledigt" }));
    expect(await screen.findByText("Energie GmbH")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /alle/i })).not.toBeInTheDocument();
  });

  it("öffnet eine Zahlung über den Direktlink ?payment_id=", async () => {
    renderPage("/zahlungen?payment_id=pay-1");
    expect(await screen.findByRole("dialog", { name: "Stadtwerke Muster" })).toBeInTheDocument();
  });

  it("öffnet eine Zahlung in der Seitenleiste und speichert nur geänderte Felder", async () => {
    const user = userEvent.setup();
    api.updateOpenPayment.mockResolvedValue({ ...overdue, amount_minor: 13000 });
    renderPage();
    await user.click(await screen.findByText("Stadtwerke Muster"));
    const panel = await screen.findByRole("dialog", { name: "Stadtwerke Muster" });
    expect(within(panel).getByText("Laut Dokument: „Gesamtbetrag 123,45 EUR“")).toBeInTheDocument();

    const amount = within(panel).getByLabelText("Betrag (€)");
    expect(amount).toHaveValue("123,45");
    await user.clear(amount);
    await user.type(amount, "130");
    await user.click(within(panel).getByRole("button", { name: "Änderungen speichern" }));
    await waitFor(() =>
      expect(api.updateOpenPayment).toHaveBeenCalledWith("jwt-token", "household-1", "pay-1", {
        amount_minor: 13000,
      }),
    );
  });

  it("zeigt die Meldung des Servers, wenn eine Korrektur abgelehnt wird", async () => {
    const user = userEvent.setup();
    api.updateOpenPayment.mockRejectedValue(
      new ApiError("Value error, Die IBAN ist ungültig (Prüfziffer oder Länge stimmt nicht).", 422),
    );
    renderPage();
    await user.click(await screen.findByText("Stadtwerke Muster"));
    const panel = await screen.findByRole("dialog", { name: "Stadtwerke Muster" });
    const iban = within(panel).getByLabelText("IBAN");
    await user.clear(iban);
    await user.type(iban, "DE00 1234");
    await user.click(within(panel).getByRole("button", { name: "Änderungen speichern" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      /^Die IBAN ist ungültig \(Prüfziffer oder Länge stimmt nicht\)\.$/,
    );
    expect(api.updateOpenPayment).toHaveBeenCalledWith("jwt-token", "household-1", "pay-1", {
      creditor_iban: "DE001234",
    });
  });

  it("kopiert IBAN und Betrag zum Überweisen", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByText("Stadtwerke Muster"));
    const panel = await screen.findByRole("dialog", { name: "Stadtwerke Muster" });
    await user.click(within(panel).getByRole("button", { name: "IBAN kopieren" }));
    expect(await navigator.clipboard.readText()).toBe("DE89370400440532013000");
    expect(await within(panel).findByText("kopiert")).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Betrag kopieren" }));
    expect(await navigator.clipboard.readText()).toBe("123,45");
  });

  it("markiert als bezahlt mit einer gewählten Buchung", async () => {
    const user = userEvent.setup();
    api.listPaymentCandidates.mockResolvedValue([
      {
        transaction_id: "tx-9",
        booked_date: "2026-12-09",
        amount_minor: -12345,
        currency: "EUR",
        payee: "Stadtwerke Muster",
        purpose: "RE 4711",
        account_name: "Girokonto",
        score: 0.85,
        evidence: "Betrag stimmt, Rechnungsnummer im Verwendungszweck",
      },
    ]);
    api.markOpenPaymentPaid.mockResolvedValue({ ...overdue, status: "paid", due_state: "done" });
    renderPage();
    await user.click(await screen.findByText("Stadtwerke Muster"));
    const panel = await screen.findByRole("dialog", { name: "Stadtwerke Muster" });
    await user.click(within(panel).getByRole("button", { name: "Als bezahlt markieren" }));

    const dialog = await screen.findByRole("dialog", { name: "Als bezahlt markieren" });
    expect(await within(dialog).findByText(/Übereinstimmung 85 %/)).toBeInTheDocument();
    const submit = within(dialog).getByRole("button", { name: "Als bezahlt markieren" });
    expect(submit).toBeDisabled();
    await user.click(within(dialog).getByRole("radio", { name: /09\.12\.2026/ }));
    await user.click(submit);
    await waitFor(() =>
      expect(api.markOpenPaymentPaid).toHaveBeenCalledWith("jwt-token", "household-1", "pay-1", {
        transaction_id: "tx-9",
      }),
    );
  });

  it("zeigt das Paperless-Dokument neben den Angaben", async () => {
    const user = userEvent.setup();
    api.listOpenPayments.mockResolvedValue(
      list([
        payment({
          paperless: {
            id: "doc-uuid-1",
            paperless_id: 42,
            title: "Rechnung Stadtwerke",
            correspondent: "Stadtwerke Muster",
            document_type: "Rechnung",
            created_date: "2026-11-20",
            added_at: "2026-11-21T09:00:00Z",
            url: "http://paperless:8000/documents/42/details",
          },
        }),
      ]),
    );
    paperless.fetchPaperlessDocumentFile.mockResolvedValue(
      new Blob(["%PDF-1.7"], { type: "application/pdf" }),
    );
    renderPage();
    await user.click(await screen.findByText("Stadtwerke Muster"));
    const panel = await screen.findByRole("dialog", { name: "Stadtwerke Muster" });
    expect(await within(panel).findByTitle("Dokument: Rechnung Stadtwerke")).toHaveAttribute(
      "src",
      "blob:preview",
    );
    expect(paperless.fetchPaperlessDocumentFile).toHaveBeenCalledWith(
      "jwt-token",
      "household-1",
      "doc-uuid-1",
      "preview",
    );
    expect(within(panel).getByRole("link", { name: "In Paperless öffnen" })).toHaveAttribute(
      "target",
      "_blank",
    );
  });

  it("zeigt Betrachtern alles nur zum Lesen", async () => {
    api.listOpenPayments.mockResolvedValue(list([overdue, dueSoon], { can_edit: false }));
    renderPage();
    expect(
      await screen.findByRole("checkbox", { name: "Stadtwerke Muster geprüft" }),
    ).toBeDisabled();
    expect(screen.queryByRole("button", { name: "+ Zahlung erfassen" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Bestätigen" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Jetzt abrufen" })).not.toBeInTheDocument();
    expect(screen.getByText(/Abhaken, ändern und erledigen können Editoren/)).toBeInTheDocument();
  });

  it("verweist ohne Paperless-Verbindung auf die Einstellungen und zeigt den leeren Zustand", async () => {
    api.listOpenPayments.mockResolvedValue(
      list([], {
        paperless: {
          connected: false,
          status: null,
          status_message: null,
          sync_enabled: false,
          last_success_at: null,
          pending_count: 0,
          failed_count: 0,
          ai_note: null,
        },
      }),
    );
    renderPage();
    expect(await screen.findByRole("link", { name: "Paperless verbinden" })).toHaveAttribute(
      "href",
      "/einstellungen?tab=paperless",
    );
    expect(screen.getByText("Nichts offen.")).toBeInTheDocument();
  });

  it("stößt den Paperless-Abruf an", async () => {
    const user = userEvent.setup();
    paperless.requestPaperlessSync.mockResolvedValue({ queued: true });
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Jetzt abrufen" }));
    await waitFor(() =>
      expect(paperless.requestPaperlessSync).toHaveBeenCalledWith("jwt-token", "household-1"),
    );
    expect(await screen.findByText(/Abruf angestoßen/)).toBeInTheDocument();
  });

  it("legt eine Zahlung von Hand an", async () => {
    const user = userEvent.setup();
    api.createOpenPayment.mockResolvedValue(payment({ id: "pay-new", source: "manual" }));
    renderPage();
    await user.click(await screen.findByRole("button", { name: "+ Zahlung erfassen" }));
    const dialog = await screen.findByRole("dialog", { name: "Zahlung erfassen" });
    await user.click(within(dialog).getByRole("button", { name: "Zahlung anlegen" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Bitte einen Titel angeben.");
    await user.type(within(dialog).getByLabelText("Titel"), "Heizungswartung");
    await user.type(within(dialog).getByLabelText("Betrag (€)"), "1.234,50");
    await user.click(within(dialog).getByRole("button", { name: "Zahlung anlegen" }));
    await waitFor(() =>
      expect(api.createOpenPayment).toHaveBeenCalledWith(
        "jwt-token",
        "household-1",
        expect.objectContaining({
          title: "Heizungswartung",
          amount_minor: 123450,
          kind: "transfer",
          creditor_iban: null,
          due_date: null,
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Zahlung erfassen" })).not.toBeInTheDocument(),
    );
  });

  it("listet geprüfte Dokumente mit Urteil und macht auf Wunsch doch eine Zahlung daraus", async () => {
    const user = userEvent.setup();
    const document: PaperlessDocumentItem = {
      id: "doc-7",
      paperless_id: 7,
      title: "Kontoauszug Oktober",
      correspondent: "Bank",
      document_type: "Kontoauszug",
      created_date: "2026-11-01",
      added_at: "2026-11-02T08:00:00Z",
      check_status: "checked",
      verdict: "no_payment",
      verdict_reason: "Nur eine Übersicht, keine Forderung.",
      check_message: null,
      checked_at: "2026-11-02T08:05:00Z",
      url: "http://paperless:8000/documents/7/details",
      open_payment_id: null,
      open_payment_status: null,
    };
    paperless.listPaperlessDocuments.mockResolvedValue({ items: [document], total: 1 });
    paperless.createPaymentFromDocument.mockResolvedValue(payment({ id: "pay-7" }));
    renderPage("/zahlungen?tab=dokumente");
    const table = await screen.findByRole("table", { name: "Geprüfte Dokumente" });
    expect(within(table).getByText("Keine Zahlung")).toBeInTheDocument();
    expect(within(table).getByText("Nur eine Übersicht, keine Forderung.")).toBeInTheDocument();
    await user.click(within(table).getByRole("button", { name: "Doch bezahlen" }));
    await waitFor(() =>
      expect(paperless.createPaymentFromDocument).toHaveBeenCalledWith(
        "jwt-token",
        "household-1",
        "doc-7",
      ),
    );
    expect(paperless.listPaperlessDocuments).toHaveBeenCalledWith("jwt-token", "household-1", {
      limit: 25,
      offset: 0,
      withoutPayment: false,
    });
  });
});
