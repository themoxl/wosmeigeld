import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentExtraction } from "../lib/reimbursementsApi";
import type { ReimbursementChain } from "../lib/reimbursementChain";
import type { ReimbursementCase, ReimbursementDocumentView } from "../pages/ReimbursementsPage";
import { ReimbursementsRoutePage } from "../pages/ReimbursementsRoutePage";

/**
 * Deep-Links der Erstattungsseite (docs/THEA.md 4.1) und der Weg aus der
 * Kette in den Beleg: `?case_id=` oeffnet den Vorgang mit seiner Kette,
 * `?document_id=` den Beleg in der Dokumentablage, eine fremde ID ergibt
 * einen dezenten Hinweis statt einer Fehlerseite. Nach dem Schliessen ist der
 * Parameter weg, damit "Zurueck" nicht wieder in den Dialog fuehrt.
 */

const apiMocks = vi.hoisted(() => ({
  listPeople: vi.fn(),
  listCases: vi.fn(),
  getSummary: vi.fn(),
  listDocuments: vi.fn(),
  getExtraction: vi.fn(),
  getCaseCandidates: vi.fn(),
  listPayers: vi.fn(),
  fetchFile: vi.fn(),
  fetchPage: vi.fn(),
  getChain: vi.fn(),
}));

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token" }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({ selectedHouseholdId: "household-1", dateFormat: "de" }),
}));

// Akten-Filter der Belegliste: hier ohne Akten (kein Netzwerk im Test).
vi.mock("../lib/documentsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/documentsApi")>()),
  listDocumentCollections: vi.fn(async () => []),
}));

vi.mock("../lib/reimbursementChain", () => ({
  getReimbursementCaseChain: apiMocks.getChain,
  reimbursementChainQueryKey: (householdId: string, caseId: string) => [
    "reimbursement-chain",
    householdId,
    caseId,
  ],
  reimbursementChainsQueryKey: (householdId: string) => ["reimbursement-chain", householdId],
}));

vi.mock("../lib/reimbursementsApi", () => ({
  createReimbursementPerson: vi.fn(),
  confirmReimbursementExtraction: vi.fn(),
  deleteReimbursementDocument: vi.fn(),
  fetchReimbursementDocumentFile: apiMocks.fetchFile,
  fetchReimbursementDocumentPage: apiMocks.fetchPage,
  getReimbursementCaseCandidates: apiMocks.getCaseCandidates,
  getReimbursementExtraction: apiMocks.getExtraction,
  getReimbursementSummary: apiMocks.getSummary,
  linkReimbursementDocumentCase: vi.fn(),
  listReimbursementCases: apiMocks.listCases,
  listReimbursementDocuments: apiMocks.listDocuments,
  listReimbursementPeople: apiMocks.listPeople,
  reprocessAllReimbursementDocuments: vi.fn(),
  reprocessReimbursementDocument: vi.fn(),
  uploadReimbursementDocument: vi.fn(),
  listReimbursementPayers: apiMocks.listPayers,
  getReimbursementCasePreview: vi.fn(),
  unlinkReimbursementDocumentCase: vi.fn(),
  reimbursementErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : "Fehler",
  reimbursementDocumentsQueryKey: (householdId: string) => ["reimbursement-documents", householdId],
  listReimbursementMarks: vi.fn(async () => []),
  convertMarkToCase: vi.fn(),
  removeReimbursementMark: vi.fn(),
  reimbursementMarksQueryKey: (householdId: string, onlyOpen: boolean) => [
    "reimbursement-marks",
    householdId,
    onlyOpen,
  ],
  listTransactionCandidates: vi.fn(async () => []),
  listCaseAllocations: vi.fn(async () => []),
  createAllocation: vi.fn(),
  deleteAllocation: vi.fn(),
  reimbursementCandidatesQueryKey: (householdId: string, caseId: string | null) => [
    "reimbursement-transaction-candidates",
    householdId,
    caseId,
  ],
  reimbursementAllocationsQueryKey: (householdId: string, caseId: string | null) => [
    "reimbursement-allocations",
    householdId,
    caseId,
  ],
}));

const year = new Date().getFullYear();

const people = [
  {
    id: "person-anna",
    display_name: "Anna",
    birth_date: null,
    linked_user_id: null,
    is_active: true,
    created_at: "2026-01-01T10:00:00Z",
    updated_at: "2026-01-01T10:00:00Z",
  },
];

const cases: ReimbursementCase[] = [
  {
    id: "case-anna",
    person_id: "person-anna",
    person_name: "Anna",
    provider_name: "Praxis am Park",
    invoice_number: "A-101",
    invoice_date: `${year}-07-10`,
    due_date: null,
    billed_minor: 18000,
    reimbursed_minor: 0,
    outstanding_minor: 12000,
    currency: "EUR",
    overall_status: "waiting",
    payment_status: "paid",
    submission_status: "submitted",
    decision_status: "received",
    reimbursement_status: "expected",
    next_action: null,
    document_count: 2,
    updated_at: `${year}-08-01T10:00:00Z`,
  },
];

const documents: ReimbursementDocumentView[] = [
  {
    id: "document-anna",
    insured_person_id: "person-anna",
    case_id: "case-anna",
    document_type: "invoice",
    original_filename: "anna-rechnung.pdf",
    mime_type: "application/pdf",
    size_bytes: 125_000,
    page_count: 2,
    processing_status: "confirmed",
    extraction_confidence: 0.91,
    error_message: null,
    created_at: `${year}-08-02T10:00:00Z`,
  },
];

const extraction: DocumentExtraction = {
  id: "extraction-1",
  document_id: "document-anna",
  model_name: null,
  status: "success",
  confidence: 0.91,
  structured_data: {
    document_type: "invoice",
    person_name: "Anna",
    provider_name: "Praxis am Park",
    invoice_number: "A-101",
    invoice_date: `${year}-07-10`,
    due_date: null,
    billed_minor: 18000,
    expected_minor: null,
    reimbursed_minor: null,
    currency: "EUR",
    external_reference: null,
  },
  field_evidence: {
    billed_minor: {
      source: "text_rule",
      locations: [{ page_number: 2, box: [0.6, 0.7, 0.8, 0.75], method: "pdf_text" }],
    },
  },
  validation_warnings: [],
  confirmed_data: null,
  confirmed_at: `${year}-08-02T11:00:00Z`,
  created_at: `${year}-08-02T10:30:00Z`,
};

const chain: ReimbursementChain = {
  case_id: "case-anna",
  person_id: "person-anna",
  person_name: "Anna",
  provider_name: "Praxis am Park",
  currency: "EUR",
  overall_status: "waiting",
  payment_status: "paid",
  submission_status: "submitted",
  decision_status: "received",
  reimbursement_status: "expected",
  submitted_on: `${year}-07-12`,
  submitted_on_basis: "status_change",
  waiting_days: null,
  waiting_threshold_days: 30,
  lines: [
    {
      invoice: {
        document_id: "document-anna",
        item_index: null,
        label: "Rechnung A-101",
        provider_name: "Praxis am Park",
        invoice_number: "A-101",
        invoice_date: `${year}-07-10`,
        billed_minor: 18000,
        evidence: {
          document_id: "document-anna",
          field: "billed_minor",
          page_number: 2,
          box: [0.6, 0.7, 0.8, 0.75],
          method: "pdf_text",
          rotation: 0,
          approximate: false,
        },
      },
      decisions: [
        {
          source: "manual",
          submission_id: null,
          payer_id: null,
          payer_name: null,
          payer_type: null,
          reference: null,
          statement_date: null,
          recorded_on: null,
          status: "partial",
          approved_minor: 12000,
          deductible_minor: 0,
          noncovered_minor: 0,
          document_id: null,
          item_index: null,
          evidence: null,
        },
      ],
      approved_minor: 12000,
      difference_minor: 6000,
      deductible_minor: 0,
      noncovered_minor: 0,
      unexplained_minor: 6000,
      outcome: "reduced",
    },
  ],
  bank: [],
  totals: {
    billed_minor: 18000,
    submitted_minor: 18000,
    approved_minor: 12000,
    expected_minor: 12000,
    received_minor: 0,
    outstanding_minor: 12000,
    excess_received_minor: 0,
    unexplained_minor: 6000,
    deductible_minor: 0,
    noncovered_minor: 0,
    bank_received_minor: 0,
    received_without_booking_minor: 0,
    unverified_received_minor: 0,
    paid_to_provider_minor: 0,
  },
  notes: [],
};

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderAt(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ReimbursementsRoutePage />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const currentLocation = () => screen.getByTestId("location").textContent;

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

describe("Erstattungen: Deep-Links und Kette", () => {
  beforeEach(() => {
    for (const mock of Object.values(apiMocks)) mock.mockReset();
    apiMocks.listPeople.mockResolvedValue(people);
    apiMocks.listCases.mockResolvedValue(cases);
    apiMocks.getSummary.mockResolvedValue({
      year,
      currency: "EUR",
      actionable_count: 0,
      processing_count: 1,
      expected_minor: 12000,
      received_minor: 0,
      final_own_share_minor: 0,
      unresolved_minor: 0,
    });
    apiMocks.listDocuments.mockResolvedValue(documents);
    apiMocks.getExtraction.mockResolvedValue(extraction);
    apiMocks.getCaseCandidates.mockResolvedValue([]);
    apiMocks.listPayers.mockResolvedValue([]);
    apiMocks.fetchFile.mockResolvedValue(new Blob(["%PDF-1.4"], { type: "application/pdf" }));
    apiMocks.fetchPage.mockResolvedValue(new Blob(["png"], { type: "image/png" }));
    apiMocks.getChain.mockResolvedValue(chain);
    URL.createObjectURL = vi.fn(() => "blob:test");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("öffnet mit ?case_id= den Vorgang samt Kette und räumt den Parameter beim Schließen auf", async () => {
    const user = userEvent.setup();
    renderAt("/erstattungen?case_id=case-anna");

    const dialog = await screen.findByRole("dialog", { name: "Praxis am Park" });
    expect(within(dialog).getByRole("tab", { name: "Kette" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await within(dialog).findByText("Gekürzt")).toBeInTheDocument();
    expect(apiMocks.getChain).toHaveBeenCalledWith("test-token", "household-1", "case-anna");
    expect(currentLocation()).toBe("/erstattungen?case_id=case-anna");

    // Der bisherige Ueberblick bleibt ein Register weiter erreichbar.
    await user.click(within(dialog).getByRole("tab", { name: "Überblick" }));
    expect(within(dialog).getByText("6 Prüfpunkte")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Schließen" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(currentLocation()).toBe("/erstattungen");
  });

  it("öffnet mit ?document_id= den Beleg in der Dokumentablage", async () => {
    renderAt("/erstattungen?document_id=document-anna");

    expect(await screen.findByRole("dialog", { name: "anna-rechnung.pdf" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^Dokumente/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("button", { name: /anna-rechnung\.pdf/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("zeigt bei unbekannter ID einen Hinweis statt einer Fehlerseite", async () => {
    const user = userEvent.setup();
    renderAt("/erstattungen?case_id=fremder-fall");

    expect(
      await screen.findByText(/Der verlinkte Erstattungsfall wurde nicht gefunden/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Wurde alles abgerechnet?" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Hinweis ausblenden" }));
    expect(screen.queryByText(/wurde nicht gefunden/)).not.toBeInTheDocument();
    expect(currentLocation()).toBe("/erstattungen");
  });

  it("meldet auch einen unbekannten Beleg dezent", async () => {
    renderAt("/erstattungen?document_id=weg");
    expect(await screen.findByText(/Der verlinkte Beleg wurde nicht gefunden/)).toBeInTheDocument();
  });

  it("führt von der Zahl in der Kette zur markierten Stelle im Beleg", async () => {
    const user = userEvent.setup();
    renderAt("/erstattungen?case_id=case-anna");

    const dialog = await screen.findByRole("dialog", { name: "Praxis am Park" });
    await user.click(
      await within(dialog).findByRole("button", { name: /Seite 2.*Rechnungsbetrag/ }),
    );
    const viewer = await within(dialog).findByRole("region", { name: /^Fundstelle:/ });
    await waitFor(() =>
      expect(apiMocks.fetchPage).toHaveBeenCalledWith(
        "test-token",
        "household-1",
        "document-anna",
        2,
      ),
    );
    expect(within(viewer).getByText("Seite 2 von 2")).toBeInTheDocument();

    await user.click(within(viewer).getByRole("button", { name: "In der Ablage prüfen" }));

    expect(screen.queryByRole("dialog", { name: "Praxis am Park" })).not.toBeInTheDocument();
    expect(currentLocation()).toBe("/erstattungen?document_id=document-anna");
    const inspector = await screen.findByRole("dialog", {
      name: "anna-rechnung.pdf",
    });
    // Der Beleg oeffnet gleich mit der Fundstelle des Rechnungsbetrags.
    const original = within(inspector).getByRole("region", { name: "Originaldokument" });
    expect(await within(original).findByText("Seite 2 von 2")).toBeInTheDocument();
    expect(within(original).getByLabelText("Fundstelle im Original")).toBeInTheDocument();

    await user.click(within(inspector).getByRole("button", { name: "Zurück zum Vorgang" }));
    const restored = await screen.findByRole("dialog", { name: "Praxis am Park" });
    const restoredEvidence = within(restored).getByRole("region", { name: /^Fundstelle:/ });
    expect(within(restoredEvidence).getByText("Seite 2 von 2")).toBeInTheDocument();
    expect(currentLocation()).toBe("/erstattungen?case_id=case-anna");
  });
});
