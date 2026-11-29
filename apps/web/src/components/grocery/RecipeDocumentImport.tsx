import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { AiErrorNotice } from "../AiReasonNotice";
import { ApiError } from "../../lib/api";
import { documentErrorMessage, documentsQueryKey, listDocuments } from "../../lib/documentsApi";
import { importDocumentRecipe, suggestDocumentRecipe } from "../../lib/recipeDocumentApi";
import type { Dish } from "../../lib/types";
import "./recipeDocumentImport.css";

interface IngredientRow {
  id: number;
  name: string;
  quantity: string;
  unit: string;
}

interface Draft {
  name: string;
  servings: string;
  preparation: string;
  ingredients: IngredientRow[];
  nextId: number;
}

function quantityValid(value: string): boolean {
  if (!value.trim()) return true;
  const normalized = value.replace(",", ".").trim();
  return (
    /^\d+(?:\.\d{1,2})?$/.test(normalized) &&
    Number(normalized) > 0 &&
    Number(normalized) <= 99_999_999.99
  );
}

function saveError(error: unknown) {
  if (error instanceof ApiError && error.detail === "dish_name_already_exists") {
    return "Ein Gericht mit diesem Namen existiert schon. Bitte gib dem Rezept einen anderen Namen.";
  }
  return documentErrorMessage(error);
}

export function RecipeDocumentImport({
  token,
  householdId,
  onSaved,
}: {
  token: string;
  householdId: string;
  onSaved: (dish: Dish) => void;
}) {
  const id = useId();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [documentId, setDocumentId] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const params = { status: "ready" as const, q: query || undefined, limit: 30 };
  const documents = useQuery({
    queryKey: [...documentsQueryKey(householdId), "recipe-picker", params],
    queryFn: ({ signal }) => listDocuments(token, householdId, params, signal),
  });
  const extract = useMutation({
    mutationFn: (sourceId: string) => suggestDocumentRecipe(token, householdId, sourceId),
    onSuccess: (result) => {
      const recipe = result.recipe;
      if (!recipe) return;
      setDraft({
        name: recipe.name,
        servings: recipe.servings?.toString() ?? "",
        preparation: recipe.preparation ?? "",
        ingredients: recipe.ingredients.map((item, index) => ({
          id: index,
          name: item.name,
          quantity: item.quantity?.toString() ?? "",
          unit: item.unit ?? "",
        })),
        nextId: recipe.ingredients.length,
      });
    },
  });
  const save = useMutation({
    mutationFn: ({ sourceId, reviewed }: { sourceId: string; reviewed: Draft }) =>
      importDocumentRecipe(token, householdId, {
        document_id: sourceId,
        name: reviewed.name.trim(),
        servings: Number(reviewed.servings),
        preparation: reviewed.preparation.trim() || null,
        ingredients: reviewed.ingredients.map((item) => ({
          name: item.name.trim(),
          quantity: item.quantity.trim().replace(",", ".") || null,
          unit: item.unit.trim() || null,
        })),
      }),
    onSuccess: (dish) => {
      void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
      void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
      onSaved(dish);
    },
  });

  const busy = extract.isPending || save.isPending;
  const source = extract.data;
  const valid = Boolean(
    draft &&
    draft.name.trim() &&
    draft.name.trim().length <= 160 &&
    Number.isInteger(Number(draft.servings)) &&
    Number(draft.servings) >= 1 &&
    Number(draft.servings) <= 100 &&
    draft.ingredients.length > 0 &&
    draft.ingredients.every((item) => item.name.trim() && quantityValid(item.quantity)),
  );
  const resetDraft = () => {
    setDraft(null);
    extract.reset();
    save.reset();
  };
  const editIngredient = (rowId: number, value: Partial<Omit<IngredientRow, "id">>) => {
    setDraft((previous) =>
      previous
        ? {
            ...previous,
            ingredients: previous.ingredients.map((item) =>
              item.id === rowId ? { ...item, ...value } : item,
            ),
          }
        : previous,
    );
  };

  return (
    <section className="food-create-panel recipe-document-import" aria-labelledby={`${id}-title`}>
      <div className="food-create-panel__head">
        <h3 id={`${id}-title`}>Rezept aus Dokument übernehmen</h3>
        <p className="food-section-hint">
          Lass Thea ein Rezept aus einem bereits gelesenen <Link to="/dokumente">DMS-Dokument</Link>{" "}
          erkennen. Das Original bleibt in der Ablage. Vor dem Speichern prüfst du die Angaben.
        </p>
      </div>
      <form
        className="recipe-document-import__search"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          resetDraft();
          setDocumentId("");
          setQuery(search.trim());
        }}
      >
        <label className="food-field">
          <span className="food-field__label">Dokument suchen</span>
          <input
            className="form-input"
            type="search"
            value={search}
            disabled={busy}
            maxLength={200}
            placeholder="z. B. Linsensuppe"
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <button type="submit" className="btn-secondary" disabled={busy}>
          Suchen
        </button>
      </form>
      {documents.isPending && (
        <p className="food-section-hint" role="status">
          Dokumente werden geladen …
        </p>
      )}
      {documents.isError && (
        <p className="food-field-error" role="alert">
          {documentErrorMessage(documents.error)}
        </p>
      )}
      {documents.data && (
        <div className="recipe-document-import__search">
          <label className="food-field">
            <span className="food-field__label">Quelldokument</span>
            <select
              className="form-input"
              value={documentId}
              disabled={busy || documents.data.items.length === 0}
              onChange={(event) => {
                resetDraft();
                setDocumentId(event.target.value);
              }}
            >
              <option value="">
                {documents.data.items.length ? "Dokument auswählen" : "Keine passenden Dokumente"}
              </option>
              {documents.data.items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                  {item.document_date ? ` · ${item.document_date}` : ""}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn-primary"
            disabled={!documentId || busy}
            onClick={() => {
              resetDraft();
              extract.mutate(documentId);
            }}
          >
            {extract.isPending ? "Rezept wird gelesen …" : "Mit KI auslesen"}
          </button>
        </div>
      )}
      {documents.data && documents.data.total > documents.data.items.length && (
        <p className="food-section-hint">Suche gezielt nach weiteren Dokumenten.</p>
      )}
      {extract.isPending && (
        <p role="status" className="food-section-hint">
          Die KI liest den erkannten Dokumenttext.
        </p>
      )}
      {extract.isError && (
        <AiErrorNotice
          error={extract.error}
          fallback={documentErrorMessage(extract.error)}
          role="alert"
          className="food-field-error"
        />
      )}
      {source && !source.recipe && (
        <p className="food-section-hint" role="status">
          In den gelesenen Seiten wurde kein Rezept erkannt. Wähle ein anderes Dokument.
        </p>
      )}

      {draft && source && (
        <form
          className="recipe-document-import__draft"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !busy) save.mutate({ sourceId: source.document_id, reviewed: draft });
          }}
        >
          <h3>Vorschlag prüfen</h3>
          <p className="food-section-hint">
            Quelle:{" "}
            <Link to={`/dokumente?document_id=${encodeURIComponent(source.document_id)}`}>
              {source.document_title}
            </Link>{" "}
            · Gelesene Seiten: {source.source_pages.join(", ")}
          </p>
          {source.partial_source && (
            <p className="food-field-error" role="status">
              Nur ein Ausschnitt des Dokuments wurde gelesen.
            </p>
          )}
          <p className="food-section-hint">
            Prüfe die Zutaten und die Portionenzahl im Original. Leere Mengen bleiben unbekannt;
            Preise berechnet Wosmeigeld aus der bestehenden Preisliste.
          </p>
          <fieldset disabled={busy}>
            <div className="recipe-document-import__identity">
              <label className="food-field">
                <span className="food-field__label">Gericht</span>
                <input
                  className="form-input"
                  value={draft.name}
                  required
                  maxLength={160}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </label>
              <label className="food-field">
                <span className="food-field__label">Portionen</span>
                <input
                  className="form-input"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  required
                  value={draft.servings}
                  onChange={(event) => setDraft({ ...draft, servings: event.target.value })}
                />
              </label>
            </div>
            <h4>Zutaten ({draft.ingredients.length})</h4>
            {draft.ingredients.map((item, index) => (
              <div className="recipe-document-import__ingredient" key={item.id}>
                <label className="food-field">
                  <span className="food-field__label">Zutat {index + 1}</span>
                  <input
                    className="form-input"
                    required
                    maxLength={160}
                    value={item.name}
                    onChange={(event) => editIngredient(item.id, { name: event.target.value })}
                  />
                </label>
                <label className="food-field">
                  <span className="food-field__label">Menge</span>
                  <input
                    className="form-input"
                    aria-label={`Menge ${index + 1}`}
                    inputMode="decimal"
                    placeholder="offen"
                    value={item.quantity}
                    onChange={(event) => editIngredient(item.id, { quantity: event.target.value })}
                    aria-invalid={!quantityValid(item.quantity)}
                  />
                </label>
                <label className="food-field">
                  <span className="food-field__label">Einheit</span>
                  <input
                    className="form-input"
                    aria-label={`Einheit ${index + 1}`}
                    maxLength={40}
                    value={item.unit}
                    onChange={(event) => editIngredient(item.id, { unit: event.target.value })}
                  />
                </label>
                <button
                  type="button"
                  className="btn-secondary"
                  aria-label={`Zutat ${index + 1} entfernen`}
                  onClick={() =>
                    setDraft({
                      ...draft,
                      ingredients: draft.ingredients.filter((entry) => entry.id !== item.id),
                    })
                  }
                >
                  −
                </button>
              </div>
            ))}
            <button
              type="button"
              className="btn-secondary"
              disabled={draft.ingredients.length >= 40}
              onClick={() =>
                setDraft({
                  ...draft,
                  nextId: draft.nextId + 1,
                  ingredients: [
                    ...draft.ingredients,
                    { id: draft.nextId, name: "", quantity: "", unit: "" },
                  ],
                })
              }
            >
              + Zutat ergänzen
            </button>
            <label className="food-field">
              <span className="food-field__label">Zubereitung</span>
              <textarea
                className="form-input"
                maxLength={12000}
                rows={5}
                value={draft.preparation}
                onChange={(event) => setDraft({ ...draft, preparation: event.target.value })}
              />
            </label>
          </fieldset>
          {save.isError && (
            <p role="alert" className="food-field-error">
              {saveError(save.error)}
            </p>
          )}
          <div className="food-create-panel__foot">
            <button type="submit" className="btn-primary" disabled={!valid || busy}>
              {save.isPending ? "Wird gespeichert …" : "Geprüftes Rezept übernehmen"}
            </button>
            <span className="food-section-hint">
              Erst jetzt wird ein neues Gericht mit seinen Zutaten angelegt.
            </span>
          </div>
        </form>
      )}
    </section>
  );
}
