import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  ReimbursementMatrix,
  type MatrixDocument,
} from "../components/reimbursements/ReimbursementMatrix";
import type {
  MatchSuggestion,
  OverviewReceipt,
  ReimbursementOverview,
} from "../lib/reimbursementsApi";

const SUBMISSION = "00000000-0000-4000-8000-000000000001";
const STATEMENT = "00000000-0000-4000-8000-000000000002";

function receipt(overrides: Partial<OverviewReceipt>): OverviewReceipt {
  return {
    document_id: SUBMISSION,
    item_index: 0,
    page_number: 2,
    case_id: "case-1",
    label: "Muster-Apotheke",
    receipt_kind: "pharmacy",
    patient_name: null,
    billed_minor: 10000,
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
    submitted_on: "2026-12-02",
    submission_reference: "10000042",
    reviewed_at: null,
    review_note: null,
    ...overrides,
  };
}

const overview: ReimbursementOverview = {
  year: 2026,
  currency: "EUR",
  submitted_minor: 33218,
  approved_minor: 18000,
  received_minor: 10000,
  own_share_minor: 2000,
  open_minor: 8000,
  unknown_amount_count: 0,
  review_count: 0,
  processing_count: 0,
  suggestion_count: 1,
  patient_hints: [],
  submissions: [
    {
      document_id: SUBMISSION,
      reference: "10000042",
      submitted_on: "2026-12-02",
      billed_minor: 33218,
      approved_minor: 18000,
      received_minor: 10000,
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
          reviewed_at: "2026-12-08T10:00:00Z",
        }),
        receipt({
          case_id: "case-partial",
          item_index: 1,
          page_number: 3,
          label: "Praxis Beispiel",
          receipt_kind: "doctor",
          patient_name: "Kind Beispiel",
          billed_minor: 10000,
          approved_minor: 8000,
          deductible_minor: 2000,
          status: "reimbursed",
        }),
        receipt({
          case_id: "case-double",
          item_index: 2,
          page_number: 4,
          label: "Muster-Apotheke (Kopie)",
          billed_minor: 10000,
          approved_minor: 0,
          noncovered_minor: 10000,
          status: "duplicate",
        }),
        receipt({
          case_id: "case-open",
          item_index: 3,
          page_number: 5,
          label: "Sanitätshaus Muster",
          receipt_kind: "aid",
          billed_minor: 3218,
          approved_minor: 0,
          status: "open_match",
        }),
      ],
    },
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
  [STATEMENT, { mime_type: "application/pdf", page_count: 1, name: "Abrechnung.pdf" }],
]);

function setup(overrides: Partial<Parameters<typeof ReimbursementMatrix>[0]> = {}) {
  const props = {
    overview,
    documents,
    suggestions: [suggestion],
    formatDate: (value: string) => value.slice(0, 10).split("-").reverse().join("."),
    loadPage: vi.fn(() => Promise.resolve(new Blob(["png"], { type: "image/png" }))),
    loadEvidence: vi.fn(() =>
      Promise.resolve({
        "items.1.billed_minor": {
          locations: [
            { page_number: 3, box: [0.1, 0.2, 0.3, 0.25] as [number, number, number, number] },
          ],
        },
      }),
    ),
    onReview: vi.fn(() => Promise.resolve()),
    onAccept: vi.fn(() => Promise.resolve()),
    onReject: vi.fn(() => Promise.resolve()),
    ...overrides,
  };
  render(<ReimbursementMatrix {...props} />);
  return props;
}

function rowOf(label: string): HTMLElement {
  const cell = screen.getByText(label, { selector: "strong" });
  const row = cell.closest("tr");
  if (!row) throw new Error(`Zeile ${label} fehlt`);
  return row;
}

describe("ReimbursementMatrix", () => {
  it("zeigt je Beleg eine Zeile mit Quote, Abzug und Stand", () => {
    setup();
    expect(screen.getByText("Einreichung 10000042 vom 02.12.2026")).toBeInTheDocument();
    expect(screen.getByText("1 von 4 geprüft")).toBeInTheDocument();

    const partial = within(rowOf("Praxis Beispiel"));
    expect(partial.getByText("80 %")).toBeInTheDocument();
    expect(partial.getByText("80 % erstattet")).toBeInTheDocument();
    expect(partial.getByText(/Kind Beispiel/)).toBeInTheDocument();
    expect(partial.getByText(/-20,00/)).toBeInTheDocument();

    expect(
      within(rowOf("Muster-Apotheke (Kopie)")).getByText("doppelt eingereicht"),
    ).toBeInTheDocument();
    expect(within(rowOf("Muster-Apotheke")).getByText("automatisch")).toHaveAttribute(
      "title",
      "Betrag gleich, 3 Tage nach Eingang",
    );
    expect(within(rowOf("Sanitätshaus Muster")).getByText("Zuordnung offen")).toBeInTheDocument();

    // Der Abzug in der Summe zählt den doppelt eingereichten Beleg nicht mit.
    const footer = screen.getByText(/Summe \(4 Zeilen\)/).closest("tr") as HTMLElement;
    expect(within(footer).getByTitle("Ohne doppelt eingereichte Belege")).toHaveTextContent(
      /-20,00/,
    );
  });

  it("filtert auf Zeilen mit Abzug und auf ungeprüfte", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: /Mit Abzug/ }));
    expect(screen.getByText("Praxis Beispiel")).toBeInTheDocument();
    expect(screen.queryByText("Sanitätshaus Muster")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Nicht geprüft/ }));
    expect(screen.queryByText("Muster-Apotheke", { selector: "strong" })).not.toBeInTheDocument();
    expect(screen.getByText("Sanitätshaus Muster")).toBeInTheDocument();
  });

  it("hakt eine Zeile über das Kästchen ab", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(screen.getByRole("checkbox", { name: "Praxis Beispiel geprüft" }));
    expect(props.onReview).toHaveBeenCalledWith("case-partial", true, null);
  });

  it("zeigt den Beleg mit Fundstelle daneben und hakt mit Vermerk ab", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Praxis Beispiel"));

    const detail = screen.getByRole("complementary", { name: "Prüfung: Praxis Beispiel" });
    expect(within(detail).getByRole("button", { name: "Beleg (Seite 3)" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await waitFor(() => expect(props.loadPage).toHaveBeenCalledWith(SUBMISSION, 3));
    expect(props.loadEvidence).toHaveBeenCalledWith(SUBMISSION);

    await user.type(within(detail).getByLabelText("Vermerk"), "Kind, Selbstbehalt passt");
    await user.click(within(detail).getByRole("button", { name: "Abhaken und weiter" }));
    expect(props.onReview).toHaveBeenCalledWith("case-partial", true, "Kind, Selbstbehalt passt");
  });

  it("fragt bei offener Zuordnung, ob die Abrechnung passt", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Sanitätshaus Muster"));
    const detail = screen.getByRole("complementary", { name: "Prüfung: Sanitätshaus Muster" });
    expect(
      within(detail).getByText(/Leistungsabrechnung 26 12 00002 vom 07.12.2026/),
    ).toBeInTheDocument();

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
    const detail = screen.getByRole("complementary", { name: "Prüfung: Muster-Apotheke" });

    await user.click(within(detail).getByRole("button", { name: "Zuordnung lösen" }));
    expect(onUnlink).not.toHaveBeenCalled();
    expect(within(detail).getByText(/Leistungsabrechnung 26 12 00001 lösen\?/)).toBeInTheDocument();
    await user.click(within(detail).getByRole("button", { name: "Lösen" }));
    expect(onUnlink).toHaveBeenCalledWith({ document_id: STATEMENT, item_index: -1 });
    await waitFor(() =>
      expect(within(detail).getByRole("button", { name: "Zuordnung lösen" })).toBeInTheDocument(),
    );
  });

  it("bietet Lösen nur an, wo eine Abrechnung zugeordnet ist", async () => {
    const user = userEvent.setup();
    setup({ onUnlink: vi.fn(() => Promise.resolve()) });
    await user.click(rowOf("Praxis Beispiel"));
    const detail = screen.getByRole("complementary", { name: "Prüfung: Praxis Beispiel" });
    expect(
      within(detail).queryByRole("button", { name: "Zuordnung lösen" }),
    ).not.toBeInTheDocument();
  });

  it("bietet kein Alles-übernehmen an", () => {
    setup();
    expect(screen.queryByRole("button", { name: /alle übernehmen/i })).not.toBeInTheDocument();
  });
});
