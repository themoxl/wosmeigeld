import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TransactionDrilldown } from "../components/analytics/TransactionDrilldown";
import { TransactionTable } from "../components/analytics/TransactionTable";
import type { AnalyticsResult } from "../lib/types";

const mockAnalyticsQuery = vi.hoisted(() => vi.fn());
const mockHousehold = vi.hoisted(() => vi.fn(() => ({ selectedHouseholdId: "weber" })));
vi.mock("../hooks/useAnalytics", () => ({ useAnalyticsQuery: mockAnalyticsQuery }));
vi.mock("../household/HouseholdProvider", () => ({ useHousehold: mockHousehold }));
vi.mock("../components/ProvenancePanel", () => ({
  ProvenancePanel: ({ transactionId }: { transactionId: string }) => (
    <p>Herkunft: {transactionId}</p>
  ),
}));

const result: AnalyticsResult = {
  grain: "rows",
  columns: [
    { key: "date", label: "Datum", kind: "date" },
    { key: "account", label: "Konto", kind: "cat" },
    { key: "payee", label: "Zahlungsempfaenger", kind: "cat" },
    { key: "purpose", label: "Verwendungszweck", kind: "cat" },
    { key: "category", label: "Kategorie", kind: "cat" },
    { key: "amount", label: "Betrag", kind: "num", is_money: true },
    { key: "category_source", label: "Herkunft", kind: "cat" },
    { key: "status", label: "Status", kind: "cat" },
    { key: "account_label", label: "Kontolabel", kind: "cat" },
    { key: "split_id", label: "Split-ID", kind: "cat" },
    { key: "transaction_id", label: "Transaktions-ID", kind: "cat" },
  ],
  rows: [
    {
      date: "2026-07-14",
      account: "account-1",
      account_label: "Girokonto",
      payee: "Allianz Lebensservice",
      purpose: "Monatlicher Versicherungsbeitrag",
      category: "Versicherungen",
      amount: -12500,
      category_source: "Regel",
      status: "Gebucht",
      split_id: "split-1",
      transaction_id: "transaction-1",
    },
  ],
  row_count: 1,
  total_row: null,
  query_id: "query-1",
  months_covered: 12,
};

describe("TransactionTable", () => {
  it("zeigt nur fachliche Spalten und reicht beim Klick die Originalzeile weiter", () => {
    const onRowClick = vi.fn();
    render(<TransactionTable result={result} onRowClick={onRowClick} />);

    expect(screen.queryByRole("columnheader", { name: "Split-ID" })).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Transaktions-ID" })).not.toBeInTheDocument();
    expect(screen.queryByText("split-1")).not.toBeInTheDocument();
    expect(screen.queryByText("transaction-1")).not.toBeInTheDocument();

    expect(screen.getByRole("columnheader", { name: "Datum" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Betrag" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Verwendungszweck" })).toBeInTheDocument();
    expect(screen.getByText("2026-07-14")).toBeInTheDocument();
    expect(screen.getByText("Girokonto")).toBeInTheDocument();
    expect(screen.getByText("Allianz Lebensservice")).toBeInTheDocument();
    expect(screen.getByText("Monatlicher Versicherungsbeitrag")).toBeInTheDocument();
    expect(screen.getByText("Versicherungen")).toBeInTheDocument();
    expect(screen.getByText(/^-125,00/)).toBeInTheDocument();
    expect(screen.getByText("Regel")).toBeInTheDocument();
    expect(screen.getByText("Gebucht")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Allianz Lebensservice").closest("tr")!);

    expect(onRowClick).toHaveBeenCalledOnce();
    expect(onRowClick).toHaveBeenCalledWith(result.rows[0]);
    expect(onRowClick.mock.calls[0]?.[0]?.transaction_id).toBe("transaction-1");
  });
});

describe("TransactionDrilldown", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    mockHousehold.mockReturnValue({ selectedHouseholdId: "weber" });
  });

  function Workspace() {
    const [selection, setSelection] = useState<string | null>(null);
    return (
      <>
        <button type="button" onClick={() => setSelection("Juli")}>
          Juli auswählen
        </button>
        <button type="button" onClick={() => setSelection("August")}>
          August auswählen
        </button>
        <div id="workspace-detail-panel" />
        {selection && (
          <TransactionDrilldown
            title={`Buchungen im ${selection}`}
            query={{ grain: "rows" }}
            onClose={() => setSelection(null)}
          />
        )}
      </>
    );
  }

  it("öffnet eine bedienbare Seitenleiste, behält alle Spalten und stellt den Fokus wieder her", async () => {
    mockAnalyticsQuery.mockReturnValue({ data: result, isLoading: false, isError: false });
    const user = userEvent.setup();
    render(<Workspace />);

    const month = screen.getByRole("button", { name: "Juli auswählen" });
    await user.click(month);
    const panel = screen.getByRole("dialog", { name: "Buchungen im Juli" });
    expect(panel.parentElement).toHaveAttribute("id", "workspace-detail-panel");
    expect(panel).toHaveFocus();
    expect(panel).not.toHaveAttribute("aria-modal");
    expect(within(panel).getByRole("columnheader", { name: "Betrag" })).toBeInTheDocument();
    expect(within(panel).queryByRole("columnheader", { name: "Konto" })).not.toBeInTheDocument();

    await user.click(within(panel).getByRole("button", { name: "Alle Spalten" }));
    expect(within(panel).getByRole("columnheader", { name: "Konto" })).toBeInTheDocument();
    const row = within(panel).getByRole("button", { name: "Allianz Lebensservice" });
    row.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Buchung" })).toBe(panel);
    expect(within(panel).getByText("Herkunft: transaction-1")).toBeInTheDocument();

    await user.click(within(panel).getByRole("button", { name: "Zurück zu den Buchungen" }));
    expect(row).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(month).toHaveFocus();
  });

  it("wechselt die Berichtsauswahl ohne die alte Herkunft stehen zu lassen", async () => {
    mockAnalyticsQuery.mockReturnValue({ data: result, isLoading: false, isError: false });
    const user = userEvent.setup();
    render(<Workspace />);

    await user.click(screen.getByRole("button", { name: "Juli auswählen" }));
    await user.click(screen.getByRole("button", { name: "Allianz Lebensservice" }));
    const nextMonth = screen.getByRole("button", { name: "August auswählen" });
    await user.click(nextMonth);

    const panel = screen.getByRole("dialog", { name: "Buchungen im August" });
    expect(within(panel).queryByText("Herkunft: transaction-1")).not.toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Schließen" }));
    expect(nextMonth).toHaveFocus();
  });

  it("führt den Fokus auf schmalen Geräten in der Schublade", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    mockAnalyticsQuery.mockReturnValue({ data: undefined, isLoading: true, isError: false });
    const user = userEvent.setup();
    render(<Workspace />);

    const month = screen.getByRole("button", { name: "Juli auswählen" });
    await user.click(month);
    const panel = screen.getByRole("dialog", { name: "Buchungen im Juli" });
    expect(panel).toHaveAttribute("aria-modal", "true");
    expect(within(panel).getByRole("status")).toHaveTextContent("Buchungen werden geladen");
    await user.keyboard("{Tab}");
    expect(within(panel).getByRole("button", { name: "Schließen" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(month).toHaveFocus();
  });

  it("schließt beim Haushaltswechsel vor der nächsten Buchungsabfrage", async () => {
    const initial = { data: result, isLoading: false, isError: false };
    mockAnalyticsQuery.mockReturnValue(initial);
    const user = userEvent.setup();
    const workspace = render(<Workspace />);
    await user.click(screen.getByRole("button", { name: "Juli auswählen" }));
    expect(screen.getByRole("dialog", { name: "Buchungen im Juli" })).toBeInTheDocument();

    mockAnalyticsQuery.mockClear();
    mockHousehold.mockReturnValue({ selectedHouseholdId: "anderer-haushalt" });
    workspace.rerender(<Workspace />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockAnalyticsQuery).not.toHaveBeenCalled();
  });
});
