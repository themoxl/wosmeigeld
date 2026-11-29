import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { GlobalSearch } from "../components/GlobalSearch";
import { safeSearchPath, searchGlobal, type SearchHit } from "../lib/globalSearchApi";

vi.mock("../lib/globalSearchApi", async (original) => ({
  ...(await original<typeof import("../lib/globalSearchApi")>()),
  searchGlobal: vi.fn(),
}));

const DOC_ID = "00000000-0000-4000-8000-000000000001";
const HIT: SearchHit = {
  id: DOC_ID,
  title: "Förderbescheid",
  subtitle: "Geltungsbereich",
  path: `/dokumente?document_id=${DOC_ID}&page=417`,
  kind: "document",
};

function Location() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

function mount() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <GlobalSearch token="token" householdId="haushalt" userId="user" onClose={onClose} />
        <Location />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onClose };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(searchGlobal).mockImplementation(async (_token, _household, query, scope) => ({
    query,
    scope,
    groups: [
      {
        kind: "document",
        has_more: true,
        items: [HIT, { ...HIT, title: "Bad", path: "//example.invalid" }],
      },
    ],
  }));
});

describe("Globale Suche", () => {
  it("debounces search and shows exact internal safe links", async () => {
    const { onClose } = mount();
    const input = screen.getByLabelText("Suchbegriff");
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "F" } });
    expect(searchGlobal).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "Förder" } });
    expect(searchGlobal).not.toHaveBeenCalled();
    const result = await screen.findByRole("link", { name: /Förderbescheid/ });
    expect(searchGlobal).toHaveBeenCalledWith(
      "token",
      "haushalt",
      "Förder",
      "all",
      expect.any(AbortSignal),
    );
    expect(result).toHaveAttribute("href", HIT.path);
    expect(screen.queryByRole("link", { name: "Bad" })).toBeNull();
    expect(screen.getByText(/Weitere Treffer/)).toBeVisible();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(HIT.path));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("changes scope and clears stale results while the search changes", async () => {
    mount();
    const input = screen.getByLabelText("Suchbegriff");
    fireEvent.change(input, { target: { value: "Förder" } });
    await screen.findByRole("link", { name: /Förderbescheid/ });
    fireEvent.change(input, { target: { value: "Neue Suche" } });
    expect(screen.queryByRole("link", { name: /Förderbescheid/ })).toBeNull();
    fireEvent.change(screen.getByLabelText("Bereich"), { target: { value: "documents" } });
    await waitFor(() =>
      expect(searchGlobal).toHaveBeenCalledWith(
        "token",
        "haushalt",
        "Neue Suche",
        "documents",
        expect.any(AbortSignal),
      ),
    );
  });

  it("rejects unsupported routes, mismatched ids and external destinations", () => {
    expect(safeSearchPath(HIT)).toBe(HIT.path);
    for (const path of [
      "https://example.invalid",
      "//example.invalid",
      `/settings?document_id=${DOC_ID}`,
      `/dokumente?document_id=${DOC_ID}&assistent=other`,
      "/dokumente?document_id=missing",
      `/dokumente?document_id=${DOC_ID}&page=501`,
    ]) {
      expect(safeSearchPath({ ...HIT, path })).toBeNull();
    }
  });
});
