import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ContractDocumentCheckView,
  type ContractDocumentCheckViewProps,
} from "../components/documents/ContractDocumentCheck";
import type {
  ContractCheckFinding,
  ContractDocumentCheck,
  ContractFieldCheck,
} from "../lib/contractDocumentCheck";
import { formatMinorUnitsAsEuro } from "../lib/money";

/**
 * Vertragspruefung Dokument | Vertrag | Bank (docs/THEA.md 4.7) - "Beleg
 * statt Ampel": je Feld die drei belegten Werte, der Status als Wort, Befunde
 * als Saetze, Dokumentwerte mit Fundstelle fuehren zur markierten Stelle.
 */

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token" }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { household_id: "household-1", name: "Test", role: "owner" },
    dateFormat: "de",
  }),
}));

// Testing Library vergleicht Text mit einfachem Leerzeichen.
const euro = (minor: number) => formatMinorUnitsAsEuro(minor).replace(/\s/g, " ");

function field(
  overrides: Partial<ContractFieldCheck> & Pick<ContractFieldCheck, "field">,
): ContractFieldCheck {
  return {
    document: { value: null, document_id: "doc-vertrag", confirmed: true, evidence: null },
    contract: { value: null },
    bank: { value: null, since: null },
    status: "unknown",
    note: null,
    ...overrides,
  };
}

function finding(
  overrides: Partial<ContractCheckFinding> & Pick<ContractCheckFinding, "code">,
): ContractCheckFinding {
  return {
    message: "Meldung des Servers.",
    document_id: null,
    document_minor: null,
    bank_minor: null,
    since: null,
    deadline_on: null,
    term_ends_on: null,
    days_left: null,
    ...overrides,
  };
}

function check(overrides: Partial<ContractDocumentCheck> = {}): ContractDocumentCheck {
  return {
    contract_id: "contract-handy",
    contract_name: "Handyvertrag",
    direction: "expense",
    checked_on: "2026-11-28",
    main_document_id: "doc-vertrag",
    documents: [
      {
        document_id: "doc-vertrag",
        title: "Handyvertrag 2025",
        doc_type: "contract",
        document_date: "2025-02-01",
        status: "ready",
        is_superseded: false,
        role: "main",
        extraction_status: "proposed",
        extraction_reason: null,
        confirmed: false,
        effective_from: "2025-02-01",
        amount_minor: 3999,
      },
    ],
    bank: {
      stages: [
        {
          amount_minor: 3999,
          valid_from: "2025-02-15",
          valid_to: "2026-06-14",
          transaction_count: 16,
        },
        { amount_minor: 4499, valid_from: "2026-06-15", valid_to: null, transaction_count: 5 },
      ],
      transaction_count: 21,
      first_booked_on: "2025-02-15",
      last_booked_on: "2026-11-15",
    },
    fields: [
      field({
        field: "amount_minor",
        document: {
          value: 3999,
          document_id: "doc-vertrag",
          confirmed: false,
          evidence: {
            document_id: "doc-vertrag",
            field: "amount_minor",
            source: "ai",
            quote: "39,99 € monatlich",
            verified: true,
            quote_matches_value: true,
            locations: [
              {
                page_number: 2,
                box: [0.2, 0.3, 0.4, 0.33],
                method: "pdf_text",
                confidence: 0.9,
                rotation: 0,
              },
            ],
          },
        },
        contract: { value: 4499 },
        bank: { value: 4499, since: "2026-06-15" },
        status: "differs",
      }),
      field({
        field: "interval",
        document: {
          value: "monthly",
          document_id: "doc-vertrag",
          confirmed: false,
          evidence: null,
        },
        contract: { value: "monthly" },
        status: "match",
      }),
      field({
        field: "minimum_term_months",
        document: { value: null, document_id: "doc-vertrag", confirmed: false, evidence: null },
        contract: { value: 24 },
        status: "missing_in_document",
      }),
      field({
        field: "notice_period_days",
        document: { value: 90, document_id: "doc-vertrag", confirmed: false, evidence: null },
        contract: { value: null },
        status: "missing_in_contract",
      }),
      field({
        field: "next_cancellation_date",
        document: { value: null, document_id: "doc-vertrag", confirmed: false, evidence: null },
        contract: { value: "2027-01-31" },
        status: "unknown",
        note: "Zugang der Kündigung bis 31.10.2026.",
      }),
    ],
    findings: [
      finding({
        code: "price_increase_without_document",
        document_minor: 3999,
        bank_minor: 4499,
        since: "2026-06-15",
      }),
      finding({ code: "document_unconfirmed", document_id: "doc-vertrag" }),
      finding({
        code: "notice_deadline_upcoming",
        deadline_on: "2026-12-31",
        term_ends_on: "2027-01-31",
        days_left: 33,
      }),
    ],
    ...overrides,
  };
}

function renderView(props: Partial<ContractDocumentCheckViewProps> = {}) {
  const loadDocumentPage = vi.fn(async () => new Blob(["png"], { type: "image/png" }));
  const onAddDocument = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ContractDocumentCheckView
          check={check()}
          loadDocumentPage={loadDocumentPage}
          onAddDocument={onAddDocument}
          {...props}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { loadDocumentPage, onAddDocument };
}

const rowOf = (label: string) =>
  screen.getByRole("rowheader", { name: new RegExp(`^${label}`) }).closest("tr") as HTMLElement;

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

describe("Vertragsprüfung", () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:seite");
    URL.revokeObjectURL = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ id: "doc-vertrag", page_count: 3 }),
          text: () => Promise.resolve(JSON.stringify({ id: "doc-vertrag", page_count: 3 })),
        }),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("zeigt je Feld Dokument, Vertrag und Bank samt Status als Wort", () => {
    renderView();

    const amount = rowOf("Betrag");
    expect(within(amount).getByText("weicht ab")).toBeInTheDocument();
    expect(within(amount).getByText(euro(3999))).toBeInTheDocument();
    expect(within(amount).getAllByText(euro(4499))).toHaveLength(2);
    expect(within(amount).getByText("seit 15.06.2026")).toBeInTheDocument();

    expect(within(rowOf("Turnus")).getByText("stimmt")).toBeInTheDocument();
    expect(within(rowOf("Mindestlaufzeit")).getByText("fehlt im Dokument")).toBeInTheDocument();
    expect(within(rowOf("Mindestlaufzeit")).getByText("24 Monate")).toBeInTheDocument();
    expect(within(rowOf("Kündigungsfrist")).getByText("fehlt im Vertrag")).toBeInTheDocument();
    expect(within(rowOf("Kündigungsfrist")).getByText("90 Tage")).toBeInTheDocument();
    const next = rowOf("Nächster Kündigungstermin");
    expect(within(next).getByText("unbekannt")).toBeInTheDocument();
    expect(within(next).getByText("Zugang der Kündigung bis 31.10.2026.")).toBeInTheDocument();
  });

  it("kennzeichnet unbestätigte Dokumentwerte gestrichelt mit dem Wort unbestätigt", () => {
    renderView();
    const amount = rowOf("Betrag");
    const value = within(amount).getByText(euro(3999)).closest(".check-doc-value");
    expect(value).toHaveClass("check-doc-value--unconfirmed");
    expect(within(amount).getByText("unbestätigt")).toBeInTheDocument();
  });

  it("nennt die Befunde als verständliche Sätze", () => {
    renderView();
    const findings = screen.getByRole("region", { name: "Befunde" });
    expect(
      within(findings).getByText(
        `Die Buchungen zeigen seit 15.06.2026 ${euro(4499)} statt ${euro(3999)} laut Dokument – ohne ein Preisschreiben mit diesem Betrag.`,
      ),
    ).toBeInTheDocument();
    expect(
      within(findings).getByText(
        "Die Felder von „Handyvertrag 2025“ sind ein KI-Vorschlag und noch nicht bestätigt.",
      ),
    ).toBeInTheDocument();
    expect(
      within(findings).getByRole("link", { name: "Felder prüfen und bestätigen" }),
    ).toHaveAttribute("href", "/dokumente?document_id=doc-vertrag");
    expect(
      within(findings).getByText(
        "Kündigung laut Vertrag noch bis 31.12.2026 möglich (33 Tage) – sonst verlängert er sich zum 31.01.2027.",
      ),
    ).toBeInTheDocument();
  });

  it("erklärt ein nicht ausgelesenes Dokument und öffnet es", () => {
    renderView({
      check: check({
        findings: [
          finding({
            code: "document_not_read",
            document_id: "doc-vertrag",
            message: "Automatisches Auslesen ist aus.",
          }),
        ],
      }),
    });
    const findings = screen.getByRole("region", { name: "Befunde" });
    expect(
      within(findings).getByText(
        "Das Vertragsdokument liefert noch keine Felder: Automatisches Auslesen ist aus. Auf der Dokumentseite kannst du es neu verarbeiten oder die Felder selbst eintragen.",
      ),
    ).toBeInTheDocument();
    expect(within(findings).getByRole("link", { name: "Dokument öffnen" })).toHaveAttribute(
      "href",
      "/dokumente?document_id=doc-vertrag",
    );
  });

  it("bietet ohne Vertragsdokument einen Knopf zum Hinzufügen an", async () => {
    const user = userEvent.setup();
    const { onAddDocument } = renderView({
      check: check({
        main_document_id: null,
        documents: [],
        fields: [
          field({
            field: "amount_minor",
            document: { value: null, document_id: null, confirmed: null, evidence: null },
            contract: { value: 4499 },
            bank: { value: 4499, since: "2026-06-15" },
          }),
        ],
        findings: [finding({ code: "no_document" })],
      }),
    });
    const findings = screen.getByRole("region", { name: "Befunde" });
    expect(within(findings).getByText(/noch kein Vertragsdokument verknüpft/)).toBeInTheDocument();
    expect(within(rowOf("Betrag")).getByText("kein ausgelesenes Dokument")).toBeInTheDocument();
    await user.click(within(findings).getByRole("button", { name: "Dokument hinzufügen" }));
    expect(onAddDocument).toHaveBeenCalledTimes(1);
  });

  it("öffnet beim Klick auf den Dokumentwert die Seite mit markierter Fundstelle", async () => {
    const user = userEvent.setup();
    const { loadDocumentPage } = renderView();

    const button = within(rowOf("Betrag")).getByRole("button", {
      name: /Seite 2.*Fundstelle von Betrag im Dokument zeigen/,
    });
    await user.click(button);

    const viewer = await screen.findByRole("region", { name: /^Fundstelle: Betrag/ });
    expect(loadDocumentPage).toHaveBeenCalledWith("doc-vertrag", 2);
    expect(await within(viewer).findByText("Seite 2 von 3")).toBeInTheDocument();
    expect(await within(viewer).findByLabelText("Fundstelle: Betrag")).toHaveClass(
      "evidence-viewer-highlight--ai",
    );
    expect(within(viewer).getByRole("link", { name: "Dokument öffnen" })).toHaveAttribute(
      "href",
      "/dokumente?document_id=doc-vertrag",
    );

    await user.click(within(viewer).getByRole("button", { name: "Fundstelle schließen" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: /^Fundstelle:/ })).toBeNull());
    expect(button).toHaveFocus();
  });

  it("zeigt die Preistreppe laut Buchungen", () => {
    renderView();
    const bank = screen.getByRole("region", { name: "Preistreppe laut Buchungen" });
    expect(within(bank).getByText(/seit 15\.06\.2026 · 5 Buchungen/)).toBeInTheDocument();
    expect(
      within(bank).getByText(/vom 15\.02\.2025 bis 14\.06\.2026 · 16 Buchungen/),
    ).toBeInTheDocument();
  });
});
