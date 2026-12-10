import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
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
const SECOND_SUBMISSION = "00000000-0000-4000-8000-000000000003";
const SECOND_STATEMENT = "00000000-0000-4000-8000-000000000004";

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
    ...overrides,
  };
}

// Kopfzahlen passend zu den Zeilen: angefragt 477,18 = erstattet 300,00 +
// Eigenanteil 145,00 + noch ohne Abrechnung 32,18; die Kopie zählt nicht.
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
    {
      document_id: SECOND_SUBMISSION,
      reference: "10000043",
      submitted_on: "2026-12-04",
      billed_minor: 24500,
      approved_minor: 12000,
      received_minor: 12000,
      receipts: [
        receipt({
          document_id: SECOND_SUBMISSION,
          case_id: "case-cut",
          item_index: 0,
          page_number: 2,
          pages: [2, 3, 4, 5, 6],
          label: "Zahnarztpraxis Muster",
          receipt_kind: "dentist",
          billed_minor: 20000,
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
          bookings: [
            {
              transaction_id: "tx-3",
              booked_on: "2026-12-09",
              amount_minor: 4000,
              payee: null,
            },
            {
              transaction_id: "tx-2",
              booked_on: "2026-12-08",
              amount_minor: 8000,
              payee: "Krankenversicherung Beispiel",
            },
          ],
        }),
        receipt({
          document_id: SECOND_SUBMISSION,
          case_id: "case-own",
          item_index: 1,
          page_number: 7,
          pages: [7, 9],
          label: "Apotheke am Markt",
          billed_minor: 4500,
          approved_minor: 0,
          deductible_minor: 4500,
          status: "own_share",
          statement_document_id: SECOND_STATEMENT,
          statement_number: "26 12 00003",
          statement_item_index: 1,
          statement_date: "2026-12-07",
          submitted_on: "2026-12-04",
          submission_reference: "10000043",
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
  [
    SECOND_SUBMISSION,
    { mime_type: "application/pdf", page_count: 9, name: "Einreichung-Dezember.pdf" },
  ],
  [
    SECOND_STATEMENT,
    { mime_type: "application/pdf", page_count: 2, name: "Abrechnung-Dezember.pdf" },
  ],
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

/** Die Abzug-Zelle einer Zeile (achte Spalte). */
function deductionCell(label: string): HTMLElement {
  const cell = within(rowOf(label)).getAllByRole("cell")[7];
  if (!cell) throw new Error(`Abzug von ${label} fehlt`);
  return cell;
}

function footer(): HTMLElement {
  const row = screen.getByText(/^Summe \(\d+ Zeilen\)$/).closest("tr");
  if (!row) throw new Error("Summenzeile fehlt");
  return row;
}

/** Ein Feld der Kopfzahlen (Begriff samt Werten). */
function total(term: string): HTMLElement {
  const box = screen.getByText(term, { selector: "dt" }).parentElement;
  if (!box) throw new Error(`Kopfzahl ${term} fehlt`);
  return box;
}

function documentsOf(detail: HTMLElement) {
  return within(within(detail).getByRole("region", { name: "Dokumente zu diesem Beleg" }));
}

function entry(detail: HTMLElement, title: string): HTMLElement {
  const item = documentsOf(detail).getByText(title, { selector: "strong" }).closest("li");
  if (!item) throw new Error(`Eintrag ${title} fehlt`);
  return item;
}

describe("ReimbursementMatrix", () => {
  it("zeigt je Beleg eine Zeile mit Quote, Abzug und Stand", () => {
    setup();
    expect(screen.getByText("Einreichung 10000042 vom 02.12.2026")).toBeInTheDocument();
    expect(screen.getByText("Einreichung 10000043 vom 04.12.2026")).toBeInTheDocument();
    expect(screen.getByText("1 von 6 geprüft")).toBeInTheDocument();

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
  });

  it("färbt Selbstbehalt lila und echte Kürzungen rot", () => {
    setup();
    // Abzug ganz aus dem Selbstbehalt: lila, kein Kürzungsgrund.
    expect(deductionCell("Praxis Beispiel")).toHaveClass("is-own-share");
    expect(deductionCell("Praxis Beispiel")).not.toHaveClass("is-negative");
    expect(deductionCell("Praxis Beispiel")).toHaveAttribute(
      "title",
      "Selbstbehalt laut Tarif – kein Kürzungsgrund",
    );
    expect(deductionCell("Apotheke am Markt")).toHaveClass("is-own-share");
    expect(within(rowOf("Apotheke am Markt")).getByText("Selbstbehalt")).toHaveClass("is-own");

    // Mehr als der Selbstbehalt: rot, der Selbstbehalt-Anteil steht im Titel.
    const cut = deductionCell("Zahnarztpraxis Muster");
    expect(cut).toHaveClass("is-negative");
    expect(cut).not.toHaveClass("is-own-share");
    expect(cut).toHaveTextContent(/-80,00/);
    expect(cut.getAttribute("title")).toMatch(
      /^davon 20,00\s€ Selbstbehalt, 60,00\s€ von der Kasse gekürzt$/,
    );

    // Doppelt eingereicht: grau, weder rot noch lila.
    const duplicate = deductionCell("Muster-Apotheke (Kopie)");
    expect(duplicate).toHaveClass("is-muted");
    expect(duplicate).not.toHaveClass("is-negative");
    expect(duplicate).not.toHaveClass("is-own-share");

    // Summe: rot, solange eine echte Kürzung sichtbar ist.
    const sum = within(footer()).getByText(/-145,00/);
    expect(sum).toHaveClass("is-negative");
    expect(sum.getAttribute("title")).toMatch(/^davon 85,00\s€ Selbstbehalt$/);

    expect(
      screen.getByText(
        (_content, element) =>
          element?.tagName === "P" &&
          element.textContent === "Lila: Selbstbehalt laut Tarif · Rot: von der Kasse gekürzt",
      ),
    ).toBeInTheDocument();
  });

  it("färbt die Summe lila, wenn nur Selbstbehalt abgezogen ist", async () => {
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByLabelText("Prüfmatrix durchsuchen"), "Apotheke am Markt");
    const sum = within(footer()).getByText(/-45,00/);
    expect(sum).toHaveClass("is-own-share");
    expect(sum).not.toHaveClass("is-negative");
    expect(sum.getAttribute("title")).toMatch(/^davon 45,00\s€ Selbstbehalt$/);
  });

  it("filtert auf gekürzte und auf ungeprüfte Zeilen", async () => {
    const user = userEvent.setup();
    setup();
    expect(screen.queryByRole("button", { name: /Mit Abzug/ })).not.toBeInTheDocument();
    const cut = screen.getByRole("button", { name: /Gekürzt/ });
    expect(cut).toHaveTextContent("Gekürzt 1");

    await user.click(cut);
    expect(screen.getByText("Zahnarztpraxis Muster")).toBeInTheDocument();
    // Selbstbehalt allein und doppelt Eingereichtes sind keine Kürzung.
    expect(screen.queryByText("Praxis Beispiel")).not.toBeInTheDocument();
    expect(screen.queryByText("Apotheke am Markt")).not.toBeInTheDocument();
    expect(screen.queryByText("Muster-Apotheke (Kopie)")).not.toBeInTheDocument();
    expect(screen.queryByText("Sanitätshaus Muster")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Nicht geprüft/ }));
    expect(screen.queryByText("Muster-Apotheke", { selector: "strong" })).not.toBeInTheDocument();
    expect(screen.getByText("Sanitätshaus Muster")).toBeInTheDocument();
  });

  it("findet Zeilen auch über den Zahler der Buchung", async () => {
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByLabelText("Prüfmatrix durchsuchen"), "krankenversicherung");
    expect(screen.getByText("Muster-Apotheke", { selector: "strong" })).toBeInTheDocument();
    expect(screen.getByText("Zahnarztpraxis Muster")).toBeInTheDocument();
    expect(screen.queryByText("Praxis Beispiel")).not.toBeInTheDocument();
  });

  it("rechnet die Kopfzahlen sichtbar vor", () => {
    setup();
    expect(total("Angefragt")).toHaveTextContent("477,18 €");
    expect(total("Angefragt")).toHaveTextContent("ohne einen doppelt eingereichten");
    expect(total("Erstattet")).toHaveTextContent("300,00 €");
    expect(total("Eigenanteil")).toHaveTextContent("145,00 €");
    expect(within(total("Eigenanteil")).getByText("davon Selbstbehalt 85,00 €")).toHaveClass(
      "is-own-share",
    );
    expect(total("Noch ohne Abrechnung")).toHaveTextContent("32,18 €");
    expect(total("Auf dem Konto")).toHaveTextContent("220,00 €");
    expect(total("Auf dem Konto")).toHaveTextContent("unterwegs 80,00 €");
    expect(screen.queryByText("Noch offen", { selector: "dt" })).not.toBeInTheDocument();

    expect(
      screen.getByText(
        "Angefragt 477,18 € = Erstattet 300,00 € + Eigenanteil 145,00 € + noch ohne Abrechnung 32,18 €. 1 doppelt eingereichter Beleg (100,00 €) zählt nicht mit.",
      ),
    ).toBeInTheDocument();
  });

  it("nennt unbekannte Beträge und doppelt Eingereichtes in der Rechnung", () => {
    setup({
      overview: {
        ...overview,
        unknown_amount_count: 2,
        duplicate_count: 3,
        duplicate_minor: 30000,
      },
    });
    expect(
      screen.getByText(
        /noch ohne Abrechnung 32,18 €\. 2 Belege mit unbekanntem Betrag sind nicht enthalten\. 3 doppelt eingereichte Belege \(300,00 €\) zählen nicht mit\.$/,
      ),
    ).toBeInTheDocument();
    expect(total("Angefragt")).toHaveTextContent("ohne 3 doppelt eingereichte");
  });

  it("zählt doppelt Eingereichtes in der Fußsumme nicht mit", () => {
    setup();
    const sums = within(footer());
    expect(sums.getByText("Summe (6 Zeilen)")).toBeInTheDocument();
    // Ohne Filter stimmen Fuß und Kopf überein.
    expect(sums.getByTitle("Ohne doppelt eingereichte Belege")).toHaveTextContent("477,18 €");
    expect(total("Angefragt")).toHaveTextContent("477,18 €");
    // Quote: erstattet 300,00 von entschieden angefragt 445,00, ohne die Kopie.
    expect(sums.getByText("67 %")).toBeInTheDocument();
    expect(sums.getByText("220,00 €")).toBeInTheDocument();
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
    expect(within(detail).getByRole("button", { name: "Anzeigen: Belegfotos" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await waitFor(() => expect(props.loadPage).toHaveBeenCalledWith(SUBMISSION, 3));
    expect(props.loadEvidence).toHaveBeenCalledWith(SUBMISSION);

    await user.type(within(detail).getByLabelText("Vermerk"), "Kind, Selbstbehalt passt");
    await user.click(within(detail).getByRole("button", { name: "Abhaken und weiter" }));
    expect(props.onReview).toHaveBeenCalledWith("case-partial", true, "Kind, Selbstbehalt passt");
  });

  it("nennt die Dokumente eines Belegs und was sie belegen", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Zahnarztpraxis Muster"));
    const detail = screen.getByRole("complementary", { name: "Prüfung: Zahnarztpraxis Muster" });
    expect(
      documentsOf(detail).getByRole("heading", { name: "Dokumente zu diesem Beleg" }),
    ).toBeInTheDocument();

    const photos = entry(detail, "Belegfotos");
    expect(photos).toHaveTextContent("Einreichung 10000043 vom 04.12.2026, S. 2–6");
    expect(photos).toHaveTextContent("Einreichung-Dezember.pdf");
    expect(photos).toHaveTextContent("Belegt: Angefragt 200,00 €");

    const statement = entry(detail, "Leistungsabrechnung");
    expect(statement).toHaveTextContent("Nr. 26 12 00003 vom 07.12.2026");
    expect(statement).toHaveTextContent("Abrechnung-Dezember.pdf");
    expect(statement).toHaveTextContent(
      "Belegt: Übernommen 140,00 €, Erstattet 120,00 €, Selbstbehalt 20,00 €",
    );
    expect(within(statement).getByText("Selbstbehalt 20,00 €")).toHaveClass("is-own-share");

    // Kontoeingänge nach Buchungstag, je mit Link auf die Buchung.
    const bank = entry(detail, "Kontoeingang");
    const lines = within(bank).getAllByRole("listitem");
    expect(lines[0]).toHaveTextContent("08.12.2026 · Krankenversicherung Beispiel · 80,00 €");
    expect(lines[1]).toHaveTextContent("09.12.2026 · 40,00 €");
    expect(
      within(bank)
        .getAllByRole("link", { name: /^Buchung öffnen/ })
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/buchungen?transaction_id=tx-2", "/buchungen?transaction_id=tx-3"]);
    expect(
      within(bank).getByRole("link", {
        name: "Buchung öffnen: Krankenversicherung Beispiel vom 08.12.2026",
      }),
    ).toBeInTheDocument();
    expect(bank).toHaveTextContent("Belegt: Auf Konto 120,00 €");

    // Ein Beleg über mehrere Seiten: Hinweis über dem Betrachter, Start auf der ersten.
    expect(
      within(detail).getByText("Dieser Beleg umfasst Seite 2–6 der Einreichung."),
    ).toBeInTheDocument();
    await waitFor(() => expect(props.loadPage).toHaveBeenCalledWith(SECOND_SUBMISSION, 2));

    await user.click(within(detail).getByRole("button", { name: "Anzeigen: Leistungsabrechnung" }));
    expect(
      within(detail).getByRole("button", { name: "Anzeigen: Leistungsabrechnung" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(within(detail).getByRole("button", { name: "Anzeigen: Belegfotos" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(
      within(detail).queryByText("Dieser Beleg umfasst Seite 2–6 der Einreichung."),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(props.loadPage).toHaveBeenCalledWith(SECOND_STATEMENT, 1));
  });

  it("sagt, welche Dokumente noch fehlen", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(rowOf("Sanitätshaus Muster"));
    let detail = screen.getByRole("complementary", { name: "Prüfung: Sanitätshaus Muster" });
    expect(entry(detail, "Leistungsabrechnung")).toHaveTextContent(
      "Noch keine Leistungsabrechnung zu diesem Beleg.",
    );
    expect(
      within(entry(detail, "Leistungsabrechnung")).queryByRole("button"),
    ).not.toBeInTheDocument();
    expect(entry(detail, "Kontoeingang")).toHaveTextContent("Erst nach der Abrechnung.");
    expect(within(detail).queryByRole("link")).not.toBeInTheDocument();

    await user.click(rowOf("Praxis Beispiel"));
    detail = screen.getByRole("complementary", { name: "Prüfung: Praxis Beispiel" });
    expect(entry(detail, "Kontoeingang")).toHaveTextContent(
      "Noch kein Eingang auf dem Konto gefunden.",
    );
  });

  it("öffnet aus den Dokument-Knöpfen der Zeile das passende Dokument", async () => {
    const user = userEvent.setup();
    const props = setup();
    const row = within(rowOf("Zahnarztpraxis Muster"));
    expect(row.getByRole("button", { name: "Einreichung S. 2–6" })).toBeInTheDocument();
    expect(row.getByText("Zahnarzt")).toBeInTheDocument();
    expect(row.queryByText(/Abr\./)).not.toBeInTheDocument();

    await user.click(row.getByRole("button", { name: "Abrechnung 26 12 00003" }));
    const detail = screen.getByRole("complementary", { name: "Prüfung: Zahnarztpraxis Muster" });
    expect(
      within(detail).getByRole("button", { name: "Anzeigen: Leistungsabrechnung" }),
    ).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(props.loadPage).toHaveBeenCalledWith(SECOND_STATEMENT, 1));
    // Der Knopf hakt nichts ab.
    expect(props.onReview).not.toHaveBeenCalled();
    expect(
      screen.getByRole("checkbox", { name: "Zahnarztpraxis Muster geprüft" }),
    ).not.toBeChecked();

    // Konto: die Ansicht bleibt, der Kontoeingang wird hervorgehoben.
    expect(entry(detail, "Kontoeingang")).not.toHaveClass("is-cued");
    await user.click(row.getByRole("button", { name: "Konto 08.12.2026 +1" }));
    expect(entry(detail, "Kontoeingang")).toHaveClass("is-cued");
    expect(
      within(detail).getByRole("button", { name: "Anzeigen: Leistungsabrechnung" }),
    ).toHaveAttribute("aria-pressed", "true");

    await user.click(row.getByRole("button", { name: "Einreichung S. 2–6" }));
    expect(within(detail).getByRole("button", { name: "Anzeigen: Belegfotos" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await waitFor(() => expect(props.loadPage).toHaveBeenCalledWith(SECOND_SUBMISSION, 2));
    expect(props.onReview).not.toHaveBeenCalled();
  });

  it("öffnet über „Konto“ eine noch nicht gewählte Zeile mit ihrem Beleg", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(
      within(rowOf("Muster-Apotheke")).getByRole("button", { name: "Konto 08.12.2026" }),
    );
    const detail = screen.getByRole("complementary", { name: "Prüfung: Muster-Apotheke" });
    expect(entry(detail, "Kontoeingang")).toHaveClass("is-cued");
    expect(within(detail).getByRole("button", { name: "Anzeigen: Belegfotos" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(rowOf("Muster-Apotheke")).toHaveAttribute("aria-selected", "true");
  });

  it("fasst die Seiten eines Belegs zu Bereichen zusammen", () => {
    const paged: ReimbursementOverview = {
      ...overview,
      submissions: [
        {
          document_id: SUBMISSION,
          reference: "10000042",
          submitted_on: "2026-12-02",
          billed_minor: 40000,
          approved_minor: 40000,
          received_minor: 0,
          receipts: [
            receipt({ case_id: "page-1", label: "Praxis Eins", pages: [3] }),
            receipt({ case_id: "page-2", label: "Klinik Beispiel", pages: [2, 3, 4, 5, 6] }),
            receipt({ case_id: "page-3", label: "Apotheke am Markt", pages: [2, 4] }),
            receipt({ case_id: "page-4", label: "Physiotherapie Muster", pages: [5, 2, 3] }),
            receipt({ case_id: "page-5", label: "Ohne Seitenliste", page_number: 4, pages: [] }),
          ],
        },
      ],
    };
    setup({ overview: paged });
    const chip = (label: string, name: string) =>
      within(rowOf(label)).getByRole("button", { name });
    expect(chip("Praxis Eins", "Einreichung S. 3")).toBeInTheDocument();
    expect(chip("Klinik Beispiel", "Einreichung S. 2–6")).toBeInTheDocument();
    expect(chip("Apotheke am Markt", "Einreichung S. 2, 4")).toBeInTheDocument();
    expect(chip("Physiotherapie Muster", "Einreichung S. 2–3, 5")).toBeInTheDocument();
    expect(chip("Ohne Seitenliste", "Einreichung S. 4")).toBeInTheDocument();
  });

  it("wandert mit den Pfeiltasten, Tasten auf einem Dokument-Knopf haken nicht ab", async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(rowOf("Muster-Apotheke"));
    await user.keyboard("{ArrowDown}");
    expect(rowOf("Praxis Beispiel")).toHaveAttribute("aria-selected", "true");
    expect(rowOf("Praxis Beispiel")).toHaveFocus();

    // Nur die gewählte Zeile nimmt ihre Knöpfe in die Tab-Folge.
    const chip = within(rowOf("Praxis Beispiel")).getByRole("button", { name: "Einreichung S. 3" });
    expect(chip).toHaveAttribute("tabindex", "0");
    expect(
      within(rowOf("Sanitätshaus Muster")).getByRole("button", { name: "Einreichung S. 5" }),
    ).toHaveAttribute("tabindex", "-1");

    chip.focus();
    await user.keyboard(" ");
    await user.keyboard("{ArrowDown}");
    expect(props.onReview).not.toHaveBeenCalled();
    expect(rowOf("Praxis Beispiel")).toHaveAttribute("aria-selected", "true");

    rowOf("Praxis Beispiel").focus();
    await user.keyboard(" ");
    expect(props.onReview).toHaveBeenCalledWith("case-partial", true, null);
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
