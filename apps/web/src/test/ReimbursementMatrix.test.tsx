import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ReimbursementMatrix,
  type MatrixDocument,
} from "../components/reimbursements/ReimbursementMatrix";
import type {
  CheckKey,
  CheckStatus,
  MatchSuggestion,
  OverviewCheck,
  OverviewCheckReview,
  OverviewReceipt,
  OverviewSubmission,
  ReimbursementOverview,
} from "../lib/reimbursementsApi";

const SUBMISSION = "00000000-0000-4000-8000-000000000001";
const STATEMENT = "00000000-0000-4000-8000-000000000002";
const SECOND_SUBMISSION = "00000000-0000-4000-8000-000000000003";
const SECOND_STATEMENT = "00000000-0000-4000-8000-000000000004";

const KEYS: CheckKey[] = ["receipt_statement", "covered", "bank"];

const ok = (note: string | null = null): OverviewCheckReview => ({
  verdict: "ok",
  note,
  reviewed_at: "2026-12-08T10:00:00Z",
  lapsed: false,
});
const finding = (note: string): OverviewCheckReview => ({ ...ok(note), verdict: "finding" });

/** Drei Prüfpunkte in fester Reihenfolge; Signatur je Fall und Punkt. */
function checks(
  caseId: string,
  statuses: [CheckStatus, CheckStatus, CheckStatus],
  reviews: (OverviewCheckReview | null)[] = [],
): OverviewCheck[] {
  return KEYS.map((key, index) => ({
    key,
    status: statuses[index] ?? "na",
    expected_minor: null,
    actual_minor: null,
    detail: `Regel ${key} für ${caseId}`,
    signature: `sig-${caseId}-${key}`,
    review: reviews[index] ?? null,
  }));
}

function receipt(overrides: Partial<OverviewReceipt>): OverviewReceipt {
  const pageNumber = overrides.page_number === undefined ? 2 : overrides.page_number;
  return {
    document_id: SUBMISSION,
    item_index: 0,
    page_number: pageNumber,
    pages: pageNumber === null ? [] : [pageNumber],
    case_id: "case-1",
    label: "Muster-Apotheke",
    receipt_kind: "pharmacy",
    patient_name: null,
    billed_minor: 10000,
    read_billed_minor: 10000,
    statement_billed_minor: 10000,
    approved_minor: 10000,
    received_minor: 0,
    deductible_minor: 0,
    noncovered_minor: 0,
    status: "reimbursed",
    waiting_days: null,
    automatic: false,
    evidence: null,
    statement_number: null,
    statement_document_id: null,
    statement_item_index: null,
    statement_date: null,
    submitted_on: "2026-12-02",
    submission_reference: "10000042",
    reviewed_at: null,
    review_note: null,
    bookings: [],
    grouping: [],
    checks: checks("case-1", ["na", "na", "na"]),
    ...overrides,
  };
}

function submission(overrides: Partial<OverviewSubmission>): OverviewSubmission {
  return {
    document_id: SUBMISSION,
    reference: "10000042",
    submitted_on: "2026-12-02",
    billed_minor: 0,
    approved_minor: 0,
    received_minor: 0,
    receipts: [],
    photo_pages: [],
    regroupable: false,
    grouped_by_hand: false,
    ...overrides,
  };
}

// Kopfzahlen passend zu den Zeilen: angefragt 477,18 = erstattet 300,00 +
// Eigenanteil 145,00 + noch ohne Abrechnung 32,18; die Kopie zählt nicht.
// Prüfpunkte: 11 beurteilbar, 5 beurteilt; offen in Matrix-Reihenfolge:
// Praxis (alle drei), Zahnarzt (Beleg = Abrechnung entfallen, Konto), Apotheke am Markt.
const overview: ReimbursementOverview = {
  year: 2026,
  currency: "EUR",
  submitted_minor: 47718,
  approved_minor: 30000,
  received_minor: 22000,
  own_share_minor: 14500,
  open_minor: 11218,
  pending_minor: 3218,
  in_transit_minor: 8000,
  deductible_minor: 8500,
  duplicate_count: 1,
  duplicate_minor: 10000,
  unknown_amount_count: 0,
  review_count: 0,
  processing_count: 0,
  suggestion_count: 1,
  patient_hints: [],
  submissions: [
    submission({
      billed_minor: 33218,
      approved_minor: 18000,
      received_minor: 10000,
      photo_pages: [2, 3, 4, 5],
      regroupable: true,
      receipts: [
        receipt({
          case_id: "case-paid",
          label: "Muster-Apotheke",
          status: "paid_out",
          received_minor: 10000,
          automatic: true,
          evidence: "Betrag gleich, 3 Tage nach Eingang",
          statement_document_id: STATEMENT,
          statement_number: "26 12 00001",
          statement_date: "2026-12-05",
          reviewed_at: "2026-12-08T10:00:00Z",
          bookings: [
            {
              transaction_id: "tx-1",
              booked_on: "2026-12-08",
              amount_minor: 10000,
              payee: "Krankenversicherung Beispiel",
            },
          ],
          checks: checks("case-paid", ["passed", "passed", "passed"], [ok(), ok(), ok()]),
        }),
        receipt({
          case_id: "case-partial",
          item_index: 1,
          page_number: 3,
          label: "Praxis Beispiel",
          receipt_kind: "doctor",
          patient_name: "Kind Beispiel",
          approved_minor: 8000,
          deductible_minor: 2000,
          status: "reimbursed",
          statement_document_id: STATEMENT,
          statement_number: "26 12 00001",
          statement_item_index: 1,
          statement_date: "2026-12-05",
          checks: checks("case-partial", ["passed", "passed", "missing"]),
        }),
        receipt({
          case_id: "case-double",
          item_index: 2,
          page_number: 4,
          label: "Muster-Apotheke (Kopie)",
          approved_minor: 0,
          noncovered_minor: 10000,
          status: "duplicate",
          checks: checks("case-double", ["na", "na", "na"]),
        }),
        receipt({
          case_id: "case-open",
          item_index: 3,
          page_number: 5,
          label: "Sanitätshaus Muster",
          receipt_kind: "aid",
          billed_minor: 3218,
          read_billed_minor: 3218,
          statement_billed_minor: null,
          approved_minor: 0,
          status: "open_match",
          checks: checks("case-open", ["open", "open", "open"]),
        }),
      ],
    }),
    submission({
      document_id: SECOND_SUBMISSION,
      reference: "10000043",
      submitted_on: "2026-12-04",
      billed_minor: 24500,
      approved_minor: 12000,
      received_minor: 12000,
      photo_pages: [2, 3, 4, 5, 6, 7, 8, 9],
      receipts: [
        receipt({
          document_id: SECOND_SUBMISSION,
          case_id: "case-cut",
          pages: [2, 3, 4, 5, 6],
          label: "Zahnarztpraxis Muster",
          receipt_kind: "dentist",
          billed_minor: 20000,
          read_billed_minor: 20000,
          statement_billed_minor: 20000,
          approved_minor: 12000,
          deductible_minor: 2000,
          noncovered_minor: 6000,
          received_minor: 12000,
          status: "paid_out",
          statement_document_id: SECOND_STATEMENT,
          statement_number: "26 12 00003",
          statement_item_index: 0,
          statement_date: "2026-12-07",
          submitted_on: "2026-12-04",
          submission_reference: "10000043",
          grouping: ["gleiche Rechnungsnummer"],
          bookings: [
            { transaction_id: "tx-3", booked_on: "2026-12-09", amount_minor: 4000, payee: null },
            {
              transaction_id: "tx-2",
              booked_on: "2026-12-08",
              amount_minor: 8000,
              payee: "Krankenversicherung Beispiel",
            },
          ],
          checks: checks(
            "case-cut",
            ["passed", "deviation", "passed"],
            [{ ...ok("passt"), lapsed: true }, finding("Kürzung nachfragen")],
          ),
        }),
        receipt({
          document_id: SECOND_SUBMISSION,
          case_id: "case-own",
          item_index: 1,
          page_number: 7,
          pages: [7, 9],
          label: "Apotheke am Markt",
          billed_minor: 4500,
          read_billed_minor: null,
          statement_billed_minor: 4500,
          approved_minor: 0,
          deductible_minor: 4500,
          status: "own_share",
          statement_document_id: SECOND_STATEMENT,
          statement_number: "26 12 00003",
          statement_item_index: 1,
          statement_date: "2026-12-07",
          submitted_on: "2026-12-04",
          submission_reference: "10000043",
          checks: checks("case-own", ["unreadable", "passed", "na"], [null, ok()]),
        }),
      ],
    }),
  ],
};

const suggestion: MatchSuggestion = {
  kind: "link",
  document_id: STATEMENT,
  item_index: -1,
  person_id: "person-1",
  statement_number: "26 12 00002",
  statement_date: "2026-12-07",
  billed_minor: 3218,
  approved_minor: 3218,
  receipt_kind: "aid",
  patient_name: null,
  current_case_id: null,
  candidates: [
    {
      case_id: "case-open",
      transaction_id: null,
      label: "Sanitätshaus Muster",
      day: "2026-12-02",
      billed_minor: null,
      amount_minor: null,
      receipt_kind: "aid",
      submission_reference: "10000042",
      page_number: 5,
      score: 0.6,
      evidence: [],
    },
  ],
};

const documents = new Map<string, MatrixDocument>([
  [SUBMISSION, { mime_type: "application/pdf", page_count: 5, name: "Einreichung.pdf" }],
  [STATEMENT, { mime_type: "application/pdf", page_count: 2, name: "Abrechnung.pdf" }],
  [
    SECOND_SUBMISSION,
    { mime_type: "application/pdf", page_count: 9, name: "Einreichung-Dezember.pdf" },
  ],
  [
    SECOND_STATEMENT,
    { mime_type: "application/pdf", page_count: 2, name: "Abrechnung-Dezember.pdf" },
  ],
]);

const at = (page: number, box: [number, number, number, number]) => ({
  locations: [{ page_number: page, box }],
});

/** Fundstellen je Dokument (Worker-Format `field_evidence`). */
const EVIDENCE: Record<string, Record<string, unknown>> = {
  [SUBMISSION]: { "items.1.billed_minor": at(3, [0.1, 0.2, 0.3, 0.25]) },
  [STATEMENT]: {
    "items.1.billed_minor": at(1, [0.5, 0.3, 0.7, 0.33]),
    "items.1.approved_minor": at(1, [0.5, 0.4, 0.7, 0.43]),
    "items.1.deductible_minor": at(2, [0.5, 0.1, 0.7, 0.13]),
    reimbursed_minor: at(2, [0.6, 0.8, 0.8, 0.83]),
  },
};

/** Spalten bei allen sichtbaren Gruppen. */
const COLUMN = {
  receipt: 2,
  statement: 3,
  bank: 4,
  billed: 5,
  covered: 6,
  deductible: 7,
  approved: 8,
  received: 11,
  deduction: 10,
  receipt_statement: 12,
  covered_check: 13,
  bank_check: 14,
};

beforeAll(() => {
  // jsdom kennt keine Object-URLs; ohne sie lädt keine Seite und keine Markierung.
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:seite"), revokeObjectURL: vi.fn() });
});

beforeEach(() => window.localStorage.clear());
afterEach(() => window.localStorage.clear());

function setup(overrides: Partial<Parameters<typeof ReimbursementMatrix>[0]> = {}) {
  const props = {
    overview,
    documents,
    suggestions: [suggestion],
    formatDate: (value: string) => value.slice(0, 10).split("-").reverse().join("."),
    loadPage: vi.fn(() => Promise.resolve(new Blob(["png"], { type: "image/png" }))),
    loadEvidence: vi.fn((documentId: string) => Promise.resolve(EVIDENCE[documentId] ?? {})),
    onReview: vi.fn(() => Promise.resolve()),
    onCheckReview: vi.fn(() => Promise.resolve()),
    onAccept: vi.fn(() => Promise.resolve()),
    onReject: vi.fn(() => Promise.resolve()),
    onRegroup: vi.fn(() => Promise.resolve()),
    ...overrides,
  };
  // Die Buchungen verlinken auf /buchungen, das braucht einen Router.
  render(
    <MemoryRouter>
      <ReimbursementMatrix {...props} />
    </MemoryRouter>,
  );
  return props;
}

function rowOf(label: string): HTMLElement {
  const table = screen.getByRole("table", { name: "Prüfmatrix" });
  const row = within(table).getByText(label, { selector: "strong" }).closest("tr");
  if (!row) throw new Error(`Zeile ${label} fehlt`);
  return row;
}

function cellOf(label: string, column: number): HTMLElement {
  const cell = within(rowOf(label)).getAllByRole("cell")[column];
  if (!cell) throw new Error(`Spalte ${column} von ${label} fehlt`);
  return cell;
}

function footer(): HTMLElement {
  const row = screen.getByText(/^Summe \(\d+ Zeilen\)$/).closest("tr");
  if (!row) throw new Error("Summenzeile fehlt");
  return row;
}

function total(term: string): HTMLElement {
  const box = screen.getByText(term, { selector: "dt" }).parentElement;
  if (!box) throw new Error(`Kopfzahl ${term} fehlt`);
  return box;
}

function detailOf(label: string): HTMLElement {
  return screen.getByRole("complementary", { name: `Prüfung: ${label}` });
}

function pointHeading(detail: HTMLElement): HTMLElement {
  return within(within(detail).getByRole("region", { name: "Prüfpunkt im Fall" })).getByRole(
    "heading",
  );
}

describe("ReimbursementMatrix", () => {
  it("zeigt Spaltengruppen mit zweizeiligem Kopf", () => {
    setup();
    for (const group of ["Nachweise", "Werte", "Prüfungen"]) {
      expect(screen.getByRole("columnheader", { name: group })).toHaveAttribute(
        "scope",
        "colgroup",
      );
    }
    for (const column of ["Beleg", "Abrechnung", "Angefragt", "Abzug", "Auf Konto"]) {
      expect(screen.getByRole("columnheader", { name: column })).toBeInTheDocument();
    }
    // „Konto“ zweimal: Nachweis (Buchung) und Prüfung (Konto = Erstattung).
    expect(screen.getAllByRole("columnheader", { name: "Konto" })).toHaveLength(2);
    expect(screen.getByRole("columnheader", { name: "Beleg = Abr." })).toHaveAttribute(
      "title",
      "Beleg = Abrechnung",
    );
    expect(screen.getByRole("columnheader", { name: "Voll übernommen" })).toBeInTheDocument();
    expect(screen.getByText("Einreichung 10000042 vom 02.12.2026")).toBeInTheDocument();
  });

  it("blendet Spaltengruppen um und merkt sich die Wahl", async () => {
    const user = userEvent.setup();
    setup();
    const columns = within(screen.getByRole("group", { name: "Spalten" }));
    await user.click(columns.getByRole("button", { name: "Nachweise" }));
    expect(columns.getByRole("button", { name: "Nachweise" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.queryByRole("columnheader", { name: "Nachweise" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Beleg S. 2" })).not.toBeInTheDocument();
    expect(
      JSON.parse(window.localStorage.getItem("finanzplaner:web:pruefmatrix-spalten") ?? "{}"),
    ).toMatchObject({ proofs: false, values: true, checks: true });

    // Mit offener Detailansicht sind die Werte zunächst aus, damit die Prüfungen Platz haben.
    await user.click(rowOf("Praxis Beispiel"));
    expect(screen.queryByRole("columnheader", { name: "Angefragt" })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Prüfungen" })).toBeInTheDocument();
    await user.click(columns.getByRole("button", { name: "Werte" }));
    expect(screen.getByRole("columnheader", { name: "Angefragt" })).toBeInTheDocument();
    await user.click(
      within(detailOf("Praxis Beispiel")).getByRole("button", { name: "Ansicht schließen" }),
    );
    expect(screen.getByRole("columnheader", { name: "Angefragt" })).toBeInTheDocument();
    await user.click(columns.getByRole("button", { name: "Werte" }));
    expect(screen.queryByRole("columnheader", { name: "Angefragt" })).not.toBeInTheDocument();
  });

  it("liest die gemerkte Spaltenwahl", () => {
    window.localStorage.setItem(
      "finanzplaner:web:pruefmatrix-spalten",
      JSON.stringify({ checks: false, values: "kaputt" }),
    );
    setup();
    expect(screen.queryByRole("columnheader", { name: "Prüfungen" })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Werte" })).toBeInTheDocument();
  });

  it("zeigt Nachweise als Dokument-Rollen: vorhanden, fehlt oder trifft nicht zu", () => {
    setup();
    const cut = within(rowOf("Zahnarztpraxis Muster"));
    expect(cut.getByRole("button", { name: "Beleg S. 2–6" })).toBeInTheDocument();
    expect(cut.getByRole("button", { name: "Abrechnung Nr. …003" })).toHaveAttribute(
      "title",
      expect.stringContaining("Leistungsabrechnung Nr. 26 12 00003 vom 07.12.2026"),
    );
    expect(cut.getByRole("button", { name: "Konto 08.12.2026 +1" })).toBeInTheDocument();
    expect(cut.getByText("Zusammengefasst: gleiche Rechnungsnummer")).toBeInTheDocument();

    // Wartet auf die Abrechnung: sie fehlt (gestrichelt), das Konto trifft noch nicht zu.
    const waiting = cellOf("Sanitätshaus Muster", COLUMN.statement);
    expect(within(waiting).getByText("fehlt")).toHaveAttribute(
      "title",
      "Noch keine Leistungsabrechnung zu diesem Beleg.",
    );
    expect(cellOf("Sanitätshaus Muster", COLUMN.bank)).toHaveTextContent("–");
    expect(cellOf("Sanitätshaus Muster", COLUMN.bank)).not.toHaveTextContent("0");
    // Erstattet, aber kein Eingang: fehlt. Nur Selbstbehalt: kein Eingang zu erwarten.
    expect(within(cellOf("Praxis Beispiel", COLUMN.bank)).getByText("fehlt")).toBeInTheDocument();
    expect(cellOf("Apotheke am Markt", COLUMN.bank)).toHaveTextContent(/^–/);
    expect(
      within(cellOf("Muster-Apotheke (Kopie)", COLUMN.statement)).queryByText("fehlt"),
    ).toBeNull();
  });

  it("zeigt „kein Beleg“ für einen Fall ohne Einreichung", () => {
    const without = structuredClone(overview);
    without.submissions.push(
      submission({
        document_id: null,
        reference: null,
        submitted_on: null,
        receipts: [
          receipt({
            document_id: null,
            page_number: null,
            case_id: "case-plain",
            label: "Klinik Beispiel",
            status: "waiting",
            approved_minor: 0,
            checks: checks("case-plain", ["na", "open", "open"]),
          }),
        ],
      }),
    );
    setup({ overview: without });
    expect(screen.getByText("Ohne Einreichung")).toBeInTheDocument();
    expect(cellOf("Klinik Beispiel", COLUMN.receipt)).toHaveTextContent("kein Beleg");
    expect(
      within(cellOf("Klinik Beispiel", COLUMN.statement)).getByText("fehlt"),
    ).toBeInTheDocument();
  });

  it("öffnet aus einem Nachweis das Dokument", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(
      within(rowOf("Zahnarztpraxis Muster")).getByRole("button", { name: "Abrechnung Nr. …003" }),
    );
    const sources = within(
      within(detailOf("Zahnarztpraxis Muster")).getByRole("group", { name: "Quellen" }),
    );
    expect(sources.getByRole("button", { name: "Abrechnung Nr. …003" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(sources.getByRole("button", { name: "Beleg S. 2–6" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await waitFor(() => expect(props.loadPage).toHaveBeenCalledWith(SECOND_STATEMENT, 1));
    expect(props.onCheckReview).not.toHaveBeenCalled();
    expect(
      screen.getByRole("checkbox", { name: "Zahnarztpraxis Muster: Fall abgeschlossen" }),
    ).not.toBeChecked();

    // Konto: der Kontoeingang statt einer Seite, mit Link je Buchung.
    await user.click(sources.getByRole("button", { name: "Konto 08.12.2026 +1" }));
    const bank = within(screen.getByRole("region", { name: "Kontoeingang" }));
    expect(
      bank
        .getAllByRole("link", { name: /^Buchung öffnen/ })
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/buchungen?transaction_id=tx-2", "/buchungen?transaction_id=tx-3"]);
  });

  it("zeigt zu einem Wert genau seine Fundstelle", async () => {
    const user = userEvent.setup();
    const props = setup();
    // Erstattet: Position 1 der Abrechnung, Seite 1, markiert.
    await user.click(within(cellOf("Praxis Beispiel", COLUMN.approved)).getByRole("button"));
    const detail = detailOf("Praxis Beispiel");
    expect(props.loadEvidence).toHaveBeenCalledWith(STATEMENT);
    expect(await within(detail).findByLabelText("Erstattet im Original")).toBeInTheDocument();
    expect(props.loadPage).toHaveBeenCalledWith(STATEMENT, 1);
    expect(
      within(detail).getByRole("img", { name: "Abrechnung.pdf, Seite 1" }),
    ).toBeInTheDocument();

    // Werte sind bei offener Detailansicht aus: einblenden, dann Selbstbehalt (Seite 2).
    await user.click(
      within(screen.getByRole("group", { name: "Spalten" })).getByRole("button", { name: "Werte" }),
    );
    await user.click(within(cellOf("Praxis Beispiel", COLUMN.deductible)).getByRole("button"));
    expect(await within(detail).findByLabelText("Selbstbehalt im Original")).toBeInTheDocument();
    expect(
      within(detail).getByRole("img", { name: "Abrechnung.pdf, Seite 2" }),
    ).toBeInTheDocument();

    // Angefragt: das Foto der Einreichung, Seite 3.
    await user.click(within(cellOf("Praxis Beispiel", COLUMN.billed)).getByRole("button"));
    expect(await within(detail).findByLabelText("Angefragt im Original")).toBeInTheDocument();
    expect(
      within(detail).getByRole("img", { name: "Einreichung.pdf, Seite 3" }),
    ).toBeInTheDocument();
  });

  it("nimmt bei flacher Abrechnung die Felder des ganzen Dokuments", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(within(cellOf("Muster-Apotheke", COLUMN.approved)).getByRole("button"));
    const detail = detailOf("Muster-Apotheke");
    expect(await within(detail).findByLabelText("Erstattet im Original")).toBeInTheDocument();
    expect(
      within(detail).getByRole("img", { name: "Abrechnung.pdf, Seite 2" }),
    ).toBeInTheDocument();
  });

  it("führt von „Auf Konto“ zum Kontoeingang", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(within(cellOf("Muster-Apotheke", COLUMN.received)).getByRole("button"));
    const bank = within(screen.getByRole("region", { name: "Kontoeingang" }));
    expect(
      bank.getByText("08.12.2026 · Krankenversicherung Beispiel · 100,00 €"),
    ).toBeInTheDocument();
    expect(bank.getByRole("link", { name: /^Buchung öffnen/ })).toHaveAttribute(
      "href",
      "/buchungen?transaction_id=tx-1",
    );
  });

  it("zeigt je Prüfpunkt Regel und Urteil getrennt", () => {
    setup();
    const confirmed = cellOf("Muster-Apotheke", COLUMN.receipt_statement);
    expect(confirmed).toHaveTextContent("✓ passt · bestätigt");

    const lapsed = within(cellOf("Zahnarztpraxis Muster", COLUMN.receipt_statement));
    expect(lapsed.getByRole("button")).toHaveAttribute(
      "title",
      "Regel receipt_statement für case-cut",
    );
    const struck = lapsed.getByText("· Urteil entfällt");
    expect(struck.tagName).toBe("S");
    expect(struck).toHaveAttribute("title", expect.stringContaining("Werte haben sich"));

    const found = within(cellOf("Zahnarztpraxis Muster", COLUMN.covered_check));
    expect(found.getByText("✗ Abweichung")).toBeInTheDocument();
    expect(found.getByText("· Feststellung")).toHaveClass("is-finding");

    expect(cellOf("Praxis Beispiel", COLUMN.bank_check)).toHaveTextContent("fehlt");
    expect(within(cellOf("Praxis Beispiel", COLUMN.bank_check)).getByRole("button")).toHaveClass(
      "is-missing",
    );
    expect(
      within(cellOf("Apotheke am Markt", COLUMN.receipt_statement)).getByRole("button"),
    ).toHaveClass("is-unreadable");
    expect(cellOf("Apotheke am Markt", COLUMN.receipt_statement)).toHaveTextContent("nicht lesbar");
    expect(cellOf("Apotheke am Markt", COLUMN.bank_check)).toHaveTextContent("– trifft nicht zu");
    expect(cellOf("Sanitätshaus Muster", COLUMN.covered_check)).toHaveTextContent("offen");
  });

  it("öffnet aus einer Prüf-Zelle die Detailansicht auf diesem Prüfpunkt", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(
      within(cellOf("Zahnarztpraxis Muster", COLUMN.covered_check)).getByRole("button"),
    );
    const detail = detailOf("Zahnarztpraxis Muster");
    expect(pointHeading(detail)).toHaveTextContent("Voll übernommen");
    expect(within(detail).getByText(/Regel covered für case-cut/)).toBeInTheDocument();
    expect(
      within(detail).getByText(/Feststellung vom 08\.12\.2026 – „Kürzung nachfragen“/),
    ).toBeInTheDocument();
    expect(within(detail).getByLabelText(/Prüfvermerk/)).toHaveValue("Kürzung nachfragen");
  });

  it("vergleicht im Prüfpunkt die beiden Seiten als Ausschnitt", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Praxis Beispiel"));
    const detail = detailOf("Praxis Beispiel");
    expect(pointHeading(detail)).toHaveTextContent("Beleg = Abrechnung");
    expect(within(detail).getByText("Prüfpunkt 1 von 3")).toBeInTheDocument();
    // Beträge enthalten ein geschütztes Leerzeichen: \s statt " ".
    const foto = await within(detail).findByRole("button", { name: /^Foto S\. 3: 100,00\s€/ });
    const statement = await within(detail).findByRole("button", {
      name: /^Abrechnung S\. 1: 100,00\s€/,
    });
    expect(statement).toBeInTheDocument();
    await waitFor(() => expect(props.loadPage).toHaveBeenCalledWith(STATEMENT, 1));

    // Ein Klick auf den Ausschnitt zeigt die ganze Seite mit Markierung.
    await user.click(statement);
    expect(
      await within(detail).findByLabelText("Angefragt laut Abrechnung im Original"),
    ).toBeInTheDocument();
    await user.click(foto);
    expect(await within(detail).findByLabelText("Angefragt im Original")).toBeInTheDocument();

    // Navigator: nächster Prüfpunkt im selben Fall.
    await user.click(
      within(detail).getByRole("button", { name: "Nächster Prüfpunkt: Voll übernommen" }),
    );
    expect(pointHeading(detail)).toHaveTextContent("Voll übernommen");
    await user.click(
      within(detail).getByRole("button", { name: "Nächster Prüfpunkt: Konto = Erstattung" }),
    );
    expect(pointHeading(detail)).toHaveTextContent("Konto = Erstattung");
    expect(
      within(detail).getByRole("button", { name: /^Buchung: Betrag unbekannt/ }),
    ).toHaveTextContent("Noch kein Eingang auf dem Konto gefunden.");
  });

  it("speichert J und N mit Signatur und springt zum nächsten offenen Prüfpunkt", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Praxis Beispiel"));
    const detail = detailOf("Praxis Beispiel");

    await user.keyboard("j");
    expect(props.onCheckReview).toHaveBeenCalledWith("case-partial", [
      expect.objectContaining({
        key: "receipt_statement",
        verdict: "ok",
        note: null,
        signature: "sig-case-partial-receipt_statement",
      }),
    ]);
    await waitFor(() => expect(pointHeading(detail)).toHaveTextContent("Voll übernommen"));

    // N ohne Vermerk: nichts gespeichert, der Fokus springt ins Feld.
    await user.keyboard("n");
    expect(props.onCheckReview).toHaveBeenCalledTimes(1);
    const note = within(detail).getByLabelText(/Prüfvermerk \(Pflicht bei Feststellung\)/);
    expect(note).toHaveFocus();
    expect(within(detail).getByRole("alert")).toHaveTextContent(/braucht einen Prüfvermerk/);
    // J im Feld ist ein Buchstabe, kein Urteil.
    await user.type(note, "Betrag jetzt höher{Enter}");
    expect(props.onCheckReview).toHaveBeenLastCalledWith("case-partial", [
      expect.objectContaining({
        key: "covered",
        verdict: "finding",
        note: "Betrag jetzt höher",
        signature: "sig-case-partial-covered",
      }),
    ]);
    expect(props.onCheckReview).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(pointHeading(detail)).toHaveTextContent("Konto = Erstattung"));

    // Fallübergreifend weiter: Zahnarztpraxis, der verfallene Prüfpunkt.
    await user.click(within(detail).getByRole("button", { name: "Passt (J)" }));
    await waitFor(() =>
      expect(pointHeading(detailOf("Zahnarztpraxis Muster"))).toHaveTextContent(
        "Beleg = Abrechnung",
      ),
    );
    expect(
      within(detailOf("Zahnarztpraxis Muster")).getByText(/Urteil entfällt: die Werte/),
    ).toBeInTheDocument();
  });

  it("nimmt ein Urteil zurück", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(
      within(cellOf("Zahnarztpraxis Muster", COLUMN.covered_check)).getByRole("button"),
    );
    await user.click(
      within(detailOf("Zahnarztpraxis Muster")).getByRole("button", {
        name: "Urteil zurücknehmen",
      }),
    );
    expect(props.onCheckReview).toHaveBeenCalledWith("case-cut", [
      expect.objectContaining({
        key: "covered",
        verdict: null,
        note: null,
        signature: "sig-case-cut-covered",
      }),
    ]);
  });

  it("wandert mit ← und → durch die offenen Prüfpunkte, umlaufend", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(rowOf("Praxis Beispiel"));
    expect(pointHeading(detailOf("Praxis Beispiel"))).toHaveTextContent("Beleg = Abrechnung");

    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(pointHeading(detailOf("Praxis Beispiel"))).toHaveTextContent("Konto = Erstattung");
    await user.keyboard("{ArrowRight}");
    expect(pointHeading(detailOf("Zahnarztpraxis Muster"))).toHaveTextContent("Beleg = Abrechnung");
    // Die Feststellung (Voll übernommen) ist beurteilt: weiter zum Konto.
    await user.keyboard("{ArrowRight}");
    expect(pointHeading(detailOf("Zahnarztpraxis Muster"))).toHaveTextContent("Konto = Erstattung");
    await user.keyboard("{ArrowRight}");
    expect(pointHeading(detailOf("Apotheke am Markt"))).toHaveTextContent("Beleg = Abrechnung");
    await user.keyboard("{ArrowRight}");
    expect(pointHeading(detailOf("Praxis Beispiel"))).toHaveTextContent("Beleg = Abrechnung");
    await user.keyboard("{ArrowLeft}");
    expect(pointHeading(detailOf("Apotheke am Markt"))).toHaveTextContent("Beleg = Abrechnung");

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
  });

  it("schließt mit „Fall ✓“ die offenen Punkte, ohne die Feststellung zu überschreiben", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Zahnarztpraxis Muster"));
    await user.click(
      within(detailOf("Zahnarztpraxis Muster")).getByRole("button", { name: "Fall ✓" }),
    );
    expect(props.onCheckReview).toHaveBeenCalledWith(
      "case-cut",
      [
        expect.objectContaining({
          key: "receipt_statement",
          verdict: "ok",
          note: "passt",
          signature: "sig-case-cut-receipt_statement",
        }),
        expect.objectContaining({
          key: "bank",
          verdict: "ok",
          note: null,
          signature: "sig-case-cut-bank",
        }),
      ],
      { closeCase: true },
    );
    expect(props.onReview).not.toHaveBeenCalled();
    // Weiter zum nächsten offenen Prüfpunkt eines anderen Falls.
    await waitFor(() => expect(detailOf("Apotheke am Markt")).toBeInTheDocument());
  });

  it("schließt und öffnet Fälle über die Haken-Spalte", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(screen.getByRole("checkbox", { name: "Praxis Beispiel: Fall abgeschlossen" }));
    expect(props.onCheckReview).toHaveBeenCalledWith(
      "case-partial",
      KEYS.map((key) =>
        expect.objectContaining({
          key,
          verdict: "ok",
          note: null,
          signature: `sig-case-partial-${key}`,
        }),
      ),
      { closeCase: true },
    );
    await user.click(screen.getByRole("checkbox", { name: "Muster-Apotheke: Fall abgeschlossen" }));
    expect(props.onReview).toHaveBeenCalledWith("case-paid", false, null);
  });

  it("zeigt den Fortschritt und filtert nach Prüfstand", async () => {
    const user = userEvent.setup();
    setup();
    expect(screen.getByText("5 von 11 Prüfpunkten beurteilt")).toBeInTheDocument();
    const filters = within(screen.getByRole("group", { name: "Zeilen filtern" }));
    expect(filters.getByRole("button", { name: "Alle 6" })).toBeInTheDocument();
    expect(filters.getByRole("button", { name: "Zu prüfen 3" })).toBeInTheDocument();
    expect(filters.getByRole("button", { name: "Abweichungen 1" })).toBeInTheDocument();
    expect(filters.getByRole("button", { name: "Feststellungen 1" })).toBeInTheDocument();
    expect(filters.getByRole("button", { name: "Ohne Abrechnung 1" })).toBeInTheDocument();

    const labels = () =>
      within(screen.getByRole("table", { name: "Prüfmatrix" }))
        .queryAllByText(/./, { selector: "td > strong" })
        .map((element) => element.textContent);
    await user.click(filters.getByRole("button", { name: /Zu prüfen/ }));
    expect(labels()).toEqual(["Praxis Beispiel", "Zahnarztpraxis Muster", "Apotheke am Markt"]);
    await user.click(filters.getByRole("button", { name: /Abweichungen/ }));
    expect(labels()).toEqual(["Zahnarztpraxis Muster"]);
    await user.click(filters.getByRole("button", { name: /Feststellungen/ }));
    expect(labels()).toEqual(["Zahnarztpraxis Muster"]);
    await user.click(filters.getByRole("button", { name: /Ohne Abrechnung/ }));
    expect(labels()).toEqual(["Sanitätshaus Muster"]);

    await user.click(filters.getByRole("button", { name: /Alle/ }));
    await user.click(screen.getByRole("button", { name: "Nächster offener Prüfpunkt" }));
    expect(pointHeading(detailOf("Praxis Beispiel"))).toHaveTextContent("Beleg = Abrechnung");
  });

  it("ordnet die Fotos einer Einreichung von Hand neu zu", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Praxis Beispiel"));
    const detail = detailOf("Praxis Beispiel");
    await user.click(within(detail).getByRole("button", { name: "Fotos neu zuordnen" }));
    const editor = within(within(detail).getByRole("group", { name: "Fotos neu zuordnen" }));
    const save = editor.getByRole("button", { name: "Zuordnung speichern" });
    expect(save).toBeDisabled();
    expect(editor.getByText(/Prüfurteile dieser Belege verfallen/)).toBeInTheDocument();

    const page3 = editor.getByRole("combobox", { name: "Seite 3" });
    expect(page3).toHaveDisplayValue("Beleg 2 (S. 3)");
    await user.selectOptions(page3, "Beleg 1 (S. 2)");
    expect(editor.getByRole("combobox", { name: "Seite 2" })).toHaveDisplayValue(
      "Beleg 1 (S. 2–3)",
    );
    await user.selectOptions(editor.getByRole("combobox", { name: "Seite 5" }), "Neuer Beleg");
    expect(editor.getByRole("combobox", { name: "Seite 5" })).toHaveDisplayValue("Beleg 5 (S. 5)");

    // „Seite anzeigen“ springt im Betrachter auf diese Seite der Einreichung.
    await user.click(editor.getByRole("button", { name: "Seite anzeigen (Seite 4)" }));
    await waitFor(() => expect(props.loadPage).toHaveBeenCalledWith(SUBMISSION, 4));

    await user.click(save);
    expect(props.onRegroup).toHaveBeenCalledWith(SUBMISSION, [[2, 3], [4], [5]]);
  });

  it("verweist ohne einzeln gelesene Fotos auf „Neu auswerten“", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(rowOf("Zahnarztpraxis Muster"));
    const detail = detailOf("Zahnarztpraxis Muster");
    expect(
      within(detail).getByText("Zusammengefasst: gleiche Rechnungsnummer"),
    ).toBeInTheDocument();
    await user.click(within(detail).getByRole("button", { name: "Fotos neu zuordnen" }));
    expect(
      within(detail).getByText("Für eine neue Zuordnung erst ‚Neu auswerten‘ (Dokument öffnen)."),
    ).toBeInTheDocument();
    expect(within(detail).queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("färbt Selbstbehalt lila und echte Kürzungen rot", () => {
    setup();
    const own = cellOf("Praxis Beispiel", COLUMN.deduction);
    expect(own).toHaveClass("is-own-share");
    expect(own).toHaveAttribute("title", "Selbstbehalt laut Tarif – kein Kürzungsgrund");
    const cut = cellOf("Zahnarztpraxis Muster", COLUMN.deduction);
    expect(cut).toHaveClass("is-negative");
    expect(cut.getAttribute("title")).toMatch(
      /^davon 20,00\s€ Selbstbehalt, 60,00\s€ von der Kasse gekürzt$/,
    );
    expect(cellOf("Muster-Apotheke (Kopie)", COLUMN.deduction)).toHaveClass("is-muted");
    expect(within(rowOf("Apotheke am Markt")).getByText("Selbstbehalt")).toHaveClass("is-own");
    const sum = within(footer()).getByText(/-145,00/);
    expect(sum).toHaveClass("is-negative");
    expect(sum.getAttribute("title")).toMatch(/^davon 85,00\s€ Selbstbehalt$/);
  });

  it("rechnet die Kopfzahlen sichtbar vor und zählt Doppeltes unten nicht mit", () => {
    setup();
    expect(total("Angefragt")).toHaveTextContent("477,18 €");
    expect(total("Angefragt")).toHaveTextContent("ohne einen doppelt eingereichten");
    expect(within(total("Eigenanteil")).getByText("davon Selbstbehalt 85,00 €")).toHaveClass(
      "is-own-share",
    );
    expect(total("Auf dem Konto")).toHaveTextContent("unterwegs 80,00 €");
    expect(
      screen.getByText(
        "Angefragt 477,18 € = Erstattet 300,00 € + Eigenanteil 145,00 € + noch ohne Abrechnung 32,18 €. 1 doppelt eingereichter Beleg (100,00 €) zählt nicht mit.",
      ),
    ).toBeInTheDocument();
    const sums = within(footer());
    expect(sums.getByText("Summe (6 Zeilen)")).toBeInTheDocument();
    expect(sums.getByTitle("Ohne doppelt eingereichte Belege")).toHaveTextContent("477,18 €");
    expect(sums.getByText("67 %")).toBeInTheDocument();
  });

  it("findet Zeilen auch über den Zahler der Buchung", async () => {
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByLabelText("Prüfmatrix durchsuchen"), "krankenversicherung");
    expect(screen.getByText("Muster-Apotheke", { selector: "strong" })).toBeInTheDocument();
    expect(screen.getByText("Zahnarztpraxis Muster")).toBeInTheDocument();
    expect(screen.queryByText("Praxis Beispiel")).not.toBeInTheDocument();
  });

  it("wechselt Zeilen mit ↑/↓; Tasten auf einem Knopf schließen keinen Fall", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Muster-Apotheke"));
    await user.keyboard("{ArrowDown}");
    expect(rowOf("Praxis Beispiel")).toHaveAttribute("aria-selected", "true");
    expect(rowOf("Praxis Beispiel")).toHaveFocus();

    // Nur die gewählte Zeile nimmt ihre Knöpfe in die Tab-Folge.
    const proof = within(rowOf("Praxis Beispiel")).getByRole("button", { name: "Beleg S. 3" });
    expect(proof).toHaveAttribute("tabindex", "0");
    expect(
      within(rowOf("Sanitätshaus Muster")).getByRole("button", { name: "Beleg S. 5" }),
    ).toHaveAttribute("tabindex", "-1");
    proof.focus();
    await user.keyboard(" ");
    expect(props.onCheckReview).not.toHaveBeenCalled();

    // Leertaste auf der Zeile: „Fall ✓“.
    rowOf("Praxis Beispiel").focus();
    await user.keyboard(" ");
    expect(props.onCheckReview).toHaveBeenCalledWith("case-partial", expect.any(Array), {
      closeCase: true,
    });
  });

  it("fragt bei offener Zuordnung, ob die Abrechnung passt", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Sanitätshaus Muster"));
    const detail = detailOf("Sanitätshaus Muster");
    expect(
      within(detail).getByText(/Leistungsabrechnung 26 12 00002 vom 07.12.2026/),
    ).toBeInTheDocument();
    // Nur offene Regeln: kein Urteil nötig.
    expect(within(detail).queryByRole("button", { name: "Passt (J)" })).not.toBeInTheDocument();
    expect(within(detail).getByText(/Noch nicht prüfbar/)).toBeInTheDocument();
    await user.click(within(detail).getByRole("button", { name: "Passt" }));
    expect(props.onAccept).toHaveBeenCalledWith({
      kind: "link",
      document_id: STATEMENT,
      item_index: -1,
      case_id: "case-open",
    });
    await user.click(within(detail).getByRole("button", { name: "Passt nicht" }));
    expect(props.onReject).toHaveBeenCalledWith({
      kind: "link",
      document_id: STATEMENT,
      item_index: -1,
      case_id: "case-open",
    });
  });

  it("löst eine Zuordnung zur Abrechnung erst nach Rückfrage", async () => {
    const user = userEvent.setup();
    const linked = structuredClone(overview);
    const [paid] = linked.submissions[0]?.receipts ?? [];
    if (!paid) throw new Error("Beleg fehlt");
    paid.statement_item_index = -1;
    const onUnlink = vi.fn(() => Promise.resolve());
    setup({ overview: linked, onUnlink });
    await user.click(rowOf("Muster-Apotheke"));
    const detail = detailOf("Muster-Apotheke");

    await user.click(within(detail).getByRole("button", { name: "Zuordnung lösen" }));
    expect(onUnlink).not.toHaveBeenCalled();
    expect(within(detail).getByText(/Leistungsabrechnung 26 12 00001 lösen\?/)).toBeInTheDocument();
    await user.click(within(detail).getByRole("button", { name: "Lösen" }));
    expect(onUnlink).toHaveBeenCalledWith({ document_id: STATEMENT, item_index: -1 });
  });

  it("bietet Lösen nur an, wo eine Abrechnung zugeordnet ist", async () => {
    const user = userEvent.setup();
    setup({ onUnlink: vi.fn(() => Promise.resolve()) });
    await user.click(rowOf("Sanitätshaus Muster"));
    expect(
      within(detailOf("Sanitätshaus Muster")).queryByRole("button", { name: "Zuordnung lösen" }),
    ).not.toBeInTheDocument();
  });

  it("speichert den Vermerk zum Fall und öffnet den Vorgang", async () => {
    const user = userEvent.setup();
    const onOpenCase = vi.fn();
    const props = setup({ onOpenCase });
    await user.click(rowOf("Praxis Beispiel"));
    const detail = detailOf("Praxis Beispiel");
    await user.type(within(detail).getByLabelText("Vermerk zum Fall"), "Kind, Selbstbehalt passt");
    await user.click(within(detail).getByRole("button", { name: "Nur Vermerk speichern" }));
    expect(props.onReview).toHaveBeenCalledWith("case-partial", false, "Kind, Selbstbehalt passt");
    await user.click(within(detail).getByRole("button", { name: "Vorgang öffnen" }));
    expect(onOpenCase).toHaveBeenCalledWith("case-partial");
  });

  it("bietet kein Alles-übernehmen an", () => {
    setup();
    expect(screen.queryByRole("button", { name: /alle übernehmen/i })).not.toBeInTheDocument();
  });
});
