import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RecipeDocumentImport } from "../components/grocery/RecipeDocumentImport";
import { listDocuments, type HouseholdDocumentList } from "../lib/documentsApi";
import { importDocumentRecipe, suggestDocumentRecipe } from "../lib/recipeDocumentApi";
import type { Dish } from "../lib/types";

vi.mock("../lib/documentsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/documentsApi")>()),
  listDocuments: vi.fn(),
}));
vi.mock("../lib/recipeDocumentApi", () => ({
  suggestDocumentRecipe: vi.fn(),
  importDocumentRecipe: vi.fn(),
}));

const source = {
  document_id: "doc-1",
  document_title: "Suppenrezept",
  source_pages: [1],
  partial_source: false,
};

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onSaved = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RecipeDocumentImport token="token" householdId="household" onSaved={onSaved} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onSaved, user: userEvent.setup() };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(listDocuments).mockResolvedValue({
    items: [{ id: "doc-1", title: "Suppenrezept", status: "ready" }],
    total: 1,
    offset: 0,
    limit: 30,
  } as HouseholdDocumentList);
});

describe("RecipeDocumentImport", () => {
  it("requests a proposal, allows corrections, and saves only after explicit confirmation", async () => {
    vi.mocked(suggestDocumentRecipe).mockResolvedValue({
      ...source,
      recipe: {
        name: "Linsensuppe",
        servings: null,
        preparation: "Kochen.",
        ingredients: [
          { name: "Linsen", quantity: "200.00", unit: "g" },
          { name: "Salz", quantity: null, unit: null },
        ],
      },
    });
    const dish = { id: "dish-imported", name: "Linsensuppe" } as Dish;
    vi.mocked(importDocumentRecipe).mockResolvedValue(dish);
    const { user, onSaved } = mount();

    await user.selectOptions(await screen.findByLabelText("Quelldokument"), "doc-1");
    await user.click(screen.getByRole("button", { name: "Mit KI auslesen" }));
    expect(suggestDocumentRecipe).toHaveBeenCalledWith("token", "household", "doc-1");
    await screen.findByText("Vorschlag prüfen");
    expect(importDocumentRecipe).not.toHaveBeenCalled();
    const confirm = screen.getByRole("button", { name: "Geprüftes Rezept übernehmen" });
    expect(confirm).toBeDisabled();
    await user.type(screen.getByLabelText("Portionen"), "4");
    await user.clear(screen.getByLabelText("Menge 1"));
    await user.type(screen.getByLabelText("Menge 1"), "250,5");
    await user.click(confirm);
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(dish));
    expect(importDocumentRecipe).toHaveBeenCalledWith("token", "household", {
      document_id: "doc-1",
      name: "Linsensuppe",
      servings: 4,
      preparation: "Kochen.",
      ingredients: [
        { name: "Linsen", quantity: "250.5", unit: "g" },
        { name: "Salz", quantity: null, unit: null },
      ],
    });
  });

  it("does not offer to save when no recipe was recognized", async () => {
    vi.mocked(suggestDocumentRecipe).mockResolvedValue({ ...source, recipe: null });
    const { user } = mount();
    await user.selectOptions(await screen.findByLabelText("Quelldokument"), "doc-1");
    await user.click(screen.getByRole("button", { name: "Mit KI auslesen" }));
    await screen.findByText(/kein Rezept erkannt/);
    expect(
      screen.queryByRole("button", { name: "Geprüftes Rezept übernehmen" }),
    ).not.toBeInTheDocument();
    expect(importDocumentRecipe).not.toHaveBeenCalled();
  });
});
