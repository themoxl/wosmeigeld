import { apiFetch } from "./api";
import type { Dish } from "./types";

export interface RecipeIngredientDraft {
  name: string;
  quantity: string | number | null;
  unit: string | null;
}

export interface RecipeDraft {
  name: string;
  servings: number | null;
  preparation: string | null;
  ingredients: RecipeIngredientDraft[];
}

export interface RecipeDocumentSuggestion {
  document_id: string;
  document_title: string;
  source_pages: number[];
  partial_source: boolean;
  recipe: RecipeDraft | null;
}

export interface RecipeDocumentImport extends Omit<RecipeDraft, "servings"> {
  document_id: string;
  servings: number;
}

export function suggestDocumentRecipe(token: string, householdId: string, documentId: string) {
  return apiFetch<RecipeDocumentSuggestion>("/v1/dishes/recipe-suggestion", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ document_id: documentId }),
  });
}

export function importDocumentRecipe(
  token: string,
  householdId: string,
  recipe: RecipeDocumentImport,
) {
  return apiFetch<Dish>("/v1/dishes/from-document", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(recipe),
  });
}
