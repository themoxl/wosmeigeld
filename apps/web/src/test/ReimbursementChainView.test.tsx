import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ReimbursementChainView,
  type ChainDocumentMeta,
  type ReimbursementChainViewProps,
} from "../components/reimbursements/ReimbursementChainView";
import { formatMinorUnitsAsEuro } from "../lib/money";
import type {
  ChainDecision,
  ChainEvidence,
  ChainLine,
  ChainOutcome,
  ReimbursementChain,
} from "../lib/reimbursementChain";

/**
 * Erstattungskette (docs/THEA.md 4.4) - "Beleg statt Ampel".
 *
 * Geprueft wird, was die Ansicht verspricht: je Einordnung die belegte Zahl
 * statt nur eines Etiketts, jede Zahl mit Fundstelle fuehrt zur markierten
 * Stelle im Beleg, eine Zahl ohne Fundstelle ist bewusst nicht klickbar, die
 * Bildlesung ist als "ungefaehr" gekennzeichnet und Bankbuchungen verlinken
 * auf das Buchungsregister.
 */

vi.mock("../hooks/useProfile", async () => {
  const { formatDate, formatDateTime } = await import("../lib/dates");
  return {
    useFormatDate: () => ({
      dateFormat: "de" as const,
      formatDate: (value: string | Date) => formatDate(value, "de"),
      formatDateTime: (value: string | Date) => formatDateTime(value, "de"),
    }),
  };
});

// Intl setzt ein geschuetztes Leerzeichen vor das Euro-Zeichen; Testing Library
// vergleicht den Text normalisiert - mit einfachem Leerzeichen.
const euro = (minor: number) => formatMinorUnitsAsEuro(minor).replace(/\s/g, " ");

function evidence(overrides: Partial<ChainEvidence> = {}): ChainEvidence {
  return {
    document_id: "doc-invoice",
    field: "billed_minor",
    page_number: 1,
    box: [0.1, 0.2, 0.3, 0.25],
    method: "pdf_text",
    rotation: 0,
    approximate: false,
    ...overrides,
  };
}

function decision(overrides: Partial<ChainDecision> = {}): ChainDecision {
  return {
    source: "document",
    submission_id: "sub-1",
    payer_id: "payer-1",
    payer_name: "Barmenia",
    payer_type: "pkv",
    reference: "LA-2026-17",
    statement_date: "2026-07-28",
    recorded_on: "2026-07-29",
    status: "decided",
    approved_minor: 18000,
    deductible_minor: 0,
    noncovered_minor: 0,
    document_id: "doc-statement",
    item_index: null,
    evidence: evidence({
      document_id: "doc-statement",
      field: "approved_minor",
      page_number: 2,
      box: [0.5, 0.6, 0.7, 0.65],
    }),
    ...overrides,
  };
}

function line(overrides: Partial<ChainLine> = {}): ChainLine {
  return {
    invoice: {
      document_id: "doc-invoice",
      item_index: null,
      label: "Rechnung A-101",
      provider_name: "Praxis am Park",
      invoice_number: "A-101",
      invoice_date: "2026-07-10",
      billed_minor: 18000,
      evidence: evidence(),
    },
    decisions: [decision()],
    approved_minor: 18000,
    difference_minor: 0,
    deductible_minor: 0,
    noncovered_minor: 0,
    unexplained_minor: 0,
    outcome: "full",
    ...overrides,
  };
}

function chain(overrides: Partial<ReimbursementChain> = {}): ReimbursementChain {
  return {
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
    submitted_on: "2026-07-12",
    submitted_on_basis: "submission_receipt",
    waiting_days: null,
    waiting_threshold_days: 30,
    lines: [line()],
    bank: [
      {
        allocation_id: "alloc-1",
        allocation_type: "reimbursement",
        transaction_id: "tx-77",
        booked_date: "2026-08-02",
        amount_minor: 18000,
        transaction_amount_minor: 18000,
        payee_label: "Barmenia Krankenversicherung",
        submission_id: "sub-1",
      },
    ],
    totals: {
      billed_minor: 18000,
      submitted_minor: 18000,
      approved_minor: 18000,
      expected_minor: 18000,
      received_minor: 18000,
      outstanding_minor: 0,
      excess_received_minor: 0,
      unexplained_minor: 0,
      deductible_minor: 0,
      noncovered_minor: 0,
      bank_received_minor: 18000,
      received_without_booking_minor: 0,
      unverified_received_minor: 0,
      paid_to_provider_minor: 0,
    },
    notes: [],
    ...overrides,
  };
}

const documents = new Map<string, ChainDocumentMeta>([
  [
    "doc-invoice",
    { original_filename: "rechnung-anna.pdf", mime_type: "application/pdf", page_count: 2 },
  ],
  [
    "doc-statement",
    { original_filename: "leistungsabrechnung.pdf", mime_type: "application/pdf", page_count: 3 },
  ],
  ["doc-photo", { original_filename: "bescheid-foto.jpg", mime_type: "image/jpeg", page_count: 1 }],
]);

function renderChain(props: Partial<ReimbursementChainViewProps> = {}) {
  const loadDocumentPage = vi.fn(async () => new Blob(["png"], { type: "image/png" }));
  const loadDocumentFile = vi.fn(async () => new Blob(["jpg"], { type: "image/jpeg" }));
  const onOpenDocument = vi.fn();
  render(
    <MemoryRouter>
      <ReimbursementChainView
        chain={chain()}
        documents={documents}
        loadDocumentPage={loadDocumentPage}
        loadDocumentFile={loadDocumentFile}
        onOpenDocument={onOpenDocument}
        {...props}
      />
    </MemoryRouter>,
  );
  return { loadDocumentPage, loadDocumentFile, onOpenDocument };
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

describe("ReimbursementChainView", () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:seite");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  const cases: {
    outcome: ChainOutcome;
    line: Partial<ChainLine>;
    label: string;
    sentence: string;
  }[] = [
    {
      outcome: "full",
      line: {},
      label: "Voll erstattet",
      sentence: `Genehmigt ${euro(18000)} bei ${euro(18000)} berechnet.`,
    },
    {
      outcome: "reduced",
      line: {
        decisions: [
          decision({ approved_minor: 12000, deductible_minor: 2000, noncovered_minor: 1000 }),
        ],
        approved_minor: 12000,
        difference_minor: 6000,
        deductible_minor: 2000,
        noncovered_minor: 1000,
        unexplained_minor: 3000,
      },
      label: "Gekürzt",
      sentence: `Genehmigt ${euro(12000)} von ${euro(18000)} berechnet – ${euro(6000)} weniger.`,
    },
    {
      outcome: "rejected",
      line: {
        decisions: [decision({ approved_minor: 0, evidence: null })],
        approved_minor: 0,
        difference_minor: 18000,
        unexplained_minor: 18000,
      },
      label: "Abgelehnt",
      sentence: `Bescheid über ${euro(0)}: ${euro(18000)} werden nicht erstattet.`,
    },
    {
      outcome: "open",
      line: {
        decisions: [],
        approved_minor: null,
        difference_minor: null,
        unexplained_minor: null,
      },
      label: "Offen",
      sentence: "Eingereicht am 12.07.2026 (laut Einreichungsbeleg), noch kein Bescheid.",
    },
    {
      outcome: "not_submitted",
      line: {
        decisions: [],
        approved_minor: null,
        difference_minor: null,
        unexplained_minor: null,
      },
      label: "Nicht eingereicht",
      sentence: "Noch nicht eingereicht – es liegt kein Bescheid vor.",
    },
  ];

  it.each(cases)(
    "zeigt die Einordnung $outcome mit der belegten Zahl statt einer bloßen Ampel",
    ({ outcome, line: lineOverrides, label, sentence }) => {
      renderChain({ chain: chain({ lines: [line({ ...lineOverrides, outcome })] }) });

      const verdict = screen.getByRole("group", { name: "Einordnung" });
      expect(within(verdict).getByText(label)).toBeInTheDocument();
      expect(within(verdict).getByText(sentence)).toBeInTheDocument();
      expect(verdict.querySelector(`[data-outcome="${outcome}"]`)).not.toBeNull();
      // Rechnung, Bescheid und Bank stehen immer alle drei da.
      expect(screen.getByRole("region", { name: "Rechnung" })).toBeInTheDocument();
      expect(
        screen.getByRole("region", { name: outcome === "full" ? "Bescheid" : /Bescheid/ }),
      ).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Bankeingang" })).toBeInTheDocument();
    },
  );

  it("schlüsselt eine Kürzung in Selbstbehalt, nicht erstattungsfähig und ungeklärt auf", () => {
    renderChain({ chain: chain({ lines: [line({ ...cases[1]!.line, outcome: "reduced" })] }) });
    const verdict = screen.getByRole("group", { name: "Einordnung" });
    expect(within(verdict).getByText("Selbstbehalt").nextSibling).toHaveTextContent(euro(2000));
    expect(within(verdict).getByText("Nicht erstattungsfähig").nextSibling).toHaveTextContent(
      euro(1000),
    );
    expect(
      within(verdict).getByText("Ohne Grund in den Daten (ungeklärt)").nextSibling,
    ).toHaveTextContent(euro(3000));
  });

  it("öffnet beim Klick auf eine Zahl die Seite des Belegs mit markierter Fundstelle", async () => {
    const user = userEvent.setup();
    const { loadDocumentPage } = renderChain();

    const invoice = screen.getByRole("region", { name: "Rechnung" });
    const amount = within(invoice).getByRole("button", { name: /Seite 1.*Rechnungsbetrag/ });
    expect(amount).toHaveTextContent(euro(18000));
    await user.click(amount);

    // Der berechnete Name behaelt das geschuetzte Leerzeichen vor dem Euro.
    const viewer = await screen.findByRole("region", {
      name: /^Fundstelle: Rechnungsbetrag 180,00\s€$/,
    });
    expect(loadDocumentPage).toHaveBeenCalledWith("doc-invoice", 1);
    expect(within(viewer).getByText("Seite 1 von 2")).toBeInTheDocument();
    expect(await within(viewer).findByAltText("PDF-Seite 1")).toBeInTheDocument();
    const highlight = within(viewer).getByLabelText("Fundstelle im Original");
    expect(highlight).toHaveStyle({ left: "10%", top: "20%", width: "20%" });
    expect(amount).toHaveAttribute("aria-expanded", "true");
    // Der Blick springt zur Fundstelle ...
    expect(within(viewer).getByRole("heading", { level: 4 })).toHaveFocus();

    // ... und kehrt nach dem Schliessen zur Zahl zurueck.
    await user.click(within(viewer).getByRole("button", { name: "Fundstelle schließen" }));
    expect(screen.queryByRole("region", { name: /^Fundstelle:/ })).not.toBeInTheDocument();
    expect(amount).toHaveFocus();
  });

  it("zeigt die Fundstelle des Bescheids auf ihrer Seite und öffnet den Beleg in der Ablage", async () => {
    const user = userEvent.setup();
    const { loadDocumentPage, onOpenDocument } = renderChain();

    await user.click(screen.getByRole("button", { name: /Seite 2.*Genehmigt \(Barmenia\)/ }));
    const viewer = await screen.findByRole("region", { name: /^Fundstelle: Genehmigt/ });
    expect(loadDocumentPage).toHaveBeenCalledWith("doc-statement", 2);
    expect(within(viewer).getByText("Seite 2 von 3")).toBeInTheDocument();

    await user.click(within(viewer).getByRole("button", { name: "In der Ablage prüfen" }));
    expect(onOpenDocument).toHaveBeenCalledWith("doc-statement", "approved_minor");
  });

  it("macht eine Zahl ohne Fundstelle nicht klickbar", () => {
    renderChain({
      chain: chain({
        lines: [
          line({
            invoice: { ...line().invoice, evidence: null },
            decisions: [decision({ evidence: null })],
          }),
        ],
      }),
    });

    const invoice = screen.getByRole("region", { name: "Rechnung" });
    expect(within(invoice).getByText(euro(18000))).toBeInTheDocument();
    expect(within(invoice).queryByRole("button", { name: /18[.,]/ })).not.toBeInTheDocument();
    expect(
      within(invoice).getByText(/keine Fundstelle zum Betrag gespeichert/),
    ).toBeInTheDocument();
    const decisionCard = screen.getByRole("region", { name: "Bescheid" });
    expect(within(decisionCard).queryByRole("button", { name: /Genehmigt/ })).toBeNull();
  });

  it("zeigt eine von Hand eingetragene Entscheidung ohne Kostenträger und ohne Fundstelle", () => {
    renderChain({
      chain: chain({
        lines: [
          line({
            decisions: [
              decision({
                source: "manual",
                submission_id: null,
                payer_id: null,
                payer_name: null,
                payer_type: null,
                reference: null,
                statement_date: null,
                recorded_on: null,
                status: "received",
                document_id: null,
                evidence: null,
              }),
            ],
          }),
        ],
      }),
    });
    const decisionCard = screen.getByRole("region", { name: "Bescheid" });
    expect(within(decisionCard).getByText("Entscheidung am Vorgang")).toBeInTheDocument();
    expect(within(decisionCard).getByText(/ohne Bescheiddokument/)).toBeInTheDocument();
    expect(within(decisionCard).queryByRole("button")).toBeNull();
  });

  it("kennzeichnet eine Fundstelle aus der Bildlesung als ungefähr und lädt beim Bild das Original", async () => {
    const user = userEvent.setup();
    const { loadDocumentFile, loadDocumentPage } = renderChain({
      chain: chain({
        lines: [
          line({
            decisions: [
              decision({
                document_id: "doc-photo",
                evidence: evidence({
                  document_id: "doc-photo",
                  field: "approved_minor",
                  method: "vision_local",
                  approximate: true,
                }),
              }),
            ],
          }),
        ],
      }),
    });

    const amount = screen.getByRole("button", { name: /ungefähr.*Genehmigt/ });
    expect(within(amount).getByText(/ungefähr/)).toBeInTheDocument();
    await user.click(amount);

    const viewer = await screen.findByRole("region", { name: /^Fundstelle: Genehmigt/ });
    expect(within(viewer).getByText(/ungefähre Fundstelle aus der Bildlesung/)).toBeInTheDocument();
    expect(
      within(viewer).getByText(/Die Bildlesung markiert eine ungefähre Fundstelle/),
    ).toBeInTheDocument();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledWith("doc-photo"));
    expect(loadDocumentPage).not.toHaveBeenCalled();
  });

  it("verlinkt Bankbuchungen auf das Buchungsregister", () => {
    renderChain();
    const bank = screen.getByRole("region", { name: "Bankeingang" });
    const link = within(bank).getByRole("link", {
      name: /Buchung öffnen: Barmenia Krankenversicherung vom 02\.08\.2026/,
    });
    expect(link).toHaveAttribute("href", "/buchungen?transaction_id=tx-77");
    expect(within(bank).getByText("Erstattung")).toBeInTheDocument();
  });

  it("nennt Summen und Befundcodes in verständlichem Deutsch", () => {
    renderChain({
      chain: chain({
        lines: [line({ decisions: [], approved_minor: null, outcome: "open" })],
        waiting_days: 41,
        totals: {
          ...chain().totals,
          approved_minor: 0,
          received_minor: 5000,
          bank_received_minor: 0,
          received_without_booking_minor: 5000,
          outstanding_minor: 13000,
        },
        notes: ["received_without_booking", "decision_overdue", "neuer_code"],
      }),
    });

    const totals = screen.getByRole("region", { name: "Summen" });
    for (const label of [
      "Berechnet",
      "Eingereicht",
      "Genehmigt",
      "Erwartet",
      "Eingegangen",
      "Offen",
      "Überzahlung",
      "Ungeklärt",
    ]) {
      expect(within(totals).getByText(label)).toBeInTheDocument();
    }
    expect(within(totals).getByText("Offen").nextSibling).toHaveTextContent(euro(13000));
    expect(within(totals).getByText(/ohne Buchung/)).toBeInTheDocument();

    const notes = screen.getByRole("region", { name: "Befunde" });
    expect(
      within(notes).getByText(
        `${euro(5000)} sind als eingegangen geführt, ohne dass eine Bankbuchung zugeordnet ist.`,
      ),
    ).toBeInTheDocument();
    expect(
      within(notes).getByText(
        "Seit 41 Tagen eingereicht und noch kein Bescheid – länger als 30 Tage.",
      ),
    ).toBeInTheDocument();
    expect(within(notes).getByText(/Kennung: neuer_code/)).toBeInTheDocument();
    expect(screen.getByText(/Wartet seit 41 Tagen auf den Bescheid/)).toBeInTheDocument();
  });

  it("meldet Lade- und Fehlerzustand ohne Zahlen zu erfinden", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <ReimbursementChainView chain={null} loading />
      </MemoryRouter>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Kette wird geladen");

    rerender(
      <MemoryRouter>
        <ReimbursementChainView chain={null} error="HTTP 500" onRetry={onRetry} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Die Kette konnte nicht geladen werden");
    await user.click(screen.getByRole("button", { name: "Erneut laden" }));
    expect(onRetry).toHaveBeenCalled();
  });
});
