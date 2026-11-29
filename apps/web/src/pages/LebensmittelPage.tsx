import { Fragment, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider";
import { useFormatDate } from "../hooks/useProfile";
import { useHousehold } from "../household/HouseholdProvider";
import {
  ApiError,
  createDish,
  createDishIngredient,
  createDishIngredientsBulk,
  createIngredientAlias,
  createUnitConversion,
  createUnitConversionsBulk,
  createIngredientPrice,
  createMeal,
  createMealWeek,
  createMealsBulk,
  createShoppingItem,
  createShoppingList,
  deleteDish,
  deleteDishIngredient,
  createPriceObservationsBulk,
  deleteIngredientPrice,
  deleteMeal,
  deletePriceObservation,
  deleteShoppingItem,
  deleteShoppingList,
  downloadPriceSheetTemplate,
  fillShoppingListFromMeals,
  getIngredientPriceDetail,
  getMealWeekSummary,
  linkPurchase,
  listDishIngredients,
  listDishes,
  listIngredientPrices,
  listMealWeeks,
  listMeals,
  listPriceGaps,
  listShoppingItems,
  listShoppingLists,
  listTransactions,
  previewPriceSheet,
  seedDefaultDishes,
  suggestDishIngredients,
  suggestWeekPlan,
  unlinkPurchase,
  updateDish,
  updateDishIngredient,
  updateIngredientPrice,
  updateIngredientValuation,
  updateMeal,
  updateMealWeek,
  updateShoppingItem,
} from "../lib/api";
import { monthNameLong, monthNameShort, toIsoDateString } from "../lib/dates";
import { formatMinorUnitsAsEuro, parseAmountToMinorUnits } from "../lib/money";
import type {
  Dish,
  DishIngredient,
  DishIngredientUpdateInput,
  DishUpdateInput,
  IngredientPrice,
  IngredientPriceUpdateInput,
  UnitConversionCreateInput,
  IngredientSuggestion,
  Meal,
  MealSuggestion,
  MealType,
  MealUpdateInput,
  MealWeek,
  PriceGap,
  PriceObservationInput,
  PriceSheetPreview,
  PriceSheetPreviewRow,
  WeekPlanSuggestionResult,
  ShoppingItem,
  ShoppingItemUpdateInput,
  ShoppingList,
  Transaction,
} from "../lib/types";
import { DetailPanel } from "../components/DetailPanel";
import { AiErrorNotice } from "../components/AiReasonNotice";
import { RecipeDocumentImport } from "../components/grocery/RecipeDocumentImport";
import { EntityDocuments } from "../components/documents/EntityDocuments";
import {
  createDocumentLink,
  documentErrorMessage,
  documentsQueryKey,
  entityDocumentsQueryKey,
  listDocuments,
} from "../lib/documentsApi";
import { useDocumentsContext } from "../components/documents/useDocumentsContext";
import "./foodWeek.css";

const MEAL_TYPE_LABELS: Record<MealType, string> = {
  breakfast: "Frühstück",
  lunch: "Mittagessen",
  dinner: "Abendessen",
  snack: "Snack",
};

const WEEK_LABEL_STORAGE_KEY = "finanzplaner.lebensmittel.weekLabel";

function parseIsoDate(isoDate: string): Date {
  return new Date(`${isoDate}T00:00:00`);
}

function addDays(isoDate: string, days: number): string {
  const date = parseIsoDate(isoDate);
  date.setDate(date.getDate() + days);
  return toIsoDateString(date);
}

function isDateInWeek(date: string, weekStart: string): boolean {
  return date >= weekStart && date <= addDays(weekStart, 6);
}

const WEEKDAYS = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"];
const MEAL_TYPES = Object.keys(MEAL_TYPE_LABELS) as MealType[];

function sortMealsForWeek(meals: Meal[]): Meal[] {
  return [...meals].sort(
    (a, b) =>
      a.meal_date.localeCompare(b.meal_date) ||
      MEAL_TYPES.indexOf(a.meal_type) - MEAL_TYPES.indexOf(b.meal_type) ||
      a.dish_name.localeCompare(b.dish_name, "de"),
  );
}

function FoodField({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={`food-field ${className}`}>
      <span className="food-field__label">{label}</span>
      {children}
    </label>
  );
}

function FoodSearch({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <div className="food-search">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="10.5" cy="10.5" r="6.5" stroke="currentColor" strokeWidth="1.7" />
        <path
          d="m15.5 15.5 4.5 4.5"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
      </svg>
      <input
        type="search"
        className="form-input"
        aria-label={label}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

/** Montag der Woche, in der `isoDate` liegt (Wochenbeginn nach ISO 8601). */
function mondayOf(isoDate: string): string {
  const date = parseIsoDate(isoDate);
  const weekdayFromMonday = (date.getDay() + 6) % 7;
  date.setDate(date.getDate() - weekdayFromMonday);
  return toIsoDateString(date);
}

function mondayOfCurrentWeek(): string {
  return mondayOf(toIsoDateString(new Date()));
}

type FoodTab = "essensplan" | "einkaufsliste" | "gerichte" | "preise";

function readFoodTab(value: string | null): FoodTab {
  return value === "einkaufsliste" || value === "gerichte" || value === "preise"
    ? value
    : "essensplan";
}

function readWeekStart(value: string | null): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = parseIsoDate(value);
  if (!Number.isFinite(date.getTime()) || toIsoDateString(date) !== value) return null;
  return mondayOf(value);
}

/**
 * Kalenderwoche und zugehoeriges Wochenjahr nach ISO 8601. Massgeblich ist der
 * Donnerstag der Woche - deshalb kann der 1. Januar noch zur KW 52/53 des
 * Vorjahres gehoeren (und der 31. Dezember bereits zur KW 1 des Folgejahres).
 */
function isoWeek(isoDate: string): { week: number; year: number } {
  const thursday = parseIsoDate(isoDate);
  thursday.setDate(thursday.getDate() - ((thursday.getDay() + 6) % 7) + 3);
  const year = thursday.getFullYear();

  // Der 4. Januar liegt per Definition immer in KW 1.
  const firstThursday = new Date(year, 0, 4);
  firstThursday.setDate(firstThursday.getDate() - ((firstThursday.getDay() + 6) % 7) + 3);

  const week =
    1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * 24 * 60 * 60 * 1000));
  return { week, year };
}

/** "3. – 9. August 2026", bei Monats-/Jahreswechsel entsprechend ausgeschrieben. */
function formatWeekRange(weekStart: string): string {
  const start = parseIsoDate(weekStart);
  const end = parseIsoDate(addDays(weekStart, 6));
  const sameYear = start.getFullYear() === end.getFullYear();
  const sameMonth = sameYear && start.getMonth() === end.getMonth();

  const startLabel = sameMonth
    ? `${start.getDate()}.`
    : sameYear
      ? `${start.getDate()}. ${monthNameLong(start.getMonth())}`
      : `${start.getDate()}. ${monthNameLong(start.getMonth())} ${start.getFullYear()}`;

  return `${startLabel} – ${end.getDate()}. ${monthNameLong(end.getMonth())} ${end.getFullYear()}`;
}

function formatWeekLabel(weekStart: string, style: "date" | "week"): string {
  const { week, year } = isoWeek(weekStart);
  return style === "week" ? `Kalenderwoche ${week} · ${year}` : formatWeekRange(weekStart);
}

function readStoredWeekLabelStyle(): "date" | "week" {
  try {
    return window.localStorage.getItem(WEEK_LABEL_STORAGE_KEY) === "week" ? "week" : "date";
  } catch {
    // localStorage evtl. nicht verfuegbar - dann bleibt es bei der Datumsform.
    return "date";
  }
}

function amountDraft(value: number | null): string {
  return value == null ? "" : (value / 100).toFixed(2).replace(".", ",");
}

function handleCellKeyDown(
  event: React.KeyboardEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>,
): void {
  if (event.key === "Enter") {
    event.preventDefault();
    event.currentTarget.blur();
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.currentTarget.value = event.currentTarget.dataset.original ?? "";
    event.currentTarget.blur();
  }
}

const DISH_DATALIST_ID = "dish-catalog-options";

function findDishByName(dishes: Dish[], name: string): Dish | undefined {
  const needle = name.trim().toLowerCase();
  return needle ? dishes.find((dish) => dish.name.toLowerCase() === needle) : undefined;
}

function findDishById(dishes: Dish[], id: string | null | undefined): Dish | undefined {
  return id ? dishes.find((dish) => dish.id === id) : undefined;
}

/** Aktueller Katalogwert des verknuepften Gerichts (berechnet oder von Hand
 *  geschaetzt), hochgerechnet auf die geplanten Portionen. Im Unterschied zur
 *  "Schätzung" (ein beim Anlegen kopierter Fixwert) zieht dieser Wert bei
 *  spaeteren Preis- oder Portionsaenderungen automatisch mit. */
function liveMealCostMinor(
  dishId: string | null | undefined,
  servings: number,
  dishCatalog: Dish[],
): number | null {
  const dish = findDishById(dishCatalog, dishId);
  if (!dish) return null;
  if (dish.effective_cost_minor != null && dish.default_servings > 0) {
    return Math.round((dish.effective_cost_minor * servings) / dish.default_servings);
  }
  if (dish.cost_per_serving_minor == null) return null;
  return Math.round(dish.cost_per_serving_minor * servings);
}

/**
 * Ein blosses "Fehler" in der Statusspalte sagt nicht, was zu tun ist. Die
 * drei Faelle, die hier praktisch vorkommen, bekommen deshalb Klartext -
 * insbesondere HTTP 404 auf einer Route, die es im Code laengst gibt: dann
 * laeuft der API-Prozess auf altem Stand und muss neu gestartet werden.
 *
 * KI-Fehler (503 bzw. 409 mit {"detail": {"code", "message"}}) zeigen die
 * KI-Vorschlaege ueber AiErrorNotice: Klartext des Servers samt Aktion, bei
 * model_budget_exhausted der Weg zur Reasoning-Einstellung. Wiederholt wird
 * dabei nichts von selbst - auch nicht "ohne Denken".
 */
function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return "Fehler";
  if (error.code) return error.message;
  if (error.detail === "dish_name_already_exists") return "Name gibt es schon";
  if (error.status === 404) return "Route unbekannt — API neu starten";
  if (error.status === 403) return "Keine Schreibrechte";
  if (error.isNetworkError) return "API nicht erreichbar";
  return error.message;
}

/** "2026-08-05" -> "Mi, 5. Aug." fuer kompakte Vorschlagszeilen. */
function formatShortDate(isoDate: string): string {
  const date = parseIsoDate(isoDate);
  const weekday = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"][date.getDay()];
  return `${weekday}, ${date.getDate()}. ${monthNameShort(date.getMonth())}.`;
}

/** Anlegezeitpunkt einer Einkaufsliste, kurz: "4.8., 21:37". */
function formatCreatedAt(iso: string): string {
  const date = new Date(iso);
  return `${date.getDate()}.${date.getMonth() + 1}., ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Menge ohne unnoetige Nachkommastellen: "750.00" -> "750", "1.50" -> "1,5". */
function formatQuantity(value: string | null): string {
  if (value == null) return "";
  const asNumber = Number(value);
  if (!Number.isFinite(asNumber)) return value;
  return String(asNumber).replace(".", ",");
}

export function LebensmittelPage() {
  const { session } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  const queryClient = useQueryClient();

  const token = session?.access_token;
  const householdId = selectedHouseholdId ?? "";

  // The browser location is the single source of truth for shareable links
  // from DMS and Thea. This also handles same-page navigation and Back/Forward.
  const [searchParams, setSearchParams] = useSearchParams();
  const openDishId = searchParams.get("dish_id") || null;
  const activeTab = openDishId ? "gerichte" : readFoodTab(searchParams.get("tab"));
  const setActiveTab = (tab: FoodTab) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("tab", tab);
      if (tab !== "gerichte") next.delete("dish_id");
      return next;
    });
  };
  const setOpenDishId = (dishId: string | null) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("tab", "gerichte");
      if (dishId) next.set("dish_id", dishId);
      else next.delete("dish_id");
      return next;
    });
  };
  const selectedWeekStart = readWeekStart(searchParams.get("week_start"));
  const setSelectedWeekStart = (weekStart: string) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("week_start", weekStart);
      return next;
    });
  };
  // Einmal beim Mount bestimmt: die angezeigte "aktuelle Woche" soll sich
  // waehrend einer Sitzung nicht unter der Hand verschieben.
  const [todayWeekStart] = useState(mondayOfCurrentWeek);
  const [weekLabelStyle, setWeekLabelStyle] = useState<"date" | "week">(readStoredWeekLabelStyle);
  const [weekToEdit, setWeekToEdit] = useState<{ week: MealWeek; householdId: string } | null>(
    null,
  );
  if (weekToEdit && weekToEdit.householdId !== householdId) setWeekToEdit(null);

  const {
    data: mealWeeks,
    isLoading: areWeeksLoading,
    isError: areWeeksError,
  } = useQuery<MealWeek[]>({
    queryKey: ["meal-weeks", householdId],
    queryFn: () => listMealWeeks(token!, householdId),
    enabled: Boolean(token && householdId),
  });

  const {
    data: dishes,
    isLoading: areDishesLoading,
    isError: areDishesError,
  } = useQuery<Dish[]>({
    queryKey: ["dishes", householdId],
    queryFn: () => listDishes(token!, householdId),
    enabled: Boolean(token && householdId),
  });

  const weeks = mealWeeks ?? [];
  const dishCatalog = dishes ?? [];

  // Die Wochenauswahl haengt am Datum, nicht an einer Datensatz-ID: so laesst
  // sich auch in noch ungeplante Wochen blaettern. Beim ersten Aufruf steht
  // die laufende Woche, falls sie geplant ist, sonst die zuletzt geplante
  // (listMealWeeks liefert absteigend nach week_start).
  const fallbackWeekStart = weeks.some((week) => week.week_start === todayWeekStart)
    ? todayWeekStart
    : (weeks[0]?.week_start ?? todayWeekStart);
  const currentWeekStart = selectedWeekStart ?? fallbackWeekStart;
  const currentWeek = weeks.find((week) => week.week_start === currentWeekStart);
  const currentWeekId = currentWeek?.id ?? "";
  const { week: currentWeekNumber } = isoWeek(currentWeekStart);

  const { data: summary } = useQuery({
    queryKey: ["meal-week-summary", currentWeekId],
    queryFn: () => getMealWeekSummary(token!, householdId, currentWeekId),
    enabled: Boolean(token && householdId && currentWeekId),
  });

  const {
    data: meals,
    isLoading: areMealsLoading,
    isError: areMealsError,
  } = useQuery<Meal[]>({
    queryKey: ["meals", currentWeekId],
    queryFn: () => listMeals(token!, householdId, currentWeekId),
    enabled: Boolean(token && householdId && currentWeekId),
  });

  const {
    data: shoppingLists,
    isLoading: areShoppingListsLoading,
    isError: areShoppingListsError,
  } = useQuery<ShoppingList[]>({
    queryKey: ["shopping-lists", currentWeekId],
    queryFn: () => listShoppingLists(token!, householdId, currentWeekId),
    enabled: Boolean(token && householdId && currentWeekId),
  });

  // --- Entwurfszeile "neue Mahlzeit" ---
  // Steht vor der Wochennavigation, weil ein Wochenwechsel das vorgemerkte
  // Datum zuruecksetzt.
  const [mealDate, setMealDate] = useState("");
  const [mealType, setMealType] = useState<MealType>("dinner");
  const [dishName, setDishName] = useState("");
  const [servings, setServings] = useState("2");
  const [estimatedCostEuro, setEstimatedCostEuro] = useState("");
  const [draftCostIsManual, setDraftCostIsManual] = useState(false);
  const [mealNote, setMealNote] = useState("");
  const mealDishInputRef = useRef<HTMLInputElement>(null);
  const effectiveMealDate = mealDate || currentWeekStart;
  const draftDish = findDishByName(dishCatalog, dishName);
  const draftDateIsValid = isDateInWeek(effectiveMealDate, currentWeekStart);
  const draftCostMinor = estimatedCostEuro.trim()
    ? parseAmountToMinorUnits(estimatedCostEuro)
    : null;
  const draftCostIsValid =
    !estimatedCostEuro.trim() || (draftCostMinor != null && draftCostMinor >= 0);
  const draftServingsIsValid = Number.isInteger(Number(servings)) && Number(servings) > 0;
  const weekDates = Array.from({ length: 7 }, (_, index) => addDays(currentWeekStart, index));
  const sortedMeals = sortMealsForWeek(meals ?? []);
  const misplacedMeals = sortedMeals.filter(
    (meal) => !isDateInWeek(meal.meal_date, currentWeekStart),
  );

  // --- Wochennavigation ---
  const goToWeek = (weekStart: string) => {
    setSelectedWeekStart(weekStart);
    setMealDate("");
  };

  const toggleWeekLabelStyle = () => {
    const next = weekLabelStyle === "date" ? "week" : "date";
    setWeekLabelStyle(next);
    try {
      window.localStorage.setItem(WEEK_LABEL_STORAGE_KEY, next);
    } catch {
      // Nur eine Anzeigevorliebe - ohne Speicher bleibt sie sitzungslokal.
    }
  };

  // Budget der zeitlich naechstgelegenen bereits geplanten Woche: eine neue
  // Woche startet damit nicht bei 0 EUR, sondern beim gewohnten Wochenbudget.
  const carryOverBudgetMinor =
    weeks.find((week) => week.week_start <= currentWeekStart)?.budget_minor ??
    weeks[0]?.budget_minor ??
    0;

  const createWeekMutation = useMutation({
    mutationFn: (input: { week_start: string; budget_minor: number; note?: string }) =>
      createMealWeek(token!, householdId, input),
    onSuccess: (week) => {
      void queryClient.invalidateQueries({ queryKey: ["meal-weeks", householdId] });
      setSelectedWeekStart(week.week_start);
    },
  });

  const planCurrentWeek = () => {
    createWeekMutation.mutate({
      week_start: currentWeekStart,
      budget_minor: carryOverBudgetMinor,
    });
  };

  // --- Wochenbudget / Notiz bearbeiten ---
  const [budgetEuro, setBudgetEuro] = useState("");
  const [weekNote, setWeekNote] = useState("");
  const budgetDraftMinor = budgetEuro.trim() ? parseAmountToMinorUnits(budgetEuro) : 0;
  const budgetDraftIsValid = budgetDraftMinor != null && budgetDraftMinor >= 0;

  const openWeekPanel = () => {
    if (!currentWeek || weekToEdit) return;
    updateWeekMutation.reset();
    setBudgetEuro(amountDraft(currentWeek.budget_minor));
    setWeekNote(currentWeek.note ?? "");
    setWeekToEdit({ week: currentWeek, householdId });
  };

  const updateWeekMutation = useMutation({
    mutationFn: ({
      householdId: scopeId,
      weekId,
      ...input
    }: {
      householdId: string;
      weekId: string;
      budget_minor: number;
      note: string | null;
    }) => updateMealWeek(token!, scopeId, weekId, input),
    onSuccess: (_, { householdId: scopeId, weekId }) => {
      void queryClient.invalidateQueries({ queryKey: ["meal-weeks", scopeId] });
      void queryClient.invalidateQueries({ queryKey: ["meal-week-summary", weekId] });
      setWeekToEdit((open) =>
        open?.householdId === scopeId && open.week.id === weekId ? null : open,
      );
    },
  });

  const handleSaveWeek = (e: React.FormEvent) => {
    e.preventDefault();
    if (!weekToEdit || updateWeekMutation.isPending || !budgetDraftIsValid) return;
    updateWeekMutation.mutate({
      householdId: weekToEdit.householdId,
      weekId: weekToEdit.week.id,
      budget_minor: budgetDraftMinor ?? 0,
      note: weekNote.trim() || null,
    });
  };

  // --- Mahlzeit anlegen ---
  const createMealMutation = useMutation({
    mutationFn: (input: {
      meal_week_id: string;
      meal_date: string;
      meal_type: MealType;
      dish_name: string;
      dish_id?: string;
      servings: number;
      estimated_cost_minor?: number;
      note?: string;
    }) => createMeal(token!, householdId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["meals", currentWeekId] });
      void queryClient.invalidateQueries({ queryKey: ["meal-week-summary", currentWeekId] });
      void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
      setDishName("");
      setEstimatedCostEuro("");
      setDraftCostIsManual(false);
      setMealNote("");
    },
  });

  const deleteMealMutation = useMutation({
    mutationFn: (mealId: string) => deleteMeal(token!, householdId, mealId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["meals", currentWeekId] });
      void queryClient.invalidateQueries({ queryKey: ["meal-week-summary", currentWeekId] });
      void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
    },
  });

  const handleCreateMeal = (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (
      !currentWeekId ||
      !dishName.trim() ||
      !draftDateIsValid ||
      !draftCostIsValid ||
      !draftServingsIsValid ||
      createMealMutation.isPending
    )
      return;
    createMealMutation.mutate({
      meal_week_id: currentWeekId,
      meal_date: effectiveMealDate,
      meal_type: mealType,
      dish_name: dishName.trim(),
      dish_id: draftDish?.id,
      servings: Number(servings) || 1,
      estimated_cost_minor: draftCostMinor ?? undefined,
      note: mealNote.trim() || undefined,
    });
  };

  /** Uebernimmt Standardportionen und Kostenschaetzung aus dem Katalog in die
   *  Eingabezeile - genau der Punkt, an dem sich das einmalige Anlegen eines
   *  Gerichts auszahlt. Nur beim Wechsel auf ein anderes Kataloggericht, damit
   *  von Hand angepasste Portionen nicht bei jedem weiteren Tastendruck wieder
   *  ueberschrieben werden. */
  const applyDishToDraft = (nextName: string) => {
    setDishName(nextName);
    const nextDish = findDishByName(dishCatalog, nextName);
    if (!nextDish) {
      if (draftDish && !draftCostIsManual) setEstimatedCostEuro("");
      return;
    }
    if (nextDish.id === draftDish?.id) return;
    setServings(String(nextDish.default_servings));
    // effective_cost_minor statt estimated_cost_minor: das ist der Wert, der
    // am Gericht tatsaechlich gilt - berechnet aus den Zutatenpreisen, oder
    // die Handeingabe, falls eine gesetzt ist.
    setEstimatedCostEuro(amountDraft(nextDish.effective_cost_minor));
    setDraftCostIsManual(false);
    if (nextDish.default_meal_type) setMealType(nextDish.default_meal_type);
  };

  const planDishInCurrentWeek = (dish: Dish) => {
    if (!currentWeekId) return;
    setMealDate(currentWeekStart);
    setDishName(dish.name);
    setMealType(dish.default_meal_type ?? "dinner");
    setServings(String(dish.default_servings));
    setEstimatedCostEuro(amountDraft(dish.effective_cost_minor));
    setDraftCostIsManual(false);
    setMealNote("");
    setActiveTab("essensplan");
  };

  const updateDraftServings = (next: string) => {
    setServings(next);
    if (!draftDish || draftCostIsManual || !Number.isInteger(Number(next)) || Number(next) < 1)
      return;
    setEstimatedCostEuro(amountDraft(liveMealCostMinor(draftDish.id, Number(next), dishCatalog)));
  };

  const updateMealMutation = useMutation({
    mutationFn: (input: { mealId: string; patch: MealUpdateInput }) =>
      updateMeal(token!, householdId, input.mealId, input.patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["meals", currentWeekId] });
      void queryClient.invalidateQueries({ queryKey: ["meal-week-summary", currentWeekId] });
      void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
    },
  });

  const commitMealField = (meal: Meal, field: keyof MealUpdateInput, rawValue: string) => {
    if (field === "meal_date" && !isDateInWeek(rawValue, currentWeekStart)) return;
    // Der Gerichtname zieht die Katalogverknuepfung mit: passt der neue Name
    // auf einen Katalogeintrag, wird verknuepft, sonst geloest. Portionen und
    // Schaetzung der bereits geplanten Mahlzeit bleiben unangetastet - sie
    // koennen bewusst vom Katalogstandard abweichen.
    if (field === "dish_name") {
      const name = rawValue.trim();
      if (!name) return;
      const nextDishId = findDishByName(dishCatalog, name)?.id ?? null;
      const patch: MealUpdateInput = {};
      if (name !== meal.dish_name) patch.dish_name = name;
      if (nextDishId !== (meal.dish_id ?? null)) patch.dish_id = nextDishId;
      if (Object.keys(patch).length === 0) return;
      updateMealMutation.mutate({ mealId: meal.id, patch });
      return;
    }

    let value: string | number | null = rawValue;
    if (field === "estimated_cost_minor") {
      value = rawValue.trim() ? parseAmountToMinorUnits(rawValue) : null;
      if (rawValue.trim() && value == null) return;
    } else if (field === "servings") {
      value = Math.max(1, Number(rawValue) || 1);
    } else if (field === "note") {
      value = rawValue.trim() || null;
    }

    const previous = meal[field as keyof Meal];
    if (value === previous || (value == null && previous == null)) return;
    updateMealMutation.mutate({ mealId: meal.id, patch: { [field]: value } });
  };

  // --- Gerichte-Katalog ---
  const createDishMutation = useMutation({
    mutationFn: (input: {
      name: string;
      default_meal_type?: MealType;
      default_servings?: number;
      estimated_cost_minor?: number;
      category?: string;
      note?: string;
    }) => createDish(token!, householdId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
    },
  });

  /** Hebt eine spontan geplante Mahlzeit in den Katalog - beim naechsten Mal
   *  steht sie als Vorlage bereit. Existiert der Name dort schon, wird die
   *  Mahlzeit nur noch mit dem vorhandenen Eintrag verknuepft. */
  const rememberMealAsDish = (meal: Meal) => {
    const existing = findDishByName(dishCatalog, meal.dish_name);
    if (existing) {
      updateMealMutation.mutate({ mealId: meal.id, patch: { dish_id: existing.id } });
      return;
    }
    createDishMutation.mutate(
      {
        name: meal.dish_name,
        default_meal_type: meal.meal_type,
        default_servings: meal.servings,
        estimated_cost_minor: meal.estimated_cost_minor ?? undefined,
      },
      {
        onSuccess: (dish) => {
          updateMealMutation.mutate({ mealId: meal.id, patch: { dish_id: dish.id } });
        },
      },
    );
  };

  const updateDishMutation = useMutation({
    mutationFn: (input: { dishId: string; patch: DishUpdateInput }) =>
      updateDish(token!, householdId, input.dishId, input.patch),
    onSuccess: (_, { patch }) => {
      void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
      if (patch.name !== undefined)
        void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
    },
  });

  const deleteDishMutation = useMutation({
    mutationFn: (dishId: string) => deleteDish(token!, householdId, dishId),
    onSuccess: (_, dishId) => {
      void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["meals", currentWeekId] });
      void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
      // Removing a dish only removes its link, not the DMS source.
      if (openDishId === dishId) setOpenDishId(null);
    },
  });

  const commitDishField = (dish: Dish, field: keyof DishUpdateInput, rawValue: string) => {
    let value: string | number | null;
    if (field === "estimated_cost_minor") {
      value = rawValue.trim() ? parseAmountToMinorUnits(rawValue) : null;
      if (rawValue.trim() && value == null) return;
    } else if (field === "default_servings") {
      value = Math.max(1, Number(rawValue) || 1);
    } else if (field === "name") {
      value = rawValue.trim();
      if (!value) return;
    } else {
      value = rawValue.trim() || null;
    }

    const previous = dish[field as keyof Dish];
    if (value === previous || (value == null && previous == null)) return;
    updateDishMutation.mutate({ dishId: dish.id, patch: { [field]: value } });
  };

  // --- Einkaufsliste anlegen ---
  const [storeName, setStoreName] = useState("");
  const [showNewShoppingList, setShowNewShoppingList] = useState(false);
  const createShoppingListMutation = useMutation({
    mutationFn: (input: { meal_week_id: string; store?: string }) =>
      createShoppingList(token!, householdId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["shopping-lists", currentWeekId] });
      setStoreName("");
      setShowNewShoppingList(false);
    },
  });

  const weekIsPlanned = Boolean(currentWeek);
  const isWeeklyView = activeTab === "essensplan" || activeTab === "einkaufsliste";
  const currentWeekHasBudget = (summary?.budget_minor ?? currentWeek?.budget_minor ?? 0) > 0;
  const renderMealRow = (meal: Meal) => (
    <MealPlanRow
      key={meal.id}
      meal={meal}
      weekStart={currentWeekStart}
      catalog={dishCatalog}
      saving={updateMealMutation.isPending && updateMealMutation.variables?.mealId === meal.id}
      error={updateMealMutation.isError && updateMealMutation.variables?.mealId === meal.id}
      onCommit={commitMealField}
      onRemember={rememberMealAsDish}
      onDelete={(mealId) => deleteMealMutation.mutate(mealId)}
    />
  );

  const unplannedWeekNotice =
    areWeeksLoading || !token || !householdId ? (
      <p className="food-list-message" role="status">
        Wochen werden geladen …
      </p>
    ) : areWeeksError ? (
      <p className="food-list-message food-field-error" role="alert">
        Wochen konnten nicht geladen werden.
      </p>
    ) : (
      <div className="card" style={{ textAlign: "center", padding: "var(--space-6)" }}>
        <h2 className="card-heading">{formatWeekRange(currentWeekStart)} ist noch nicht geplant</h2>
        <p className="card-body">
          Mit einem Klick anlegen — das Wochenbudget wird aus der letzten geplanten Woche übernommen
          {carryOverBudgetMinor > 0 && ` (${formatMinorUnitsAsEuro(carryOverBudgetMinor)})`}.
        </p>
        <button
          type="button"
          className="btn-primary"
          onClick={planCurrentWeek}
          disabled={createWeekMutation.isPending}
        >
          {createWeekMutation.isPending ? "Wird angelegt …" : "Diese Woche planen"}
        </button>
        {createWeekMutation.isError && (
          <p role="alert" className="food-field-error">
            {describeError(createWeekMutation.error)}
          </p>
        )}
      </div>
    );

  return (
    <section className="page food-page">
      <header className="food-page-header">
        <div>
          <h1 className="page-heading">Lebensmittel</h1>
          <p className="food-section-hint">Planen, einkaufen und Ausgaben im Blick behalten.</p>
        </div>
      </header>

      <div
        className="direction-toggle food-week-tabs"
        role="group"
        aria-label="Lebensmittelansicht"
      >
        <button
          type="button"
          className={`direction-btn ${activeTab === "essensplan" ? "direction-btn--active" : ""}`}
          onClick={() => setActiveTab("essensplan")}
          aria-pressed={activeTab === "essensplan"}
        >
          Essensplan <span className="food-tab-count">({meals?.length ?? 0})</span>
        </button>
        <button
          type="button"
          className={`direction-btn ${activeTab === "einkaufsliste" ? "direction-btn--active" : ""}`}
          onClick={() => setActiveTab("einkaufsliste")}
          aria-pressed={activeTab === "einkaufsliste"}
        >
          Einkaufsliste <span className="food-tab-count">({shoppingLists?.length ?? 0})</span>
        </button>
        <button
          type="button"
          className={`direction-btn ${activeTab === "gerichte" ? "direction-btn--active" : ""}`}
          onClick={() => setActiveTab("gerichte")}
          aria-pressed={activeTab === "gerichte"}
        >
          Gerichte <span className="food-tab-count">({dishCatalog.length})</span>
        </button>
        <button
          type="button"
          className={`direction-btn ${activeTab === "preise" ? "direction-btn--active" : ""}`}
          onClick={() => setActiveTab("preise")}
          aria-pressed={activeTab === "preise"}
        >
          Preise
        </button>
      </div>

      {/* Wochennavigation: fortlaufend vor und zurueck, unabhaengig davon, ob
          die Zielwoche schon angelegt ist. */}
      {activeTab !== "preise" && (
        <div className="food-week-bar">
          <div className="week-nav food-week-nav">
            <button
              type="button"
              className="week-nav__arrow"
              aria-label="Vorherige Woche"
              onClick={() => goToWeek(addDays(currentWeekStart, -7))}
            >
              ‹
            </button>

            <div className="week-nav__label">
              <strong className="week-nav__title">
                {formatWeekLabel(currentWeekStart, weekLabelStyle)}
              </strong>
              <button
                type="button"
                className="week-nav__kw"
                onClick={toggleWeekLabelStyle}
                title="Anzeige umschalten: Datum oder Kalenderwoche"
                aria-label={`Kalenderwoche ${currentWeekNumber} — Anzeige umschalten`}
              >
                KW {currentWeekNumber}
              </button>
            </div>

            <button
              type="button"
              className="week-nav__arrow"
              aria-label="Nächste Woche"
              onClick={() => goToWeek(addDays(currentWeekStart, 7))}
            >
              ›
            </button>
          </div>
          <span className="food-week-context">
            {!weekIsPlanned
              ? "Noch nicht geplant"
              : currentWeekStart === todayWeekStart
                ? "Aktuelle Woche"
                : "Geplante Woche"}
          </span>
          <div className="week-nav__tools">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => goToWeek(todayWeekStart)}
              disabled={currentWeekStart === todayWeekStart}
            >
              Diese Woche
            </button>
            {weeks.length > 0 && (
              <select
                className="form-input week-nav__select"
                aria-label="Geplante Woche auswählen"
                value=""
                onChange={(e) => {
                  if (e.target.value) goToWeek(e.target.value);
                }}
              >
                <option value="">Andere Woche …</option>
                {weeks.map((week) => (
                  <option key={week.id} value={week.week_start}>
                    KW {isoWeek(week.week_start).week} · {formatWeekRange(week.week_start)}
                  </option>
                ))}
              </select>
            )}
            {isWeeklyView && (
              <button
                type="button"
                className="btn-secondary"
                onClick={openWeekPanel}
                aria-haspopup="dialog"
                aria-expanded={Boolean(weekToEdit)}
                disabled={!weekIsPlanned || updateWeekMutation.isPending}
              >
                Budget & Notiz
              </button>
            )}
          </div>
        </div>
      )}

      {isWeeklyView && summary && (
        <section className="food-week-summary" aria-label="Wochenkosten und Budget">
          <div className="food-week-summary__budget">
            <div className="food-week-figure">
              <span>Wochenbudget</span>
              {currentWeekHasBudget ? (
                <strong>{formatMinorUnitsAsEuro(summary.budget_minor)}</strong>
              ) : (
                <button type="button" className="food-text-button" onClick={openWeekPanel}>
                  Budget festlegen
                </button>
              )}
            </div>
            {currentWeekHasBudget && (
              <progress
                className={`food-progress ${summary.remaining_vs_budget_minor < 0 ? "food-progress--over" : ""}`}
                max={summary.budget_minor}
                value={Math.min(summary.budget_minor, Math.max(0, summary.actual_minor))}
                aria-label="Bereits ausgegebener Anteil des Wochenbudgets"
              />
            )}
          </div>
          <div className="food-week-figure">
            <span title="Anteilige Kosten der geplanten Mahlzeiten">Essensplan · geschätzt</span>
            <strong>{formatMinorUnitsAsEuro(summary.meals_estimated_minor)}</strong>
          </div>
          <div className="food-week-figure">
            <span title="Geplante Kosten der Einkaufsliste; ganze Packungen können mehr kosten als die Rezeptmenge">
              Einkauf · geplant
            </span>
            <strong>{formatMinorUnitsAsEuro(summary.items_planned_minor)}</strong>
          </div>
          <div className="food-week-figure">
            <span>Ausgegeben · Buchungen</span>
            <strong>{formatMinorUnitsAsEuro(summary.actual_minor)}</strong>
          </div>
          <div className="food-week-figure food-week-figure--remaining">
            <span>Rest zum Wochenbudget</span>
            <strong
              className={
                currentWeekHasBudget
                  ? summary.remaining_vs_budget_minor < 0
                    ? "transaction-amount--negative"
                    : "transaction-amount--positive"
                  : ""
              }
            >
              {currentWeekHasBudget
                ? formatMinorUnitsAsEuro(summary.remaining_vs_budget_minor)
                : "—"}
            </strong>
          </div>
          {currentWeekHasBudget && summary.items_planned_minor > summary.budget_minor && (
            <p className="food-week-note food-field-error">
              Der geplante Einkauf liegt{" "}
              {formatMinorUnitsAsEuro(summary.items_planned_minor - summary.budget_minor)} über dem
              Wochenbudget.
            </p>
          )}
          {currentWeek?.note && (
            <p className="food-week-note">
              <strong>Notiz:</strong> {currentWeek.note}
            </p>
          )}
        </section>
      )}

      {/* Vorschlagsliste fuer alle Gericht-Eingabefelder: freie Eingabe bleibt
          moeglich, Katalogeintraege stehen als Vorschlag bereit. */}
      <datalist id={DISH_DATALIST_ID}>
        {dishCatalog.map((dish) => (
          <option key={dish.id} value={dish.name} />
        ))}
      </datalist>

      {activeTab === "essensplan" &&
        (!weekIsPlanned ? (
          unplannedWeekNotice
        ) : (
          <section className="food-plan" aria-labelledby="meal-ledger-title">
            <div className="food-section-toolbar">
              <div>
                <h2 id="meal-ledger-title" className="food-section-title">
                  Wochenplan
                </h2>
                <p className="food-section-hint">
                  {
                    new Set(
                      sortedMeals
                        .filter((meal) => isDateInWeek(meal.meal_date, currentWeekStart))
                        .map((meal) => meal.meal_date),
                    ).size
                  }{" "}
                  von 7 Tagen geplant
                  {" · "}Plane Mahlzeiten ein und übernimm die Zutaten anschließend in den Einkauf.
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setActiveTab("einkaufsliste")}
              >
                Zur Einkaufsliste
              </button>
            </div>

            {misplacedMeals.length > 0 && (
              <details className="food-misplaced" key={`misplaced-${currentWeekId}`}>
                <summary>
                  <strong>
                    {misplacedMeals.length}{" "}
                    {misplacedMeals.length === 1 ? "Mahlzeit liegt" : "Mahlzeiten liegen"} außerhalb
                    dieser Woche
                  </strong>
                  <span>Datum prüfen</span>
                </summary>
                <p className="food-section-hint">
                  Diese Einträge gehören zur gespeicherten Woche, haben aber ein anderes Datum.
                  Passe das Datum an, damit sie im Wochenplan an der richtigen Stelle erscheinen.
                </p>
                {misplacedMeals.map(renderMealRow)}
              </details>
            )}

            <form className="food-create-panel" onSubmit={handleCreateMeal}>
              <div className="food-create-panel__head">
                <div>
                  <h3>Mahlzeit hinzufügen</h3>
                  <span className="food-section-hint">
                    {draftDish
                      ? "Portionen und Schätzung aus dem Katalog übernommen."
                      : "Gericht auswählen oder einen eigenen Namen eingeben."}
                  </span>
                </div>
              </div>
              <div className="food-create-grid food-create-grid--meal">
                <FoodField label="Tag">
                  <input
                    type="date"
                    className="form-input"
                    aria-label="Neue Mahlzeit: Datum"
                    min={currentWeekStart}
                    max={addDays(currentWeekStart, 6)}
                    value={effectiveMealDate}
                    onChange={(e) => setMealDate(e.target.value)}
                    required
                  />
                </FoodField>
                <FoodField label="Mahlzeit">
                  <select
                    className="form-input"
                    aria-label="Neue Mahlzeit: Mahlzeit"
                    value={mealType}
                    onChange={(e) => setMealType(e.target.value as MealType)}
                  >
                    {MEAL_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {MEAL_TYPE_LABELS[type]}
                      </option>
                    ))}
                  </select>
                </FoodField>
                <FoodField label="Gericht" className="food-field--wide">
                  <input
                    ref={mealDishInputRef}
                    list={DISH_DATALIST_ID}
                    className="form-input"
                    aria-label="Neue Mahlzeit: Gericht"
                    value={dishName}
                    placeholder="Gericht auswählen oder eingeben"
                    onChange={(e) => applyDishToDraft(e.target.value)}
                    required
                  />
                </FoodField>
                <FoodField label="Portionen">
                  <input
                    type="number"
                    min={1}
                    className="form-input form-input--mono"
                    aria-label="Neue Mahlzeit: Portionen"
                    value={servings}
                    onChange={(e) => updateDraftServings(e.target.value)}
                    required
                  />
                </FoodField>
                <FoodField label="Schätzung (€)">
                  <input
                    inputMode="decimal"
                    className="form-input form-input--mono"
                    aria-label="Neue Mahlzeit: Geschätzte Kosten"
                    value={estimatedCostEuro}
                    placeholder="optional"
                    onChange={(e) => {
                      setEstimatedCostEuro(e.target.value);
                      setDraftCostIsManual(true);
                    }}
                  />
                </FoodField>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={
                    !dishName.trim() ||
                    !draftDateIsValid ||
                    !draftCostIsValid ||
                    !draftServingsIsValid ||
                    createMealMutation.isPending
                  }
                >
                  {createMealMutation.isPending ? "Wird angelegt …" : "+ Hinzufügen"}
                </button>
              </div>
              <div className="food-create-panel__foot">
                <FoodField label="Notiz (optional)" className="food-field--wide">
                  <input
                    className="form-input"
                    aria-label="Neue Mahlzeit: Notiz"
                    value={mealNote}
                    placeholder="z. B. Reste einplanen"
                    onChange={(e) => setMealNote(e.target.value)}
                  />
                </FoodField>
                <span className="food-section-hint" aria-label="Neue Mahlzeit: Berechnete Kosten">
                  {draftDish && (
                    <>
                      Katalogwert für {Number(servings) || 1} Portion(en):{" "}
                      <strong>
                        {liveMealCostMinor(draftDish.id, Number(servings) || 1, dishCatalog) == null
                          ? "nicht verfügbar"
                          : formatMinorUnitsAsEuro(
                              liveMealCostMinor(draftDish.id, Number(servings) || 1, dishCatalog)!,
                            )}
                      </strong>
                      {draftDish.unpriced_ingredients > 0 &&
                        draftDish.estimated_cost_minor == null &&
                        " · teilweise bepreist"}
                    </>
                  )}
                </span>
                {!draftDateIsValid && (
                  <span className="food-field-error" role="alert">
                    Wähle ein Datum innerhalb dieser Woche.
                  </span>
                )}
                {!draftCostIsValid && (
                  <span className="food-field-error" role="alert">
                    Bitte einen gültigen Kostenbetrag eingeben.
                  </span>
                )}
                {createMealMutation.isError && (
                  <span className="food-field-error" role="alert">
                    {describeError(createMealMutation.error)}
                  </span>
                )}
              </div>
            </form>

            <WeekPlanAssistant
              key={currentWeekId}
              mealWeekId={currentWeekId}
              weekLabel={formatWeekRange(currentWeekStart)}
              dishCount={dishCatalog.length}
              token={token!}
              householdId={householdId}
            />

            {areMealsLoading && (
              <p className="food-list-message" role="status">
                Essensplan wird geladen …
              </p>
            )}
            {areMealsError && (
              <p className="food-list-message food-field-error" role="alert">
                Essensplan konnte nicht geladen werden.
              </p>
            )}

            {!areMealsLoading && !areMealsError && (
              <div className="food-plan-days">
                {weekDates.map((date, index) => {
                  const dayMeals = sortedMeals.filter((meal) => meal.meal_date === date);
                  return (
                    <section
                      key={date}
                      className={`food-day ${date === toIsoDateString(new Date()) ? "food-day--today" : ""}`}
                      aria-label={`${WEEKDAYS[index]}, ${formatShortDate(date)}`}
                    >
                      <div className="food-day__heading">
                        <div>
                          <h3>{WEEKDAYS[index]}</h3>
                          <span>
                            {parseIsoDate(date).getDate()}.{" "}
                            {monthNameShort(parseIsoDate(date).getMonth())}.
                            {date === toIsoDateString(new Date()) && " · Heute"}
                          </span>
                        </div>
                        <span className="food-day__count">
                          {dayMeals.length
                            ? `${dayMeals.length} ${dayMeals.length === 1 ? "Mahlzeit" : "Mahlzeiten"}`
                            : "Noch frei"}
                        </span>
                        <button
                          type="button"
                          className="food-row-button food-day__add"
                          aria-label={`Mahlzeit am ${WEEKDAYS[index]} hinzufügen`}
                          onClick={() => {
                            setMealDate(date);
                            mealDishInputRef.current?.focus();
                          }}
                        >
                          + Mahlzeit
                        </button>
                      </div>
                      {dayMeals.length > 0 && (
                        <div className="food-day__meals">{dayMeals.map(renderMealRow)}</div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}

            <p className="food-section-hint food-edit-hint">
              Änderungen an Einträgen werden beim Verlassen des Feldes gespeichert. Esc verwirft die
              Eingabe.
            </p>
          </section>
        ))}

      {activeTab === "gerichte" && (
        <DishCatalog
          key={householdId}
          dishes={dishCatalog}
          isLoading={areDishesLoading}
          isError={areDishesError}
          isWeekPlanned={weekIsPlanned}
          weekLabel={formatWeekRange(currentWeekStart)}
          token={token!}
          householdId={householdId}
          openDishId={openDishId}
          setOpenDishId={setOpenDishId}
          canImportRecipe={
            selectedHousehold?.role === "owner" || selectedHousehold?.role === "editor"
          }
          onCreate={(input, onSuccess) => createDishMutation.mutate(input, { onSuccess })}
          createState={{
            isPending: createDishMutation.isPending,
            isError: createDishMutation.isError,
            error: createDishMutation.error,
          }}
          onCommitField={commitDishField}
          updateState={{
            pendingId: updateDishMutation.isPending
              ? (updateDishMutation.variables?.dishId ?? null)
              : null,
            errorId: updateDishMutation.isError
              ? (updateDishMutation.variables?.dishId ?? null)
              : null,
          }}
          onDelete={(dishId) => deleteDishMutation.mutate(dishId)}
          onPlan={planDishInCurrentWeek}
        />
      )}

      {activeTab === "preise" && <IngredientPriceList token={token!} householdId={householdId} />}

      {activeTab === "einkaufsliste" &&
        (!weekIsPlanned ? (
          unplannedWeekNotice
        ) : (
          <section aria-labelledby="food-shopping-title">
            <div className="food-section-toolbar">
              <div>
                <h2 id="food-shopping-title" className="food-section-title">
                  Einkaufslisten
                </h2>
                <p className="food-section-hint">
                  Zutaten aus dem Wochenplan übernehmen oder eigene Artikel hinzufügen.
                </p>
              </div>
              {Boolean(shoppingLists?.length) && (
                <button
                  type="button"
                  className="btn-primary"
                  aria-expanded={showNewShoppingList}
                  onClick={() => setShowNewShoppingList(!showNewShoppingList)}
                >
                  {showNewShoppingList ? "Schließen" : "+ Neue Liste"}
                </button>
              )}
            </div>

            {areShoppingListsLoading && (
              <p className="food-list-message" role="status">
                Einkaufslisten werden geladen …
              </p>
            )}
            {areShoppingListsError && (
              <p className="food-list-message food-field-error" role="alert">
                Einkaufslisten konnten nicht geladen werden.
              </p>
            )}
            {!areShoppingListsLoading &&
              !areShoppingListsError &&
              (showNewShoppingList || (shoppingLists?.length ?? 0) === 0) && (
                <form
                  className="food-create-panel food-list-create"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!currentWeekId || createShoppingListMutation.isPending) return;
                    createShoppingListMutation.mutate({
                      meal_week_id: currentWeekId,
                      store: storeName.trim() || undefined,
                    });
                  }}
                >
                  <div>
                    <h3>Neue Einkaufsliste</h3>
                    <span className="food-section-hint">Optional nach Laden benennen.</span>
                  </div>
                  <FoodField label="Laden (optional)" className="food-field--wide">
                    <input
                      type="text"
                      className="form-input"
                      value={storeName}
                      onChange={(e) => setStoreName(e.target.value)}
                      placeholder="z. B. Lidl oder Rewe"
                    />
                  </FoodField>
                  <button
                    className="btn-primary"
                    type="submit"
                    disabled={createShoppingListMutation.isPending}
                  >
                    {createShoppingListMutation.isPending ? "Wird angelegt …" : "Liste anlegen"}
                  </button>
                  {createShoppingListMutation.isError && (
                    <span role="alert" className="food-field-error">
                      {describeError(createShoppingListMutation.error)}
                    </span>
                  )}
                </form>
              )}

            {misplacedMeals.length > 0 && (
              <p className="food-shopping-date-warning">
                {misplacedMeals.length}{" "}
                {misplacedMeals.length === 1 ? "Mahlzeit hat" : "Mahlzeiten haben"} ein Datum
                außerhalb der gewählten Woche. Prüfe vor dem Übernehmen deren Zuordnung im{" "}
                <button
                  type="button"
                  className="food-text-button"
                  onClick={() => setActiveTab("essensplan")}
                >
                  Essensplan
                </button>
                .
              </p>
            )}

            {shoppingLists?.map((list) => (
              <ShoppingListCard
                key={list.id}
                list={list}
                meals={sortedMeals}
                weekStart={currentWeekStart}
                token={token!}
                householdId={householdId}
                currentWeekId={currentWeekId}
                onOpenPrices={() => setActiveTab("preise")}
              />
            ))}

            <p className="food-section-hint food-shopping-price-note">
              Fehlende Einkaufspreise kannst du in{" "}
              <button
                type="button"
                className="food-text-button"
                onClick={() => setActiveTab("preise")}
              >
                Preise
              </button>{" "}
              pflegen. Preise werden nicht aus dem Internet abgerufen.
            </p>
          </section>
        ))}

      {weekToEdit?.householdId === householdId && (
        <DetailPanel
          title={`Woche ${formatWeekRange(weekToEdit.week.week_start)}`}
          onClose={() => setWeekToEdit(null)}
        >
          <form
            onSubmit={handleSaveWeek}
            style={{ display: "flex", flexDirection: "column", gap: "var(--space-4)" }}
          >
            <div className="form-field">
              <label className="form-label" htmlFor="week-budget">
                Wochenbudget (€)
              </label>
              <input
                id="week-budget"
                type="text"
                inputMode="decimal"
                className="form-input form-input--mono"
                value={budgetEuro}
                onChange={(e) => setBudgetEuro(e.target.value)}
                placeholder="100,00"
              />
              <span className="form-hint">0 oder leer = kein festgelegtes Wochenbudget.</span>
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="week-note">
                Notiz
              </label>
              <input
                id="week-note"
                type="text"
                className="form-input"
                value={weekNote}
                onChange={(e) => setWeekNote(e.target.value)}
              />
            </div>
            {updateWeekMutation.isError && (
              <p role="alert" className="status-error">
                Woche konnte nicht gespeichert werden.
              </p>
            )}
            {!budgetDraftIsValid && (
              <p className="status-error" role="alert">
                Bitte einen gültigen, nicht negativen Betrag eingeben.
              </p>
            )}
            <div className="modal-actions">
              <button type="button" className="btn-secondary" onClick={() => setWeekToEdit(null)}>
                Abbrechen
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={updateWeekMutation.isPending || !budgetDraftIsValid}
              >
                {updateWeekMutation.isPending ? "Speichert …" : "Speichern"}
              </button>
            </div>
          </form>
        </DetailPanel>
      )}
    </section>
  );
}

function MealPlanRow({
  meal,
  weekStart,
  catalog,
  saving,
  error,
  onCommit,
  onRemember,
  onDelete,
}: {
  meal: Meal;
  weekStart: string;
  catalog: Dish[];
  saving: boolean;
  error: boolean;
  onCommit: (meal: Meal, field: keyof MealUpdateInput, rawValue: string) => void;
  onRemember: (meal: Meal) => void;
  onDelete: (mealId: string) => void;
}) {
  const misplaced = !isDateInWeek(meal.meal_date, weekStart);
  const [detailsOpen, setDetailsOpen] = useState(misplaced);
  const [dateError, setDateError] = useState(false);
  const dish = findDishById(catalog, meal.dish_id);
  const cost = liveMealCostMinor(meal.dish_id, meal.servings, catalog);
  const hasPartialCost = Boolean(
    dish && dish.estimated_cost_minor == null && dish.unpriced_ingredients > 0,
  );
  const fieldProps = (original: string) => ({
    "data-original": original,
    onKeyDown: handleCellKeyDown,
  });

  return (
    <div className="food-meal-row">
      <div className="food-meal-row__main">
        <FoodField label="Mahlzeit">
          <select
            className="food-cell-input"
            aria-label={`${meal.dish_name}: Mahlzeit`}
            defaultValue={meal.meal_type}
            onBlur={(e) => onCommit(meal, "meal_type", e.currentTarget.value)}
            {...fieldProps(meal.meal_type)}
          >
            {MEAL_TYPES.map((type) => (
              <option key={type} value={type}>
                {MEAL_TYPE_LABELS[type]}
              </option>
            ))}
          </select>
        </FoodField>
        <FoodField label={meal.dish_id ? "Gericht · aus Katalog" : "Gericht"}>
          <input
            list={DISH_DATALIST_ID}
            className="food-cell-input food-cell-input--strong"
            aria-label={`${meal.dish_name}: Gericht`}
            title={meal.dish_name}
            defaultValue={meal.dish_name}
            onBlur={(e) => onCommit(meal, "dish_name", e.currentTarget.value)}
            {...fieldProps(meal.dish_name)}
          />
          {!detailsOpen && meal.note && (
            <span className="food-row-note" title={meal.note}>
              {meal.note}
            </span>
          )}
        </FoodField>
        <FoodField label="Portionen">
          <input
            type="number"
            min={1}
            className="food-cell-input food-cell-input--mono"
            aria-label={`${meal.dish_name}: Portionen`}
            defaultValue={meal.servings}
            onBlur={(e) => onCommit(meal, "servings", e.currentTarget.value)}
            {...fieldProps(String(meal.servings))}
          />
        </FoodField>
        <FoodField label="Schätzung (€)">
          <input
            inputMode="decimal"
            className="food-cell-input food-cell-input--mono"
            aria-label={`${meal.dish_name}: Geschätzte Kosten`}
            defaultValue={amountDraft(meal.estimated_cost_minor)}
            placeholder="—"
            onBlur={(e) => onCommit(meal, "estimated_cost_minor", e.currentTarget.value)}
            {...fieldProps(amountDraft(meal.estimated_cost_minor))}
          />
        </FoodField>
        <div className="food-meal-row__cost" aria-label={`${meal.dish_name}: Berechnete Kosten`}>
          <span className="food-field__label">Aktueller Katalogwert</span>
          <strong>
            {cost == null ? "—" : `${hasPartialCost ? "ab " : ""}${formatMinorUnitsAsEuro(cost)}`}
          </strong>
          {hasPartialCost && <small>Preise fehlen</small>}
        </div>
        <button
          type="button"
          className="food-row-button food-row-detail-button"
          aria-expanded={detailsOpen}
          aria-label={`Details zu ${meal.dish_name}`}
          onClick={() => setDetailsOpen(!detailsOpen)}
        >
          {detailsOpen ? "Weniger" : "Details"}
        </button>
      </div>
      {(saving || error) && (
        <p role="status" className={error ? "food-field-error" : "food-section-hint"}>
          {saving ? "Speichert …" : "Änderung konnte nicht gespeichert werden."}
        </p>
      )}
      {detailsOpen && (
        <div className="food-row-details food-meal-row__details">
          <FoodField label="Datum">
            <input
              type="date"
              min={weekStart}
              max={addDays(weekStart, 6)}
              className="form-input"
              aria-label={`${meal.dish_name}: Datum`}
              defaultValue={meal.meal_date}
              {...fieldProps(meal.meal_date)}
              onBlur={(e) => {
                const value = e.currentTarget.value;
                const valid = isDateInWeek(value, weekStart);
                setDateError(!valid);
                if (valid) onCommit(meal, "meal_date", value);
                else e.currentTarget.value = meal.meal_date;
              }}
            />
          </FoodField>
          <FoodField label="Notiz" className="food-field--wide">
            <input
              className="form-input"
              aria-label={`${meal.dish_name}: Notiz`}
              defaultValue={meal.note ?? ""}
              placeholder="Optional"
              onBlur={(e) => onCommit(meal, "note", e.currentTarget.value)}
              {...fieldProps(meal.note ?? "")}
            />
          </FoodField>
          {!meal.dish_id && (
            <button
              type="button"
              className="btn-secondary"
              aria-label={`${meal.dish_name} als Gericht merken`}
              onClick={() => onRemember(meal)}
            >
              Als Gericht merken
            </button>
          )}
          <button
            type="button"
            className="food-delete-button"
            aria-label={`${meal.dish_name} löschen`}
            onClick={() => onDelete(meal.id)}
          >
            Löschen
          </button>
          {dateError && (
            <span className="food-field-error" role="alert">
              Datum muss in der gewählten Woche liegen.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

interface DishCatalogProps {
  dishes: Dish[];
  isLoading: boolean;
  isError: boolean;
  isWeekPlanned: boolean;
  weekLabel: string;
  token: string;
  householdId: string;
  canImportRecipe: boolean;
  openDishId: string | null;
  setOpenDishId: (id: string | null) => void;
  onCreate: (
    input: {
      name: string;
      default_meal_type?: MealType;
      default_servings?: number;
      estimated_cost_minor?: number;
      category?: string;
    },
    onSuccess: () => void,
  ) => void;
  createState: { isPending: boolean; isError: boolean; error: unknown };
  onCommitField: (dish: Dish, field: keyof DishUpdateInput, rawValue: string) => void;
  updateState: { pendingId: string | null; errorId: string | null };
  onDelete: (dishId: string) => void;
  onPlan: (dish: Dish) => void;
}

/**
 * Der Gerichte-Katalog: einmal angelegt, in jeder Woche wiederverwendbar.
 * Bewusst haushaltsweit und wochenunabhaengig - er ist die Vorlage, aus der
 * der Wochenplan schoepft, nicht Teil einer einzelnen Woche.
 */
function DishCatalog({
  dishes,
  isLoading,
  isError,
  isWeekPlanned,
  weekLabel,
  token,
  householdId,
  canImportRecipe,
  openDishId,
  setOpenDishId,
  onCreate,
  createState,
  onCommitField,
  updateState,
  onDelete,
  onPlan,
}: DishCatalogProps) {
  const [name, setName] = useState("");
  const [defaultMealType, setDefaultMealType] = useState<MealType>("dinner");
  const [defaultServings, setDefaultServings] = useState("2");
  const [costEuro, setCostEuro] = useState("");
  const [category, setCategory] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [showRecipeImport, setShowRecipeImport] = useState(false);
  const [dishSearch, setDishSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [dishSort, setDishSort] = useState<"name" | "usage" | "price">("name");

  const categories = Array.from(
    new Set(dishes.flatMap((dish) => (dish.category ? [dish.category] : []))),
  ).sort((a, b) => a.localeCompare(b, "de"));
  const searchNeedle = dishSearch.trim().toLocaleLowerCase("de");
  const scrollOpenDish = useCallback((node: HTMLDivElement | null) => {
    node?.scrollIntoView?.({ block: "nearest" });
  }, []);
  const matchingDishes = dishes
    .filter(
      (dish) =>
        dish.id === openDishId ||
        ((!categoryFilter || dish.category === categoryFilter) &&
          (!searchNeedle ||
            [
              dish.name,
              dish.category,
              dish.default_meal_type ? MEAL_TYPE_LABELS[dish.default_meal_type] : null,
            ].some((value) => value?.toLocaleLowerCase("de").includes(searchNeedle)))),
    )
    .sort((a, b) => {
      if (dishSort === "usage" && a.usage_count !== b.usage_count)
        return b.usage_count - a.usage_count;
      if (dishSort === "price") {
        const comparable = (dish: Dish) =>
          dish.cost_per_serving_minor != null &&
          (dish.estimated_cost_minor != null || dish.unpriced_ingredients === 0)
            ? dish.cost_per_serving_minor
            : Number.POSITIVE_INFINITY;
        const aCost = comparable(a);
        const bCost = comparable(b);
        if (aCost !== bCost) return aCost - bCost;
      }
      return a.name.localeCompare(b.name, "de");
    });

  const duplicateName = Boolean(findDishByName(dishes, name));
  const dishDraftCost = costEuro.trim() ? parseAmountToMinorUnits(costEuro) : null;
  const dishDraftCostIsValid = !costEuro.trim() || (dishDraftCost != null && dishDraftCost >= 0);
  const dishDraftServingsIsValid =
    Number.isInteger(Number(defaultServings)) && Number(defaultServings) > 0;

  const queryClient = useQueryClient();
  const seedMutation = useMutation({
    mutationFn: () => seedDefaultDishes(token, householdId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
    },
  });

  const submit = () => {
    const trimmed = name.trim();
    if (
      !trimmed ||
      duplicateName ||
      createState.isPending ||
      !dishDraftCostIsValid ||
      !dishDraftServingsIsValid
    )
      return;
    onCreate(
      {
        name: trimmed,
        default_meal_type: defaultMealType,
        default_servings: Number(defaultServings) || 1,
        estimated_cost_minor: dishDraftCost ?? undefined,
        category: category.trim() || undefined,
      },
      () => {
        setName("");
        setCostEuro("");
        setCategory("");
        setShowCreate(false);
        setDishSearch("");
        setCategoryFilter("");
      },
    );
  };

  return (
    <section aria-labelledby="dish-catalog-title">
      <div className="food-section-toolbar">
        <div>
          <h2 id="dish-catalog-title" className="food-section-title">
            Gerichte-Katalog
          </h2>
          <p className="food-section-hint">
            Deine Rezepte für jede Woche. Einmal anlegen, immer wieder einplanen.
          </p>
        </div>
        <div className="food-toolbar-actions">
          {canImportRecipe && (
            <button
              type="button"
              className="btn-secondary"
              aria-expanded={showRecipeImport}
              onClick={() => setShowRecipeImport((open) => !open)}
            >
              {showRecipeImport ? "Import schließen" : "Rezept aus Dokument"}
            </button>
          )}
          <button
            type="button"
            className="btn-secondary"
            onClick={() => seedMutation.mutate()}
            disabled={seedMutation.isPending}
          >
            {seedMutation.isPending ? "Lädt …" : "Standard-Gerichte laden"}
          </button>
          {dishes.length > 0 && (
            <button
              type="button"
              className="btn-primary"
              aria-expanded={showCreate}
              onClick={() => setShowCreate(!showCreate)}
            >
              {showCreate ? "Schließen" : "+ Neues Gericht"}
            </button>
          )}
        </div>
      </div>
      {seedMutation.isError && (
        <p className="food-field-error" role="alert">
          {describeError(seedMutation.error)}
        </p>
      )}

      {canImportRecipe && showRecipeImport && (
        <RecipeDocumentImport
          token={token}
          householdId={householdId}
          onSaved={(dish) => {
            setShowRecipeImport(false);
            setDishSearch("");
            setCategoryFilter("");
            setOpenDishId(dish.id);
          }}
        />
      )}

      {(showCreate || (!isLoading && !isError && dishes.length === 0)) && (
        <form
          className="food-create-panel"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="food-create-panel__head">
            <div>
              <h3>Gericht hinzufügen</h3>
              <span className="food-section-hint">
                Zutaten und Rezept kannst du direkt nach dem Anlegen ergänzen.
              </span>
            </div>
          </div>
          <div className="food-create-grid food-create-grid--dish">
            <FoodField label="Gericht">
              <input
                className="form-input"
                aria-label="Neues Gericht: Gericht"
                value={name}
                placeholder="z. B. Linsensuppe"
                onChange={(e) => setName(e.target.value)}
                required
              />
            </FoodField>
            <FoodField label="Kategorie">
              <input
                className="form-input"
                aria-label="Neues Gericht: Kategorie"
                value={category}
                placeholder="z. B. vegan"
                onChange={(e) => setCategory(e.target.value)}
              />
            </FoodField>
            <FoodField label="Mahlzeit">
              <select
                className="form-input"
                aria-label="Neues Gericht: Mahlzeit"
                value={defaultMealType}
                onChange={(e) => setDefaultMealType(e.target.value as MealType)}
              >
                {MEAL_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {MEAL_TYPE_LABELS[type]}
                  </option>
                ))}
              </select>
            </FoodField>
            <FoodField label="Portionen">
              <input
                type="number"
                min={1}
                className="form-input form-input--mono"
                aria-label="Neues Gericht: Portionen"
                value={defaultServings}
                onChange={(e) => setDefaultServings(e.target.value)}
                required
              />
            </FoodField>
            <FoodField label="Schätzung (€)">
              <input
                inputMode="decimal"
                className="form-input form-input--mono"
                aria-label="Neues Gericht: Geschätzte Kosten"
                value={costEuro}
                placeholder="optional"
                onChange={(e) => setCostEuro(e.target.value)}
              />
            </FoodField>
            <button
              type="submit"
              className="btn-primary"
              disabled={
                !name.trim() ||
                duplicateName ||
                createState.isPending ||
                !dishDraftCostIsValid ||
                !dishDraftServingsIsValid
              }
            >
              {createState.isPending ? "Wird angelegt …" : "+ Hinzufügen"}
            </button>
          </div>
          {(duplicateName || createState.isError) && (
            <p className="food-field-error" role="status">
              {duplicateName ? "Gibt es schon" : describeError(createState.error)}
            </p>
          )}
          {!dishDraftCostIsValid && (
            <p className="food-field-error" role="alert">
              Bitte eine gültige Kostenschätzung eingeben.
            </p>
          )}
        </form>
      )}

      <PriceGapPanel token={token} householdId={householdId} />
      <ManualEstimateCleanup
        dishes={dishes}
        onClearOverride={(dish) => onCommitField(dish, "estimated_cost_minor", "")}
      />

      <div className="food-filter-bar">
        <FoodSearch
          label="Gerichte durchsuchen"
          value={dishSearch}
          onChange={setDishSearch}
          placeholder="Gericht, Kategorie oder Mahlzeit suchen"
        />
        <select
          className="form-input food-filter-select"
          aria-label="Gerichte nach Kategorie filtern"
          value={categoryFilter}
          onChange={(event) => setCategoryFilter(event.target.value)}
        >
          <option value="">Alle Kategorien</option>
          {categories.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
        <select
          className="form-input food-filter-select"
          aria-label="Gerichte sortieren"
          value={dishSort}
          onChange={(event) => setDishSort(event.target.value as typeof dishSort)}
        >
          <option value="name">Name A–Z</option>
          <option value="usage">Oft eingeplant</option>
          <option value="price">Preis je Portion</option>
        </select>
        <span className="food-section-hint" role="status">
          {matchingDishes.length} von {dishes.length} Gerichten
        </span>
        {(dishSearch || categoryFilter) && (
          <button
            type="button"
            className="food-text-button"
            onClick={() => {
              setDishSearch("");
              setCategoryFilter("");
            }}
          >
            Filter zurücksetzen
          </button>
        )}
      </div>
      {dishSort === "price" && (
        <p className="food-section-hint food-sort-note">
          Gerichte mit vollständiger Berechnung oder eigener Schätzung zuerst; Preisuntergrenzen
          stehen am Ende.
        </p>
      )}

      <div className="food-catalog-list">
        {!isLoading && !isError && openDishId && !findDishById(dishes, openDishId) && (
          <p className="food-list-message" role="status">
            Das verknüpfte Gericht ist in diesem Haushalt nicht verfügbar.{" "}
            <button type="button" className="food-text-button" onClick={() => setOpenDishId(null)}>
              Link schließen
            </button>
          </p>
        )}
        {isLoading && (
          <p className="food-list-message" role="status">
            Gerichte werden geladen …
          </p>
        )}
        {isError && (
          <p className="food-list-message food-field-error" role="alert">
            Gerichte konnten nicht geladen werden.
          </p>
        )}
        {!isLoading && !isError && matchingDishes.length === 0 && (
          <p className="food-list-message">
            {dishes.length === 0
              ? "Noch keine Gerichte. Lege oben dein erstes Gericht an."
              : "Keine Gerichte passen zu deiner Suche."}
          </p>
        )}
        {matchingDishes.map((dish) => {
          const rowIsSaving = updateState.pendingId === dish.id;
          const rowHasError = updateState.errorId === dish.id;
          const isOpen = openDishId === dish.id;
          const fieldProps = (original: string) => ({
            "data-original": original,
            onKeyDown: handleCellKeyDown,
          });
          const costOrigin =
            dish.estimated_cost_minor != null
              ? "manual"
              : dish.computed_cost_minor != null
                ? "computed"
                : "none";
          const quantifiedIngredients = dish.priced_ingredients + dish.unpriced_ingredients;
          const computedLabel =
            dish.computed_cost_minor == null
              ? null
              : dish.unpriced_ingredients > 0
                ? `ab ${amountDraft(dish.computed_cost_minor)}`
                : amountDraft(dish.computed_cost_minor);
          const originTitle =
            costOrigin === "none"
              ? "Weder Handeingabe noch Berechnung — es fehlen die Zutatenpreise"
              : costOrigin === "computed"
                ? `Aus den Zutatenpreisen berechnet${dish.unpriced_ingredients > 0 ? " und wegen fehlender Preise nur eine Untergrenze" : ""}`
                : "Von Hand übersteuert — die Berechnung gilt hier nicht";
          const fieldTitle =
            computedLabel == null
              ? "Kein Zutatenpreis hinterlegt — Wert von Hand eintragen oder Preise nachtragen"
              : `Eigene Zahl übersteuert die Berechnung, Feld leeren nimmt die Übersteuerung zurück (${computedLabel} €)`;
          return (
            <div
              key={dish.id}
              ref={isOpen ? scrollOpenDish : undefined}
              className={`food-catalog-row ${isOpen ? "food-catalog-row--open" : ""}`}
            >
              <div className="food-catalog-row__main">
                <div className="food-catalog-row__name">
                  <textarea
                    rows={1}
                    className="food-cell-input food-cell-input--strong food-cell-input--name"
                    aria-label={`${dish.name}: Gericht`}
                    defaultValue={dish.name}
                    title={dish.name}
                    onBlur={(e) =>
                      onCommitField(
                        dish,
                        "name",
                        e.currentTarget.value.replace(/\s*[\r\n]+\s*/g, " "),
                      )
                    }
                    {...fieldProps(dish.name)}
                  />
                  <div className="food-catalog-row__subtitle">
                    <span className="food-usage-count" title={`${dish.usage_count}× eingeplant`}>
                      {dish.usage_count}×
                    </span>
                    <span>eingeplant</span>
                  </div>
                </div>
                <div className="food-catalog-row__meta">
                  <FoodField label="Kategorie">
                    <input
                      className="food-cell-input"
                      aria-label={`${dish.name}: Kategorie`}
                      defaultValue={dish.category ?? ""}
                      placeholder="—"
                      onBlur={(e) => onCommitField(dish, "category", e.currentTarget.value)}
                      {...fieldProps(dish.category ?? "")}
                    />
                  </FoodField>
                  <FoodField label="Mahlzeit">
                    <select
                      className="food-cell-input"
                      aria-label={`${dish.name}: Mahlzeit`}
                      defaultValue={dish.default_meal_type ?? ""}
                      onBlur={(e) =>
                        onCommitField(dish, "default_meal_type", e.currentTarget.value)
                      }
                      {...fieldProps(dish.default_meal_type ?? "")}
                    >
                      <option value="">—</option>
                      {MEAL_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {MEAL_TYPE_LABELS[type]}
                        </option>
                      ))}
                    </select>
                  </FoodField>
                  <FoodField label="Portionen">
                    <input
                      type="number"
                      min={1}
                      className="food-cell-input food-cell-input--mono"
                      aria-label={`${dish.name}: Portionen`}
                      defaultValue={dish.default_servings}
                      onBlur={(e) => onCommitField(dish, "default_servings", e.currentTarget.value)}
                      {...fieldProps(String(dish.default_servings))}
                    />
                  </FoodField>
                </div>
                <div className="food-catalog-row__cost">
                  <FoodField
                    label={costOrigin === "manual" ? "Eigene Schätzung (€)" : "Berechnet (€)"}
                  >
                    <span className="food-cost-cell__row">
                      <span
                        className={`food-cost-origin food-cost-origin--${costOrigin}`}
                        title={originTitle}
                        aria-hidden="true"
                      >
                        {costOrigin === "manual" ? "✎" : costOrigin === "computed" ? "Σ" : "·"}
                      </span>
                      <input
                        inputMode="decimal"
                        className={`food-cell-input food-cell-input--mono ${costOrigin === "computed" ? "food-cell-input--computed" : ""}`}
                        aria-label={`${dish.name}: Geschätzte Kosten`}
                        defaultValue={amountDraft(dish.estimated_cost_minor)}
                        placeholder={computedLabel ?? "—"}
                        title={fieldTitle}
                        onBlur={(e) =>
                          onCommitField(dish, "estimated_cost_minor", e.currentTarget.value)
                        }
                        {...fieldProps(amountDraft(dish.estimated_cost_minor))}
                      />
                    </span>
                  </FoodField>
                  <div className="food-catalog-row__coverage">
                    {dish.cost_per_serving_minor != null && (
                      <strong
                        className="food-portion-price"
                        title={`${formatMinorUnitsAsEuro(dish.cost_per_serving_minor)} je Portion bei ${dish.default_servings} Portionen`}
                      >
                        {costOrigin === "computed" && dish.unpriced_ingredients > 0 ? "ab " : ""}
                        {formatMinorUnitsAsEuro(dish.cost_per_serving_minor)}/Port.
                      </strong>
                    )}
                    {quantifiedIngredients > 0 && (
                      <button
                        type="button"
                        className={`food-cost-coverage ${dish.unpriced_ingredients > 0 ? "food-cost-coverage--gap" : ""}`}
                        title={
                          dish.unpriced_ingredients > 0
                            ? `${dish.unpriced_ingredients} Preise fehlen. Klicken zeigt die Zutaten.`
                            : "Alle Zutaten mit Menge sind bepreist."
                        }
                        onClick={() => setOpenDishId(isOpen ? null : dish.id)}
                      >
                        {dish.priced_ingredients}/{quantifiedIngredients} bepreist
                      </button>
                    )}
                  </div>
                </div>
                <div className="food-catalog-row__actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    aria-label={`${dish.name} in den Wochenplan übernehmen`}
                    title={isWeekPlanned ? `Für ${weekLabel} einplanen` : "Erst die Woche planen"}
                    disabled={!isWeekPlanned}
                    onClick={() => onPlan(dish)}
                  >
                    Einplanen
                  </button>
                  <button
                    type="button"
                    className="food-row-button"
                    aria-expanded={isOpen}
                    aria-label={`Zutaten von ${dish.name} ${isOpen ? "schließen" : "öffnen"}`}
                    onClick={() => setOpenDishId(isOpen ? null : dish.id)}
                  >
                    {isOpen
                      ? "Schließen"
                      : dish.ingredient_count === 0
                        ? "Zutaten anlegen"
                        : `${dish.ingredient_count} Zutaten`}
                  </button>
                </div>
              </div>
              {(rowIsSaving || rowHasError) && (
                <p role="status" className={rowHasError ? "food-field-error" : "food-section-hint"}>
                  {rowIsSaving ? "Speichert …" : "Änderung konnte nicht gespeichert werden."}
                </p>
              )}
              {isOpen && (
                <div className="food-catalog-row__expanded">
                  <IngredientEditor dish={dish} token={token} householdId={householdId} />
                  <EntityDocuments
                    key={dish.id}
                    entityType="dish"
                    entityId={dish.id}
                    entityLabel={dish.name}
                    headingLevel={4}
                  />
                  <button
                    type="button"
                    className="food-delete-button"
                    aria-label={`${dish.name} löschen`}
                    onClick={() => onDelete(dish.id)}
                    title="Nur der Katalogeintrag wird gelöscht, geplante Mahlzeiten bleiben bestehen"
                  >
                    Gericht löschen
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Preislücken: Zutaten mit Menge, aber ohne verwertbaren Preis.
 *
 * Dieselbe Information, die jede Gerichtezeile als „2/4 bepreist" trägt — nur
 * nach ZUTAT gruppiert statt nach Gericht. Das ist der Unterschied zwischen
 * Anzeige und Arbeitsablauf: „Hackfleisch" fehlt in Chili und in der
 * Hackfleischsoße, ist aber ein Handgriff. Nach Gerichten sortiert fasst man
 * dieselbe Zutat zweimal an und ist trotzdem nicht schneller fertig.
 *
 * Sortiert ist nach Wirkung, nicht alphabetisch: die ersten Zeilen bringen den
 * größten Zuwachs an Abdeckung.
 */
function PriceGapPanel({
  token,
  householdId,
  showEmpty = false,
}: {
  token: string;
  householdId: string;
  showEmpty?: boolean;
}) {
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(false);
  const [gapSearch, setGapSearch] = useState("");
  const [gapKind, setGapKind] = useState<"all" | "no_price" | "unit_mismatch">("all");
  const [visibleLimit, setVisibleLimit] = useState(8);

  const { data: gaps, isError: areGapsError } = useQuery<PriceGap[]>({
    queryKey: ["price-gaps", householdId],
    queryFn: () => listPriceGaps(token, householdId),
    enabled: Boolean(token && householdId),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["ingredient-prices", householdId] });
    void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
    void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
    void queryClient.invalidateQueries({ queryKey: ["dish-ingredients"] });
  };

  // Die Zeilen, die ein Klick erledigen kann. „grob" ist bewusst nicht dabei:
  // eine Größenordnung soll jemand ansehen, bevor sie in die Rechnung geht.
  const bulkReady = (gaps ?? []).filter(
    (gap) => gap.suggested_conversion && gap.suggested_conversion.confidence !== "grob",
  );
  const bulkMutation = useMutation({
    mutationFn: () =>
      createUnitConversionsBulk(
        token,
        householdId,
        bulkReady.map((gap) => ({
          ingredient_name: gap.name,
          unit: gap.suggested_conversion!.unit,
          factor: String(gap.suggested_conversion!.factor),
          base_unit: gap.suggested_conversion!.base_unit,
          origin: "default" as const,
        })),
      ),
    onSuccess: invalidate,
  });

  if (areGapsError)
    return (
      <p className="food-field-error" role="alert">
        Offene Preise konnten nicht geladen werden.
      </p>
    );
  if (!gaps)
    return showEmpty ? (
      <p className="food-section-hint" role="status">
        Offene Preise werden geladen …
      </p>
    ) : null;
  if (gaps.length === 0) {
    // Im Preise-Tab ist die Bestätigung eine Aussage („nichts offen"), als
    // Banner über dem Katalog wäre sie nur eine Zeile ohne Anlass.
    return showEmpty ? (
      <p className="food-section-hint food-gap-panel__empty">
        Keine Preislücken — jede Zutat mit Menge hat einen verwertbaren Preis.
      </p>
    ) : null;
  }

  const affectedDishes = new Set(gaps.flatMap((gap) => gap.dishes.map((d) => d.dish_id))).size;
  const needle = gapSearch.trim().toLocaleLowerCase("de");
  const visibleGaps = gaps.filter(
    (gap) =>
      (gapKind === "all" || gap.kind === gapKind) &&
      (!needle ||
        gap.name.toLocaleLowerCase("de").includes(needle) ||
        gap.dishes.some((dish) => dish.dish_name.toLocaleLowerCase("de").includes(needle))),
  );

  return (
    <section className="food-gap-panel">
      <button
        type="button"
        className="food-gap-panel__summary"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
      >
        <span className="food-gap-panel__icon" aria-hidden="true">
          !
        </span>
        <span className="food-gap-panel__summary-text">
          <strong>
            {gaps.length} {gaps.length === 1 ? "Zutat" : "Zutaten"} ohne verwertbaren Preis
          </strong>
          <span>
            {affectedDishes} {affectedDishes === 1 ? "Gericht rechnet" : "Gerichte rechnen"}{" "}
            unvollständig
            {bulkReady.length > 0 && ` · ${bulkReady.length} direkt lösbare Umrechnungen`}
          </span>
        </span>
        <span className="food-gap-panel__toggle" aria-hidden="true">
          {isOpen ? "Schließen" : "Preise ergänzen"} {isOpen ? "▴" : "▾"}
        </span>
      </button>

      {isOpen && (
        <div className="food-gap-worklist">
          <p className="food-section-hint">
            Beginne mit den Zutaten, die in vielen Gerichten vorkommen. Jede Korrektur wirkt auf
            alle betroffenen Rezepte.
          </p>
          {bulkReady.length > 0 && (
            <div className="food-gap-bulk">
              <div>
                <strong>{bulkReady.length} nachgeschlagene Umrechnungen verfügbar</strong>
                <p className="food-section-hint">
                  Z. B. Zehen in Gramm. Grobe Richtwerte bleiben zur Einzelprüfung offen.
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary"
                disabled={bulkMutation.isPending}
                onClick={() => bulkMutation.mutate()}
              >
                {bulkReady.length} {bulkReady.length === 1 ? "Umrechnung" : "Umrechnungen"}{" "}
                übernehmen
              </button>
            </div>
          )}
          {bulkMutation.isError && (
            <p className="food-field-error" role="alert">
              {describeError(bulkMutation.error)}
            </p>
          )}
          <div className="food-filter-bar">
            <FoodSearch
              label="Offene Preise durchsuchen"
              value={gapSearch}
              onChange={(value) => {
                setGapSearch(value);
                setVisibleLimit(8);
              }}
              placeholder="Zutat oder Gericht suchen"
            />
            <select
              className="form-input food-filter-select"
              aria-label="Offene Preise filtern"
              value={gapKind}
              onChange={(event) => {
                setGapKind(event.target.value as typeof gapKind);
                setVisibleLimit(8);
              }}
            >
              <option value="all">Alle offenen Preise</option>
              <option value="no_price">Preis fehlt</option>
              <option value="unit_mismatch">Einheit passt nicht</option>
            </select>
            <span className="food-section-hint" role="status">
              {Math.min(visibleGaps.length, visibleLimit)} von {visibleGaps.length} angezeigt
            </span>
          </div>
          <div className="food-gap-list">
            {visibleGaps.length === 0 && (
              <p className="food-list-message">Keine passenden offenen Preise.</p>
            )}
            {visibleGaps.slice(0, visibleLimit).map((gap) => (
              <PriceGapRow
                key={gap.key}
                gap={gap}
                token={token}
                householdId={householdId}
                onChanged={invalidate}
              />
            ))}
          </div>
          {visibleGaps.length > visibleLimit && (
            <button
              type="button"
              className="btn-secondary food-show-more"
              onClick={() => setVisibleLimit((current) => current + 8)}
            >
              Weitere {Math.min(8, visibleGaps.length - visibleLimit)} anzeigen
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/** Einheitenname für die Anzeige; ohne Angabe meint das Rezept Stück. */
function normalizeUnitLabel(unit: string | null | undefined): string {
  return unit?.trim() || "Stk";
}

/**
 * In welcher Basis die fehlende Zahl steht: g oder ml.
 *
 * Dieselbe Regel wie im Rechenkern — die Basis kommt von der Seite, die schon
 * metrisch ist. Steht die Packung in Litern, ist die Antwort ml; sonst g.
 */
function conversionBaseFor(gap: PriceGap): "g" | "ml" {
  const pack = (gap.price_pack_unit ?? "").trim().toLowerCase();
  return ["ml", "milliliter", "cl", "l", "liter"].includes(pack) ? "ml" : "g";
}

/**
 * Eine Lücke, direkt in der Zeile zu schließen.
 *
 * Zwei verschiedene Handgriffe hinter einer Zeile, deshalb zwei Formen:
 * „kein Preis" legt eine Preiszeile an, „Einheit passt nicht" stellt die
 * bestehende auf die Rezepteinheit um. Die Menge bleibt bewusst LEER und muss
 * eingetippt werden — sie mit der Rezeptmenge vorzubelegen wäre geraten
 * („1,99 für 500 g", obwohl die Packung ein Kilo hat), und der Fehler fiele
 * nicht auf.
 */
function PriceGapRow({
  gap,
  token,
  householdId,
  onChanged,
}: {
  gap: PriceGap;
  token: string;
  householdId: string;
  onChanged: () => void;
}) {
  const isMismatch = gap.kind === "unit_mismatch";
  const [priceEuro, setPriceEuro] = useState(
    gap.price_minor == null ? "" : amountDraft(gap.price_minor),
  );
  const [packQuantity, setPackQuantity] = useState("");
  const [packUnit, setPackUnit] = useState(gap.recipe_unit ?? "");

  const createMutation = useMutation({
    mutationFn: (input: {
      name: string;
      price_minor: number;
      pack_quantity?: string;
      pack_unit?: string;
    }) => createIngredientPrice(token, householdId, input),
    onSuccess: onChanged,
  });

  const updateMutation = useMutation({
    mutationFn: (input: { priceId: string; patch: IngredientPriceUpdateInput }) =>
      updateIngredientPrice(token, householdId, input.priceId, input.patch),
    onSuccess: onChanged,
  });

  const aliasMutation = useMutation({
    mutationFn: (input: { alias_name: string; price_name: string }) =>
      createIngredientAlias(token, householdId, input),
    onSuccess: onChanged,
  });

  const conversionMutation = useMutation({
    mutationFn: (input: UnitConversionCreateInput) =>
      createUnitConversion(token, householdId, input),
    onSuccess: onChanged,
  });

  // Die Einheit, für die die Zahl fehlt — dieselbe Wahl wie im Rechenkern:
  // die Basis kommt von der Seite, die schon metrisch ist.
  const suggestion = gap.suggested_conversion;
  const [factorDraft, setFactorDraft] = useState("");
  const factorValue = Number(factorDraft.trim().replace(",", "."));
  const factorIsValid =
    factorDraft.trim() !== "" && Number.isFinite(factorValue) && factorValue > 0;

  const saveConversion = (unit: string, factor: string, baseUnit: "g" | "ml", fromList: boolean) =>
    conversionMutation.mutate({
      ingredient_name: gap.name,
      unit,
      factor,
      base_unit: baseUnit,
      origin: fromList ? "default" : "manual",
    });

  const priceMinor = parseAmountToMinorUnits(priceEuro);
  const normalizedQuantity = packQuantity.trim().replace(",", ".");
  const quantityIsValid =
    normalizedQuantity !== "" &&
    Number.isFinite(Number(normalizedQuantity)) &&
    Number(normalizedQuantity) > 0;
  const isPending =
    createMutation.isPending ||
    updateMutation.isPending ||
    aliasMutation.isPending ||
    conversionMutation.isPending;
  const error =
    createMutation.error ?? updateMutation.error ?? aliasMutation.error ?? conversionMutation.error;

  const submit = () => {
    if (priceMinor == null || priceMinor < 0 || !quantityIsValid || isPending) return;
    if (isMismatch && gap.price_id) {
      updateMutation.mutate({
        priceId: gap.price_id,
        patch: {
          price_minor: priceMinor,
          pack_quantity: normalizedQuantity,
          pack_unit: packUnit.trim() || null,
        },
      });
      return;
    }
    createMutation.mutate({
      name: gap.name,
      price_minor: priceMinor,
      pack_quantity: normalizedQuantity,
      pack_unit: packUnit.trim() || undefined,
    });
  };

  const recipeAmounts = gap.dishes.map(
    (dish) =>
      `${formatQuantity(dish.quantity)}${dish.unit ? ` ${dish.unit}` : ""} (${dish.dish_name})`,
  );

  return (
    <article className="food-gap-item">
      <div className="food-gap-item__head">
        <div>
          <strong className="food-gap-name">{gap.name}</strong>
          <span className="food-status-pill food-status-pill--warning">
            {isMismatch ? "Einheit passt nicht" : "Preis fehlt"}
          </span>
        </div>
        <span className="food-section-hint">
          Betrifft {gap.dish_count} {gap.dish_count === 1 ? "Gericht" : "Gerichte"}
          {gap.planned_count > 0 && ` · ${gap.planned_count}× geplant`}
        </span>
      </div>

      {isMismatch && (
        <div className="food-gap-item__solution">
          <p className="food-section-hint">
            Preis: {formatQuantity(gap.price_pack_quantity ?? null)} {gap.price_pack_unit ?? "—"} ·
            Rezept: {gap.recipe_unit ?? "—"}
          </p>
          {suggestion ? (
            <button
              type="button"
              className="btn-secondary"
              disabled={isPending}
              title={`Für „${gap.name}" hinterlegen: 1 ${suggestion.unit} = ${suggestion.factor} ${suggestion.base_unit}${suggestion.confidence === "grob" ? " (grober Richtwert — bitte prüfen)" : ""}`}
              onClick={() =>
                saveConversion(
                  suggestion.unit,
                  String(suggestion.factor),
                  suggestion.base_unit,
                  true,
                )
              }
            >
              1 {suggestion.unit} = {suggestion.factor} {suggestion.base_unit} übernehmen
              {suggestion.confidence === "grob" ? " (grob)" : ""}
            </button>
          ) : (
            <div className="food-gap-conversion">
              <span>1 {normalizeUnitLabel(gap.recipe_unit)} =</span>
              <input
                inputMode="decimal"
                className="form-input food-gap-conversion__input"
                aria-label={`Umrechnung ${gap.name}`}
                value={factorDraft}
                placeholder="?"
                onChange={(e) => setFactorDraft(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || !factorIsValid || isPending) return;
                  e.preventDefault();
                  saveConversion(
                    gap.recipe_unit ?? "Stk",
                    String(factorValue),
                    conversionBaseFor(gap),
                    false,
                  );
                }}
              />
              <span>{conversionBaseFor(gap)}</span>
              <button
                type="button"
                className="btn-secondary"
                disabled={!factorIsValid || isPending}
                onClick={() =>
                  saveConversion(
                    gap.recipe_unit ?? "Stk",
                    String(factorValue),
                    conversionBaseFor(gap),
                    false,
                  )
                }
              >
                Merken
              </button>
            </div>
          )}
        </div>
      )}
      {gap.suggested_price_name && (
        <button
          type="button"
          className="btn-secondary food-gap-alias"
          disabled={isPending}
          title={`„${gap.name}" dauerhaft dem Preis „${gap.suggested_price_name}" zuordnen`}
          onClick={() =>
            aliasMutation.mutate({ alias_name: gap.name, price_name: gap.suggested_price_name! })
          }
        >
          Meintest du „{gap.suggested_price_name}"? Zuordnen
        </button>
      )}

      <form
        className="food-gap-item__form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {isMismatch && <span className="food-section-hint">Oder die Preisangabe korrigieren:</span>}
        <div className="food-create-grid food-create-grid--gap">
          <FoodField label="Preis (€)">
            <input
              inputMode="decimal"
              className="form-input form-input--mono"
              aria-label={`${gap.name}: Preis`}
              value={priceEuro}
              placeholder="1,99"
              onChange={(e) => setPriceEuro(e.target.value)}
            />
          </FoodField>
          <FoodField label="Packungsmenge">
            <input
              inputMode="decimal"
              className="form-input form-input--mono"
              aria-label={`${gap.name}: Packungsmenge`}
              value={packQuantity}
              placeholder="z. B. 500"
              onChange={(e) => setPackQuantity(e.target.value)}
            />
          </FoodField>
          <FoodField label="Einheit">
            <input
              className="form-input"
              aria-label={`${gap.name}: Einheit`}
              value={packUnit}
              placeholder="g, kg, l …"
              onChange={(e) => setPackUnit(e.target.value)}
            />
          </FoodField>
          <button
            type="submit"
            className="btn-primary"
            disabled={priceMinor == null || priceMinor < 0 || !quantityIsValid || isPending}
          >
            {isMismatch ? "Korrigieren" : "+ Preis"}
          </button>
        </div>
      </form>
      {(isPending || error) && (
        <p className={error ? "food-field-error" : "food-section-hint"} role="status">
          {isPending ? "Speichert …" : describeError(error)}
        </p>
      )}

      {recipeAmounts.length > 0 && (
        <div className="food-gap-item__recipes">
          <span className="food-section-hint">Rezept: {recipeAmounts.slice(0, 2).join(" · ")}</span>
          {recipeAmounts.length > 2 && (
            <details className="food-optional-details">
              <summary>{recipeAmounts.length - 2} weitere Rezeptangabe(n)</summary>
              <p className="food-section-hint">{recipeAmounts.slice(2).join(" · ")}</p>
            </details>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * Handschätzungen, die von der Rechnung abweichen.
 *
 * Eine einmal eingetippte Zahl übersteuert die Berechnung dauerhaft — auch
 * dann noch, wenn die Preisliste inzwischen genauer ist als die Schätzung von
 * damals. Sichtbar wird das sonst nirgends, weil beide Fälle als eine Zahl in
 * derselben Spalte stehen.
 *
 * Verglichen wird NUR gegen vollständige Rechnungen. Eine Rechnung mit Lücken
 * ist bekanntermaßen zu niedrig; sie gegen die Handschätzung zu halten würde
 * lauter „Abweichungen" melden, die keine sind.
 */
function ManualEstimateCleanup({
  dishes,
  onClearOverride,
}: {
  dishes: Dish[];
  onClearOverride: (dish: Dish) => void;
}) {
  const drifted = dishes.filter(
    (dish) =>
      dish.estimated_cost_minor != null &&
      dish.computed_cost_minor != null &&
      dish.computed_cost_minor > 0 &&
      dish.unpriced_ingredients === 0 &&
      Math.abs(dish.estimated_cost_minor - dish.computed_cost_minor) / dish.computed_cost_minor >
        0.2,
  );
  if (drifted.length === 0) return null;

  return (
    <div className="food-gap-panel food-gap-panel--drift">
      <p>
        <strong>
          {drifted.length} {drifted.length === 1 ? "Gericht rechnet" : "Gerichte rechnen"} anders,
          als die Handschätzung sagt
        </strong>{" "}
        — die getippte Zahl gilt weiter, solange sie dasteht.
      </p>
      <ul className="food-drift-list">
        {drifted.map((dish) => (
          <li key={dish.id}>
            <span className="food-gap-name">{dish.name}</span>
            <span className="food-section-hint">
              Hand {formatMinorUnitsAsEuro(dish.estimated_cost_minor!)} · Rechnung{" "}
              {formatMinorUnitsAsEuro(dish.computed_cost_minor!)}
            </span>
            <button
              type="button"
              className="food-row-button"
              title="Handschätzung verwerfen — danach gilt der berechnete Wert und folgt jeder Preisänderung"
              onClick={() => onClearOverride(dish)}
            >
              Rechnung übernehmen
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Grundpreis lesbar machen: „1,78 €/kg", „0,46 €/Stk".
 *
 * unit_price_micro sind Millionstel Cent je Basiseinheit (Gramm bzw.
 * Milliliter). In ganzen Cent gerechnet wären 0,199 ct/g schlicht 0 — deshalb
 * die feine Auflösung in der Datenbank und die Umrechnung erst hier, wo eine
 * Zahl für Menschen entsteht. Erst der Grundpreis macht „1,99 für 1 kg" und
 * „1,29 für 500 g" vergleichbar; genau das rechnet im Laden niemand im Kopf.
 */
function formatUnitPrice(micro: number, baseFamily: string): string {
  if (baseFamily === "masse") return `${formatMinorUnitsAsEuro(Math.round(micro / 1000))}/kg`;
  if (baseFamily === "volumen") return `${formatMinorUnitsAsEuro(Math.round(micro / 1000))}/l`;
  const unit = baseFamily === "stk" ? "Stk" : baseFamily;
  return `${formatMinorUnitsAsEuro(Math.round(micro / 1_000_000))}/${unit}`;
}

// Wie viele Vorschauzeilen tatsächlich gezeichnet werden. Eine Prospektdatei
// über mehrere Händler ist schnell vierstellig; jede Zeile als eigenes Label
// mit Checkbox zu rendern bringt den Browser zum Stehen. Ausgewählt und
// übernommen wird trotzdem alles — gedeckelt ist nur die Darstellung.
const SHEET_PREVIEW_RENDER_LIMIT = 300;

const VALUATION_SOURCE_LABELS: Record<string, string> = {
  manual: "von Hand",
  pinned: "festgenagelt",
  derived: "abgeleitet",
};

/**
 * Excel-Austausch für die Preisliste.
 *
 * Die Datei ist Transport, nicht Speicher: Vorlage herunterladen, außerhalb
 * befüllen (von Hand, oder von einem beliebigen Modell vorstrukturiert),
 * wieder einlesen. Dadurch braucht dieses System weder Bilderkennung noch
 * Dateiablage — und die Beschaffung bleibt ein Problem, das man lösen kann,
 * wo es einem passt.
 *
 * Der Import hängt an, er ersetzt nichts. Deshalb entsteht mit jeder Woche ein
 * Stück Preisverlauf, ohne dass jemand etwas dafür tun muss.
 */
function PriceSheetPanel({
  token,
  householdId,
  onImported,
}: {
  token: string;
  householdId: string;
  onImported: () => void;
}) {
  const [preview, setPreview] = useState<PriceSheetPreview | null>(null);
  const [chosen, setChosen] = useState<Set<number>>(new Set());

  const downloadMutation = useMutation({
    mutationFn: () => downloadPriceSheetTemplate(token, householdId),
  });

  const previewMutation = useMutation({
    mutationFn: (file: File) => previewPriceSheet(token, householdId, file),
    onSuccess: (result) => {
      setPreview(result);
      // Vorbelegt angehakt ist nur, was auch wirklich etwas bewirkt: eine
      // bereits vorhandene Sichtung anzuhaken würde mehr versprechen, als das
      // Übernehmen einlöst.
      setChosen(new Set(result.rows.filter((row) => !row.is_duplicate).map((r) => r.row_number)));
    },
  });

  const applyMutation = useMutation({
    mutationFn: (rows: PriceSheetPreviewRow[]) =>
      createPriceObservationsBulk(
        token,
        householdId,
        rows.map((row): PriceObservationInput => ({
          ingredient_name: row.ingredient_name,
          price_minor: row.price_minor,
          pack_quantity: row.pack_quantity,
          pack_unit: row.pack_unit,
          store_name: row.store_name,
          store_location: row.store_location,
          brand: row.brand,
          is_organic: row.quality_tier === "organic",
          is_promotion: row.is_promotion,
          offer_valid_from: row.offer_valid_from,
          offer_valid_to: row.offer_valid_to,
          observed_on: row.observed_on,
          note: row.note,
        })),
        preview?.file_name ?? undefined,
      ),
    onSuccess: () => {
      setPreview(null);
      setChosen(new Set());
      onImported();
    },
  });

  const toggle = (rowNumber: number) => {
    setChosen((previous) => {
      const next = new Set(previous);
      if (next.has(rowNumber)) next.delete(rowNumber);
      else next.add(rowNumber);
      return next;
    });
  };

  const result = applyMutation.data;

  return (
    <div className="food-sheet-panel">
      <div className="food-sheet-panel__head">
        <div>
          <strong>Preise per Excel pflegen</strong>
          <p id="food-import-note" className="food-section-hint">
            Vorlage mit deinen Zutaten ausfüllen und wieder einlesen. Neue Einträge ergänzen den
            Preisverlauf.
          </p>
        </div>
        <div className="food-sheet-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={downloadMutation.isPending}
            onClick={() => downloadMutation.mutate()}
          >
            {downloadMutation.isPending ? "Wird erzeugt …" : "Vorlage herunterladen"}
          </button>
          <label className="btn-primary food-sheet-upload">
            {previewMutation.isPending ? "Wird gelesen …" : "Ausgefüllte Datei einlesen"}
            <input
              type="file"
              accept=".xlsx"
              disabled={previewMutation.isPending}
              onChange={(event) => {
                const file = event.target.files?.[0];
                // Zurücksetzen, damit dieselbe Datei nach einer Korrektur erneut
                // gewählt werden kann — sonst feuert change kein zweites Mal.
                event.target.value = "";
                if (file) previewMutation.mutate(file);
              }}
            />
          </label>
        </div>
      </div>

      {downloadMutation.isError && (
        <p className="food-fill-note food-fill-note--error" role="status">
          {describeError(downloadMutation.error)}
        </p>
      )}

      {previewMutation.isError && (
        <p className="food-fill-note food-fill-note--error" role="status">
          {describeError(previewMutation.error)}
        </p>
      )}

      {result && (
        <p className="food-fill-note" role="status">
          {result.inserted} Sichtung{result.inserted === 1 ? "" : "en"} übernommen
          {result.created_price_rows > 0 &&
            `, ${result.created_price_rows} neue Zutat(en) angelegt`}
          {result.skipped_duplicates > 0 && `, ${result.skipped_duplicates} bereits vorhanden`}.{" "}
          {result.updated_valuations > 0
            ? `${result.updated_valuations} Preis(e) neu berechnet.`
            : "Kein Bewertungspreis geändert."}
          {result.blocked_by_manual > 0 && (
            <>
              {" "}
              <strong>
                {result.blocked_by_manual} Zutat(en) rechnen weiter mit ihrem von Hand getippten
                Preis.
              </strong>{" "}
              In der Spalte „Herkunft" auf „abgeleitet" stellen, damit die Sichtungen greifen.
            </>
          )}
        </p>
      )}

      {preview && (
        <div className="food-proposal">
          <div className="food-proposal__head">
            <strong>Vorschau — noch nichts gespeichert</strong>
            <span className="food-section-hint">
              Blatt „{preview.sheet_name}", Kopfzeile {preview.header_row}. Abwählen was nicht
              passt, dann übernehmen.
            </span>
          </div>

          {preview.rows.length === 0 && (
            <p className="food-fill-note">
              Keine ausgefüllte Zeile gefunden. Preis, Packung und Einheit müssen stehen.
            </p>
          )}

          {preview.rows.length > SHEET_PREVIEW_RENDER_LIMIT && (
            <p className="food-fill-note">
              Es werden die ersten {SHEET_PREVIEW_RENDER_LIMIT} von {preview.rows.length} Zeilen
              angezeigt — {preview.rows.length} Zeilen einzeln zu zeichnen würde die Seite
              lahmlegen. <strong>Übernommen werden trotzdem alle angehakten</strong>, auch die hier
              nicht sichtbaren.
            </p>
          )}

          {preview.rows.slice(0, SHEET_PREVIEW_RENDER_LIMIT).map((row) => {
            const jump =
              row.previous_unit_price_micro != null && row.previous_unit_price_micro > 0
                ? row.unit_price_micro / row.previous_unit_price_micro
                : null;
            return (
              <label key={row.row_number} className="food-proposal__row">
                <input
                  type="checkbox"
                  checked={chosen.has(row.row_number)}
                  onChange={() => toggle(row.row_number)}
                  aria-label={`Zeile ${row.row_number}, ${row.ingredient_name} übernehmen`}
                />
                <span className="food-proposal__name">
                  {row.ingredient_name}
                  {row.ingredient_is_new && (
                    <span className="status-badge status-badge--neutral">neu</span>
                  )}
                </span>
                <span className="food-proposal__amount">
                  {formatMinorUnitsAsEuro(row.price_minor)}
                  <span className="food-section-hint">
                    {" "}
                    {formatUnitPrice(row.unit_price_micro, row.base_family)}
                  </span>
                </span>
                <span className="food-section-hint">{row.store_name ?? "irgendwo"}</span>
                {row.is_promotion && (
                  <span className="status-badge status-badge--warning">
                    Angebot bis {row.offer_valid_to ? formatShortDate(row.offer_valid_to) : "—"}
                  </span>
                )}
                {row.quality_tier === "organic" && (
                  <span className="status-badge status-badge--neutral">Bio</span>
                )}
                {row.is_duplicate && (
                  <span className="status-badge status-badge--neutral">schon erfasst</span>
                )}
                {/* Ein Zahlendreher fällt hier auf, nicht erst in der
                    Wochensumme. Grenze bewusst großzügig: Lebensmittelpreise
                    schwanken echt, ein Faktor 3 tut es selten. */}
                {jump != null && (jump > 3 || jump < 0.34) && (
                  <span
                    className="food-cost-gap"
                    title={`Zuletzt ${formatUnitPrice(row.previous_unit_price_micro ?? 0, row.base_family)} — bitte prüfen`}
                  >
                    ungewöhnlich
                  </span>
                )}
              </label>
            );
          })}

          {(preview.problems.length > 0 || preview.untouched_rows > 0) && (
            <p className="food-fill-note">
              {preview.untouched_rows > 0 &&
                `${preview.untouched_rows} Vorlagenzeile(n) ohne Eintrag übersprungen. `}
              {preview.problems.length > 0 && (
                <>
                  <strong>{preview.problems.length} Zeile(n) nicht lesbar:</strong>{" "}
                  {preview.problems
                    .slice(0, 3)
                    .map((p) => `Z${p.row_number} ${p.ingredient_name ?? ""} — ${p.message}`)
                    .join(" · ")}
                  {preview.problems.length > 3 && ` … und ${preview.problems.length - 3} weitere`}
                </>
              )}
            </p>
          )}

          {preview.unmapped_headers.length > 0 && (
            <p className="food-fill-note">
              Nicht zugeordnete Spalten: {preview.unmapped_headers.join(", ")}. Deren Inhalt wurde
              ignoriert.
            </p>
          )}

          <div className="food-proposal__actions">
            <button
              type="button"
              className="btn-primary"
              disabled={chosen.size === 0 || applyMutation.isPending}
              onClick={() =>
                applyMutation.mutate(preview.rows.filter((r) => chosen.has(r.row_number)))
              }
            >
              {applyMutation.isPending ? "Übernimmt …" : `${chosen.size} übernehmen`}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setPreview(null)}>
              Verwerfen
            </button>
            {applyMutation.isError && (
              <span className="food-save-state food-save-state--error" role="status">
                {describeError(applyMutation.error)}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Aufklappzeile zu einer Zutat: woher die geltende Zahl kommt, was die Läden
 * verlangen, und der Verlauf.
 *
 * Der Ladenvergleich läuft über den Grundpreis, nicht über den Packungspreis —
 * sonst sähe ein 12er-Kasten für 6,99 € günstiger aus als ein 6er für 3,99 €.
 * Verglichen wird nur innerhalb derselben Einheitenfamilie; „500 g" gegen
 * „1 Pkg" wäre geraten und wird deshalb gar nicht erst nebeneinandergestellt.
 */
function IngredientPriceDetailPanel({
  token,
  householdId,
  price,
  onChanged,
}: {
  token: string;
  householdId: string;
  price: IngredientPrice;
  onChanged: () => void;
}) {
  const ingredientKey = price.name.trim().toLowerCase();
  const queryClient = useQueryClient();

  const { data, isLoading, isError } = useQuery({
    queryKey: ["ingredient-price-detail", householdId, ingredientKey],
    queryFn: () => getIngredientPriceDetail(token, householdId, ingredientKey),
    enabled: Boolean(token && householdId),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({
      queryKey: ["ingredient-price-detail", householdId, ingredientKey],
    });
    onChanged();
  };

  const valuationMutation = useMutation({
    mutationFn: (input: Parameters<typeof updateIngredientValuation>[3]) =>
      updateIngredientValuation(token, householdId, ingredientKey, input),
    onSuccess: refresh,
  });

  const deleteMutation = useMutation({
    mutationFn: (observationId: string) =>
      deletePriceObservation(token, householdId, observationId),
    onSuccess: refresh,
  });

  if (isLoading) {
    return <p className="food-fill-note">Preisherkunft wird geladen …</p>;
  }
  if (isError || !data) {
    return (
      <p className="food-fill-note food-fill-note--error">
        Preisherkunft konnte nicht geladen werden.
      </p>
    );
  }

  const { valuation, matrix, history } = data;
  const cheapest = data.cheapest_unit_price_micro;

  return (
    <div className="food-price-detail">
      <div className="food-price-detail__controls">
        <label className="form-field food-price-detail__field">
          <span className="form-label">Bewertungspreis</span>
          <select
            className="form-input"
            value={valuation.price_source}
            onChange={(e) =>
              valuationMutation.mutate({
                price_source: e.target.value as "manual" | "derived",
                ...(e.target.value === "derived" && !valuation.price_strategy
                  ? { price_strategy: "latest" as const }
                  : {}),
              })
            }
          >
            <option value="manual">von Hand — getippte Zahl gilt</option>
            <option value="derived">abgeleitet — aus den Sichtungen</option>
            {valuation.price_source === "pinned" && (
              <option value="pinned">festgenagelt auf eine Sichtung</option>
            )}
          </select>
        </label>

        {valuation.price_source === "derived" && (
          <label className="form-field food-price-detail__field">
            <span className="form-label">Regel</span>
            <select
              className="form-input"
              value={valuation.price_strategy ?? "latest"}
              onChange={(e) =>
                valuationMutation.mutate({
                  price_strategy: e.target.value as "latest" | "cheapest",
                })
              }
            >
              <option value="latest">zuletzt gesehen</option>
              <option value="cheapest">günstigster Grundpreis</option>
            </select>
          </label>
        )}

        <p className="food-section-hint food-price-detail__note">
          Angebote fließen nie in den Bewertungspreis — ein Gericht wird nicht dauerhaft billiger,
          weil etwas diese Woche im Prospekt steht.
          {valuation.price_is_stale && (
            <>
              {" "}
              <span className="food-cost-gap" title="Keine frische Sichtung innerhalb der Frist">
                Wert ist alt
              </span>
            </>
          )}
        </p>
      </div>

      {matrix.length === 0 ? (
        <p className="food-fill-note">
          Noch keine Sichtung. Über „Vorlage herunterladen" oben eine Excel füllen und einlesen —
          danach steht hier der Vergleich zwischen den Läden.
        </p>
      ) : (
        <>
          <table className="txn-table food-price-matrix">
            <caption className="food-section-hint">
              Aktueller Stand je Laden — verglichen wird der Grundpreis, nicht der Packungspreis.
            </caption>
            <thead>
              <tr>
                <th className="txn-th">Laden</th>
                <th className="txn-th">Qualität</th>
                <th className="txn-th">Packung</th>
                <th className="txn-th">Preis</th>
                <th className="txn-th">Grundpreis</th>
                <th className="txn-th">gesehen</th>
              </tr>
            </thead>
            <tbody>
              {matrix.map((cell) => (
                <tr
                  key={cell.observation_id}
                  className={`txn-tr ${cell.is_current_valuation ? "food-price-matrix__current" : ""}`}
                >
                  <td className="txn-td">
                    {cell.store_label}
                    {cell.is_current_valuation && (
                      <span className="status-badge status-badge--neutral">rechnet</span>
                    )}
                  </td>
                  <td className="txn-td">
                    {cell.quality_tier === "organic" ? "Bio" : "normal"}
                    {cell.brand_tier === "branded" && " · Marke"}
                    {cell.brand_tier === "private_label" && " · Eigenmarke"}
                  </td>
                  <td className="txn-td">
                    {formatQuantity(cell.pack_quantity)} {cell.pack_unit ?? ""}
                  </td>
                  <td className="txn-td food-cell-input--mono">
                    {formatMinorUnitsAsEuro(cell.price_minor)}
                    {cell.is_promotion && (
                      <span className="status-badge status-badge--warning">
                        Angebot bis{" "}
                        {cell.offer_valid_to ? formatShortDate(cell.offer_valid_to) : "—"}
                      </span>
                    )}
                  </td>
                  <td className="txn-td food-cell-input--mono">
                    {formatUnitPrice(cell.unit_price_micro, data.base_family ?? "stk")}
                    {cheapest != null && cell.unit_price_micro === cheapest && (
                      <span className="status-badge status-badge--positive">günstigster</span>
                    )}
                  </td>
                  <td className="txn-td">{formatShortDate(cell.observed_on)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <details className="food-price-history">
            <summary>Verlauf ({history.length} Sichtungen)</summary>
            <ul className="food-price-history__list">
              {history.map((entry) => (
                <li key={entry.id}>
                  <span className="food-cell-input--mono">
                    {formatShortDate(entry.observed_on)}
                  </span>{" "}
                  {entry.store_label ?? "irgendwo"} · {formatMinorUnitsAsEuro(entry.price_minor)}{" "}
                  für {formatQuantity(entry.pack_quantity)} {entry.pack_unit ?? ""} ={" "}
                  {formatUnitPrice(entry.unit_price_micro, entry.base_family)}
                  {entry.is_promotion && " · Angebot"}
                  {entry.brand && ` · ${entry.brand}`}
                  <span className="food-section-hint"> ({entry.source})</span>
                  <button
                    type="button"
                    className="food-delete-button"
                    aria-label={`Sichtung vom ${entry.observed_on} löschen`}
                    title="Eine Korrektur ist eine neue Sichtung — löschen nur bei Tippfehlern"
                    onClick={() => deleteMutation.mutate(entry.id)}
                  >
                    Löschen
                  </button>
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </div>
  );
}

/**
 * Zutaten-Preisliste des Haushalts.
 *
 * Der Preis hängt an der Zutat, nicht am Gericht: „Nudeln kosten 1,99 € je kg"
 * gilt in jedem Rezept gleich, und ein hier geänderter Preis wirkt sofort in
 * allen Gerichten, die diese Zutat verwenden. Zugeordnet wird über den Namen,
 * Groß- und Kleinschreibung egal.
 *
 * Preis gilt immer für eine Packung, so wie sie im Laden steht — deshalb
 * Menge und Einheit daneben. Erst daraus entsteht der Grundpreis, mit dem eine
 * Rezeptmenge bewertet wird.
 */
function IngredientPriceList({ token, householdId }: { token: string; householdId: string }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [priceEuro, setPriceEuro] = useState("");
  const [packQuantity, setPackQuantity] = useState("1");
  const [packUnit, setPackUnit] = useState("");
  const [category, setCategory] = useState("");
  // Immer nur EINE Zutat aufgeklappt: die Detailansicht ist breit, und zwei
  // nebeneinander helfen bei einem Ladenvergleich nicht weiter.
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [priceSearch, setPriceSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | "stale" | "manual" | "derived">("all");

  const {
    data: prices,
    isLoading,
    isError,
  } = useQuery<IngredientPrice[]>({
    queryKey: ["ingredient-prices", householdId],
    queryFn: () => listIngredientPrices(token, householdId),
    enabled: Boolean(token && householdId),
  });

  const categories = Array.from(
    new Set((prices ?? []).flatMap((price) => (price.category ? [price.category] : []))),
  ).sort((a, b) => a.localeCompare(b, "de"));
  const needle = priceSearch.trim().toLocaleLowerCase("de");
  const filteredPrices = (prices ?? [])
    .filter(
      (price) =>
        (!categoryFilter || price.category === categoryFilter) &&
        (sourceFilter === "all" ||
          (sourceFilter === "stale" && price.price_is_stale) ||
          (sourceFilter === "manual" && price.price_source === "manual") ||
          (sourceFilter === "derived" && price.price_source !== "manual")) &&
        (!needle ||
          [price.name, price.category, price.pack_unit].some((value) =>
            value?.toLocaleLowerCase("de").includes(needle),
          )),
    )
    .sort((a, b) => a.name.localeCompare(b.name, "de"));

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["ingredient-prices", householdId] });
    // Gerichtskosten und Zutatenkosten hängen daran.
    void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
    void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
    void queryClient.invalidateQueries({ queryKey: ["dish-ingredients"] });
  };

  const createMutation = useMutation({
    mutationFn: (input: {
      name: string;
      price_minor: number;
      pack_quantity?: string;
      pack_unit?: string;
      category?: string;
    }) => createIngredientPrice(token, householdId, input),
    onSuccess: () => {
      invalidate();
      setName("");
      setPriceEuro("");
      setPackQuantity("1");
      setPackUnit("");
      setCategory("");
      setShowCreate(false);
      setPriceSearch("");
      setCategoryFilter("");
      setSourceFilter("all");
    },
  });

  const updateMutation = useMutation({
    mutationFn: (input: { priceId: string; patch: IngredientPriceUpdateInput }) =>
      updateIngredientPrice(token, householdId, input.priceId, input.patch),
    onSuccess: invalidate,
  });

  const deleteMutation = useMutation({
    mutationFn: (priceId: string) => deleteIngredientPrice(token, householdId, priceId),
    onSuccess: invalidate,
  });

  const commitField = (
    price: IngredientPrice,
    field: keyof IngredientPriceUpdateInput,
    rawValue: string,
  ) => {
    let value: string | number | null;
    if (field === "price_minor") {
      const parsed = parseAmountToMinorUnits(rawValue);
      if (parsed == null) return;
      value = parsed;
    } else if (field === "pack_quantity") {
      const normalized = rawValue.trim().replace(",", ".");
      if (!Number.isFinite(Number(normalized)) || Number(normalized) <= 0) return;
      value = normalized;
    } else if (field === "name") {
      value = rawValue.trim();
      if (!value) return;
    } else {
      value = rawValue.trim() || null;
    }

    const previous = price[field as keyof IngredientPrice];
    if (value === previous || (value == null && previous == null)) return;
    updateMutation.mutate({ priceId: price.id, patch: { [field]: value } });
  };

  const duplicate = (prices ?? []).some(
    (price) => price.name.trim().toLowerCase() === name.trim().toLowerCase(),
  );
  const priceDraftMinor = parseAmountToMinorUnits(priceEuro);
  const priceDraftQuantity = packQuantity.trim().replace(",", ".");
  const priceDraftQuantityIsValid =
    Boolean(priceDraftQuantity) &&
    Number.isFinite(Number(priceDraftQuantity)) &&
    Number(priceDraftQuantity) > 0;
  const priceDraftIsValid = priceDraftMinor != null && priceDraftMinor >= 0;

  const submit = () => {
    const trimmed = name.trim();
    if (
      !trimmed ||
      duplicate ||
      !priceDraftIsValid ||
      priceDraftMinor == null ||
      !priceDraftQuantityIsValid ||
      createMutation.isPending
    )
      return;
    createMutation.mutate({
      name: trimmed,
      price_minor: priceDraftMinor,
      pack_quantity: priceDraftQuantity,
      pack_unit: packUnit.trim() || undefined,
      category: category.trim() || undefined,
    });
  };

  return (
    <section aria-labelledby="price-list-title">
      <div className="food-section-toolbar">
        <div>
          <h2 id="price-list-title" className="food-section-title">
            Zutaten-Preisliste
          </h2>
          <p className="food-section-hint">
            Ein Preis pro Zutat gilt für alle Gerichte. Preise werden auf die benötigte Menge
            umgerechnet.
          </p>
        </div>
        {Boolean(prices?.length) && (
          <button
            type="button"
            className="btn-primary"
            aria-expanded={showCreate}
            onClick={() => setShowCreate(!showCreate)}
          >
            {showCreate ? "Schließen" : "+ Neuer Preis"}
          </button>
        )}
      </div>

      <PriceGapPanel token={token} householdId={householdId} showEmpty />
      <PriceSheetPanel token={token} householdId={householdId} onImported={invalidate} />

      {(showCreate || (!isLoading && !isError && (prices?.length ?? 0) === 0)) && (
        <form
          className="food-create-panel"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="food-create-panel__head">
            <div>
              <h3>Preis hinzufügen</h3>
              <span className="food-section-hint">
                Beispiel: 1,99 € für 1 kg – 500 g kosten im Rezept dann rund 1,00 €.
              </span>
            </div>
          </div>
          <div className="food-create-grid food-create-grid--price">
            <FoodField label="Zutat">
              <input
                className="form-input"
                aria-label="Neuer Preis: Zutat"
                value={name}
                placeholder="z. B. Haferflocken"
                onChange={(e) => setName(e.target.value)}
                required
              />
            </FoodField>
            <FoodField label="Preis (€)">
              <input
                inputMode="decimal"
                className="form-input form-input--mono"
                aria-label="Neuer Preis: Preis"
                value={priceEuro}
                placeholder="1,99"
                onChange={(e) => setPriceEuro(e.target.value)}
              />
            </FoodField>
            <FoodField label="Packungsmenge">
              <input
                inputMode="decimal"
                className="form-input form-input--mono"
                aria-label="Neuer Preis: Packungsmenge"
                value={packQuantity}
                onChange={(e) => setPackQuantity(e.target.value)}
              />
            </FoodField>
            <FoodField label="Einheit">
              <input
                className="form-input"
                aria-label="Neuer Preis: Einheit"
                value={packUnit}
                placeholder="g, kg, l …"
                onChange={(e) => setPackUnit(e.target.value)}
              />
            </FoodField>
            <FoodField label="Kategorie">
              <input
                className="form-input"
                aria-label="Neuer Preis: Kategorie"
                value={category}
                placeholder="Trockenware"
                onChange={(e) => setCategory(e.target.value)}
              />
            </FoodField>
            <button
              type="submit"
              className="btn-primary"
              disabled={
                !name.trim() ||
                duplicate ||
                !priceDraftIsValid ||
                !priceDraftQuantityIsValid ||
                createMutation.isPending
              }
            >
              {createMutation.isPending ? "Wird angelegt …" : "+ Hinzufügen"}
            </button>
          </div>
          {(duplicate || createMutation.isError) && (
            <p className="food-field-error" role="status">
              {duplicate ? "Gibt es schon" : describeError(createMutation.error)}
            </p>
          )}
          {(!priceDraftQuantityIsValid || (priceEuro.trim() && !priceDraftIsValid)) && (
            <p className="food-field-error" role="alert">
              Bitte einen gültigen Preis und eine positive Packungsmenge eingeben.
            </p>
          )}
        </form>
      )}

      <div className="food-filter-bar">
        <FoodSearch
          label="Preisliste durchsuchen"
          value={priceSearch}
          onChange={setPriceSearch}
          placeholder="Zutat, Kategorie oder Einheit suchen"
        />
        <select
          className="form-input food-filter-select"
          aria-label="Preise nach Kategorie filtern"
          value={categoryFilter}
          onChange={(event) => setCategoryFilter(event.target.value)}
        >
          <option value="">Alle Kategorien</option>
          {categories.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
        <select
          className="form-input food-filter-select"
          aria-label="Preise nach Herkunft filtern"
          value={sourceFilter}
          onChange={(event) => setSourceFilter(event.target.value as typeof sourceFilter)}
        >
          <option value="all">Alle Preise</option>
          <option value="stale">Ältere Preise</option>
          <option value="manual">Von Hand erfasst</option>
          <option value="derived">Aus Sichtungen</option>
        </select>
        <span className="food-section-hint" role="status">
          {filteredPrices.length} von {prices?.length ?? 0} Preisen
        </span>
        {(priceSearch || categoryFilter || sourceFilter !== "all") && (
          <button
            type="button"
            className="food-text-button"
            onClick={() => {
              setPriceSearch("");
              setCategoryFilter("");
              setSourceFilter("all");
            }}
          >
            Filter zurücksetzen
          </button>
        )}
      </div>

      <div className="food-catalog-list">
        {isLoading && (
          <p className="food-list-message" role="status">
            Preise werden geladen …
          </p>
        )}
        {isError && (
          <p className="food-list-message food-field-error" role="alert">
            Preise konnten nicht geladen werden.
          </p>
        )}
        {!isLoading && !isError && filteredPrices.length === 0 && (
          <p className="food-list-message">
            {prices?.length
              ? "Keine Preise passen zu deiner Suche."
              : "Noch keine Preise. Ergänze die erste Zutat oder importiere eine Liste."}
          </p>
        )}
        {filteredPrices.map((price) => {
          const rowIsSaving =
            updateMutation.isPending && updateMutation.variables?.priceId === price.id;
          const rowHasError =
            updateMutation.isError && updateMutation.variables?.priceId === price.id;
          const fieldProps = (original: string) => ({
            "data-original": original,
            onKeyDown: handleCellKeyDown,
          });
          const isExpanded = expandedId === price.id;
          return (
            <div
              className={`food-price-row ${isExpanded ? "food-catalog-row--open" : ""}`}
              key={price.id}
            >
              <div className="food-price-row__main">
                <div className="food-price-row__name">
                  <textarea
                    rows={1}
                    className="food-cell-input food-cell-input--strong food-cell-input--name"
                    aria-label={`${price.name}: Zutat`}
                    defaultValue={price.name}
                    title={price.name}
                    onBlur={(e) =>
                      commitField(
                        price,
                        "name",
                        e.currentTarget.value.replace(/\s*[\r\n]+\s*/g, " "),
                      )
                    }
                    {...fieldProps(price.name)}
                  />
                  <input
                    className="food-cell-input food-price-row__category"
                    aria-label={`${price.name}: Kategorie`}
                    defaultValue={price.category ?? ""}
                    placeholder="Ohne Kategorie"
                    onBlur={(e) => commitField(price, "category", e.currentTarget.value)}
                    {...fieldProps(price.category ?? "")}
                  />
                </div>
                <FoodField label="Packungspreis (€)">
                  <input
                    inputMode="decimal"
                    className="food-cell-input food-cell-input--mono"
                    aria-label={`${price.name}: Preis`}
                    defaultValue={amountDraft(price.price_minor)}
                    placeholder="0,00"
                    onBlur={(e) => commitField(price, "price_minor", e.currentTarget.value)}
                    {...fieldProps(amountDraft(price.price_minor))}
                  />
                </FoodField>
                <FoodField label="Menge">
                  <input
                    inputMode="decimal"
                    className="food-cell-input food-cell-input--mono"
                    aria-label={`${price.name}: Packungsmenge`}
                    defaultValue={formatQuantity(price.pack_quantity)}
                    onBlur={(e) => commitField(price, "pack_quantity", e.currentTarget.value)}
                    {...fieldProps(formatQuantity(price.pack_quantity))}
                  />
                </FoodField>
                <FoodField label="Einheit">
                  <input
                    className="food-cell-input"
                    aria-label={`${price.name}: Einheit`}
                    defaultValue={price.pack_unit ?? ""}
                    placeholder="g, kg, l"
                    onBlur={(e) => commitField(price, "pack_unit", e.currentTarget.value)}
                    {...fieldProps(price.pack_unit ?? "")}
                  />
                </FoodField>
                <div
                  className="food-price-row__usage"
                  title={`In ${price.used_in_dishes} Gericht${price.used_in_dishes === 1 ? "" : "en"} verwendet`}
                >
                  <strong>{price.used_in_dishes}×</strong>
                  <span className="food-field__label">in Gerichten</span>
                </div>
                <div className="food-price-row__source">
                  <button
                    type="button"
                    className="food-origin-button"
                    aria-expanded={isExpanded}
                    title={
                      price.price_source === "manual"
                        ? "Von Hand getippt — Importe fassen diese Zahl nicht an"
                        : "Aus den Sichtungen abgeleitet"
                    }
                    onClick={() => setExpandedId(isExpanded ? null : price.id)}
                  >
                    {VALUATION_SOURCE_LABELS[price.price_source] ?? price.price_source}
                    {price.price_observed_on && ` · ${formatShortDate(price.price_observed_on)}`}
                    {price.price_is_stale && (
                      <span className="food-cost-gap" title="Keine frische Sichtung">
                        alt
                      </span>
                    )}
                    <span aria-hidden="true">{isExpanded ? " ▴" : " ▾"}</span>
                  </button>
                  <span className="food-field__label">Ladenvergleich & Verlauf</span>
                </div>
              </div>
              {(rowIsSaving || rowHasError) && (
                <p role="status" className={rowHasError ? "food-field-error" : "food-section-hint"}>
                  {rowIsSaving ? "Speichert …" : describeError(updateMutation.error)}
                </p>
              )}
              {isExpanded && (
                <div className="food-catalog-row__expanded">
                  <IngredientPriceDetailPanel
                    token={token}
                    householdId={householdId}
                    price={price}
                    onChanged={invalidate}
                  />
                  <button
                    type="button"
                    className="food-delete-button"
                    aria-label={`Preis für ${price.name} löschen`}
                    title="Nur der Preis wird gelöscht, die Zutat bleibt in jedem Rezept stehen"
                    onClick={() => deleteMutation.mutate(price.id)}
                  >
                    Preis löschen
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Wochenplan-Assistent: Freitext-Wunsch rein, Vorschlag aus dem eigenen
 * Gerichte-Katalog raus.
 *
 * Der Vorschlag lebt nur im State dieser Komponente. Erst "Übernehmen"
 * schreibt, und der Server überspringt dabei jeden Slot, der schon belegt ist
 * — ein Vorschlag kann also nichts überschreiben, was von Hand geplant wurde.
 */
function WeekPlanAssistant({
  mealWeekId,
  weekLabel,
  dishCount,
  token,
  householdId,
}: {
  mealWeekId: string;
  weekLabel: string;
  dishCount: number;
  token: string;
  householdId: string;
}) {
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(false);
  const [wish, setWish] = useState("");
  const [servings, setServings] = useState("2");
  const [types, setTypes] = useState<MealType[]>(["dinner"]);
  const [plan, setPlan] = useState<WeekPlanSuggestionResult | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());

  const slotKey = (meal: MealSuggestion) => `${meal.meal_date}|${meal.meal_type}`;

  const suggestMutation = useMutation({
    mutationFn: () =>
      suggestWeekPlan(token, householdId, mealWeekId, {
        wish: wish.trim() || null,
        meal_types: types,
        servings: Number(servings) || 2,
        skip_planned_days: true,
      }),
    onSuccess: (result) => {
      setPlan(result);
      setChosen(new Set(result.meals.map(slotKey)));
    },
  });

  const applyMutation = useMutation({
    mutationFn: (meals: MealSuggestion[]) =>
      createMealsBulk(token, householdId, {
        meal_week_id: mealWeekId,
        meals: meals.map((meal) => ({
          meal_date: meal.meal_date,
          meal_type: meal.meal_type,
          dish_name: meal.dish_name,
          dish_id: meal.dish_id,
          servings: meal.servings,
          estimated_cost_minor: meal.estimated_cost_minor,
        })),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["meals", mealWeekId] });
      void queryClient.invalidateQueries({ queryKey: ["meal-week-summary", mealWeekId] });
      void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
      void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
      setPlan(null);
      setChosen(new Set());
    },
  });

  const toggleType = (type: MealType) => {
    setTypes((current) =>
      current.includes(type)
        ? current.filter((entry) => entry !== type)
        : [...current, type].sort(
            (a, b) =>
              (Object.keys(MEAL_TYPE_LABELS) as MealType[]).indexOf(a) -
              (Object.keys(MEAL_TYPE_LABELS) as MealType[]).indexOf(b),
          ),
    );
  };

  const chosenMeals = (plan?.meals ?? []).filter((meal) => chosen.has(slotKey(meal)));
  const chosenTotalMinor = chosenMeals.reduce(
    (sum, meal) => sum + (meal.estimated_cost_minor ?? 0),
    0,
  );

  if (!isOpen) {
    return (
      <div className="food-assistant food-assistant--collapsed">
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setIsOpen(true)}
          disabled={dishCount === 0}
          title={
            dishCount === 0
              ? "Erst Gerichte im Katalog anlegen — die KI wählt nur daraus"
              : "Wochenplan aus dem eigenen Katalog vorschlagen lassen"
          }
        >
          ✨ Wochenplan vorschlagen
        </button>
        {dishCount === 0 ? (
          <span className="food-section-hint">
            Erst Gerichte anlegen — vorgeschlagen wird ausschließlich aus deinem Katalog.
          </span>
        ) : (
          <span className="food-section-hint">
            Die KI schlägt freie Mahlzeiten aus deinem Katalog vor.
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="card food-assistant">
      <div className="food-assistant__head">
        <div>
          <h3 className="card-heading">Wochenplan vorschlagen · {weekLabel}</h3>
          <p className="food-section-hint">
            Gewählt wird ausschließlich aus deinen {dishCount} Gerichten. Bereits geplante
            Mahlzeiten bleiben unangetastet.
          </p>
        </div>
        <button type="button" className="btn-secondary" onClick={() => setIsOpen(false)}>
          Schließen
        </button>
      </div>

      <div className="food-assistant__controls">
        <div className="form-field" style={{ flex: "2 1 260px" }}>
          <label className="form-label" htmlFor="plan-wish">
            Wunsch
          </label>
          <input
            id="plan-wish"
            type="text"
            className="form-input"
            value={wish}
            placeholder="z. B. italienisch, günstig, Geburtstag am Samstag"
            onChange={(e) => setWish(e.target.value)}
          />
        </div>
        <div className="form-field" style={{ flex: "0 0 110px" }}>
          <label className="form-label" htmlFor="plan-servings">
            Portionen
          </label>
          <input
            id="plan-servings"
            type="number"
            min={1}
            max={20}
            className="form-input form-input--mono"
            value={servings}
            onChange={(e) => setServings(e.target.value)}
          />
        </div>
        <div className="form-field" style={{ flex: "1 1 auto" }}>
          <span className="form-label">Mahlzeiten</span>
          <div className="direction-toggle">
            {(Object.keys(MEAL_TYPE_LABELS) as MealType[]).map((type) => (
              <button
                key={type}
                type="button"
                className={`direction-btn ${types.includes(type) ? "direction-btn--active" : ""}`}
                aria-pressed={types.includes(type)}
                onClick={() => toggleType(type)}
              >
                {MEAL_TYPE_LABELS[type]}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          className="btn-primary"
          disabled={types.length === 0 || suggestMutation.isPending}
          onClick={() => suggestMutation.mutate()}
        >
          {suggestMutation.isPending ? "Plant …" : "Vorschlagen"}
        </button>
      </div>

      {suggestMutation.isError && (
        <AiErrorNotice
          className="food-fill-note food-fill-note--error"
          role="status"
          error={suggestMutation.error}
          fallback={describeError(suggestMutation.error)}
        />
      )}

      {plan && (
        <div className="food-proposal">
          <div className="food-proposal__head">
            <strong>Vorschlag — noch nicht gespeichert</strong>
            <span className="food-section-hint">
              Kosten sind die hinterlegten Schätzungen deiner Gerichte, hochgerechnet auf die
              Portionen — keine Zahl davon stammt vom Modell.
            </span>
          </div>

          {plan.meals.length === 0 && (
            <p className="food-fill-note">
              Kein verwertbarer Vorschlag. Entweder ist die Woche schon voll geplant, oder zum
              Wunsch passte nichts aus dem Katalog.
            </p>
          )}

          {plan.meals.map((meal) => (
            <label key={slotKey(meal)} className="food-proposal__row">
              <input
                type="checkbox"
                checked={chosen.has(slotKey(meal))}
                onChange={() =>
                  setChosen((current) => {
                    const next = new Set(current);
                    const key = slotKey(meal);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    return next;
                  })
                }
                aria-label={`${meal.dish_name} am ${meal.meal_date} übernehmen`}
              />
              <span className="food-proposal__amount">{formatShortDate(meal.meal_date)}</span>
              <span className="food-section-hint">{MEAL_TYPE_LABELS[meal.meal_type]}</span>
              <span className="food-proposal__name">
                {meal.dish_name} · {meal.servings} Port.
              </span>
              <span className="food-proposal__amount">
                {meal.estimated_cost_minor == null
                  ? "—"
                  : formatMinorUnitsAsEuro(meal.estimated_cost_minor)}
              </span>
              {meal.reason && <span className="food-section-hint">{meal.reason}</span>}
            </label>
          ))}

          {plan.meals.length > 0 && (
            <p className="food-fill-note">
              Ausgewählt: {formatMinorUnitsAsEuro(chosenTotalMinor)}
              {plan.budget_minor > 0 && (
                <>
                  {" "}
                  von {formatMinorUnitsAsEuro(plan.budget_minor)} Wochenbudget
                  {chosenTotalMinor > plan.budget_minor && " — über Budget"}
                </>
              )}
              .
            </p>
          )}
          {plan.discarded_suggestions > 0 && (
            <p className="food-fill-note">
              {plan.discarded_suggestions} Antwort
              {plan.discarded_suggestions === 1 ? "" : "en"} des Modells verworfen (Gericht nicht im
              Katalog, Tag belegt oder außerhalb der Woche).
            </p>
          )}

          <div className="food-proposal__actions">
            <button
              type="button"
              className="btn-primary"
              disabled={chosenMeals.length === 0 || applyMutation.isPending}
              onClick={() => applyMutation.mutate(chosenMeals)}
            >
              {applyMutation.isPending ? "Übernimmt …" : `${chosenMeals.length} übernehmen`}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setPlan(null)}>
              Verwerfen
            </button>
            {applyMutation.isError && (
              <span className="food-save-state food-save-state--error" role="status">
                {describeError(applyMutation.error)}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Notiz eines Gerichts, lesbar gemacht: Quelle und Zubereitung.
 *
 * Die Notiz ist Freitext und bleibt es auch - hier wird nur DARGESTELLT, nicht
 * strukturiert. Die Rezepte aus scripts/seed_rezepte_katalog.sql folgen der
 * Form "Vorbemerkung\n1. ... 2. ...", und genau die wird erkannt: Zeilen
 * bleiben Zeilen, und eine Zeile mit durchnummerierten Schritten wird zur
 * Liste. Eine von Hand getippte Notiz ("schmeckt den Kindern nicht") steht
 * dann eben als ein Absatz da - richtig so, sie ist kein Rezept.
 */
/** Older imports saved a UUID and title in the note. Keep the reference readable,
 * and let the editor explicitly turn it into the canonical DMS relationship. */
function LegacyRecipeSource({
  dishId,
  documentId,
  title,
}: {
  dishId: string;
  documentId: string;
  title: string;
}) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const linked = useQuery({
    queryKey: entityDocumentsQueryKey(householdId, "dish", dishId),
    queryFn: () =>
      listDocuments(token, householdId, { entityType: "dish", entityId: dishId, limit: 50 }),
    enabled,
  });
  const adopt = useMutation({
    mutationFn: () =>
      createDocumentLink(token, householdId, documentId, {
        entity_type: "dish",
        entity_id: dishId,
        role: "source",
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) }),
  });
  // The canonical source is already visible under "Dokumente" below the recipe.
  if (linked.data?.items?.some((item) => item.id === documentId)) return null;
  return (
    <div className="food-recipe__legacy-source">
      <p className="food-recipe__lead">
        Quelle: <Link to={`/dokumente?document_id=${encodeURIComponent(documentId)}`}>{title}</Link>
      </p>
      {canEdit && linked.isSuccess && (
        <button
          className="btn-secondary"
          type="button"
          onClick={() => adopt.mutate()}
          disabled={adopt.isPending || adopt.isSuccess}
        >
          {adopt.isPending
            ? "Wird verknüpft …"
            : adopt.isSuccess
              ? "Verknüpft"
              : "Quelle in Dokumente übernehmen"}
        </button>
      )}
      {adopt.isError && (
        <p className="food-field-error" role="alert">
          {documentErrorMessage(adopt.error)}
        </p>
      )}
    </div>
  );
}

function DishRecipe({ dishId, note }: { dishId: string; note: string | null | undefined }) {
  const text = (note ?? "").trim();
  if (!text) return null;

  const lines = text.split("\n").map((line) => line.trim());
  return (
    <div className="food-recipe">
      {lines.map((line, lineIndex) => {
        const source = line.match(
          /^DMS-Quelle: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) \| (.*)$/i,
        );
        if (source) {
          return (
            <LegacyRecipeSource
              key={lineIndex}
              dishId={dishId}
              documentId={source[1]!}
              title={source[2] ?? "Dokument"}
            />
          );
        }
        // Schritte werden VOR der Nummer getrennt, deshalb ist das erste
        // Stueck leer, wenn die Zeile mit "1." beginnt. Sonst ist es eine
        // Vorbemerkung, die noch vor Schritt 1 steht, und bleibt stehen.
        const parts = line.split(/(?=\d+\.\s)/).filter(Boolean);
        const steps = parts.filter((part) => /^\d+\.\s/.test(part));
        if (steps.length < 2) {
          return (
            <p key={lineIndex} className="food-recipe__lead">
              {line}
            </p>
          );
        }
        const lead = parts.find((part) => !/^\d+\.\s/.test(part));
        return (
          <Fragment key={lineIndex}>
            {lead && <p className="food-recipe__lead">{lead.trim()}</p>}
            <ol className="food-recipe__steps">
              {steps.map((step, stepIndex) => (
                <li key={stepIndex}>{step.replace(/^\d+\.\s*/, "").trim()}</li>
              ))}
            </ol>
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * Zutatenliste eines Gerichts ("Spaghetti" = Nudeln + Sauce + Kleinkram).
 *
 * Die Mengen gelten fuer die Standardportionen des Gerichts, nicht fuer eine
 * Portion - so, wie es im Rezept steht. Beim Uebertragen in die Einkaufsliste
 * rechnet der Server auf die tatsaechlich geplante Portionszahl hoch.
 */
function IngredientEditor({
  dish,
  token,
  householdId,
}: {
  dish: Dish;
  token: string;
  householdId: string;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [quantity, setQuantity] = useState("");
  const [unit, setUnit] = useState("");
  const [category, setCategory] = useState("");

  const { data: ingredients, isLoading } = useQuery<DishIngredient[]>({
    queryKey: ["dish-ingredients", dish.id],
    queryFn: () => listDishIngredients(token, householdId, dish.id),
    enabled: Boolean(token && householdId),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["dish-ingredients", dish.id] });
    // ingredient_count haengt am Gericht selbst.
    void queryClient.invalidateQueries({ queryKey: ["dishes", householdId] });
    // Eine neue Zutat ohne Preis ist eine neue Luecke, eine geloeschte
    // schliesst eine.
    void queryClient.invalidateQueries({ queryKey: ["price-gaps", householdId] });
  };

  const createMutation = useMutation({
    mutationFn: (input: {
      dish_id: string;
      name: string;
      quantity?: string;
      unit?: string;
      category?: string;
    }) => createDishIngredient(token, householdId, input),
    onSuccess: () => {
      invalidate();
      setName("");
      setQuantity("");
      setUnit("");
      setCategory("");
    },
  });

  const updateMutation = useMutation({
    mutationFn: (input: { ingredientId: string; patch: DishIngredientUpdateInput }) =>
      updateDishIngredient(token, householdId, input.ingredientId, input.patch),
    onSuccess: invalidate,
  });

  const deleteMutation = useMutation({
    mutationFn: (ingredientId: string) => deleteDishIngredient(token, householdId, ingredientId),
    onSuccess: invalidate,
  });

  // --- KI-Vorschlag ---
  // Der Vorschlag steht nur im Component-State. Erst "Übernehmen" schreibt,
  // und zwar genau die angehakten Zeilen.
  const [proposal, setProposal] = useState<IngredientSuggestion[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());

  const suggestMutation = useMutation({
    mutationFn: () => suggestDishIngredients(token, householdId, dish.id),
    onSuccess: (result) => {
      setProposal(result.ingredients);
      // Was es schon gibt, ist abgewählt - ein zweiter Lauf soll nicht
      // versehentlich Dubletten anlegen.
      setChosen(new Set(result.ingredients.filter((i) => !i.already_present).map((i) => i.name)));
    },
  });

  const applyMutation = useMutation({
    mutationFn: (items: IngredientSuggestion[]) =>
      createDishIngredientsBulk(token, householdId, {
        dish_id: dish.id,
        ingredients: items.map((item) => ({
          name: item.name,
          quantity: item.quantity,
          unit: item.unit,
          category: item.category,
        })),
      }),
    onSuccess: () => {
      invalidate();
      setProposal(null);
      setChosen(new Set());
    },
  });

  const toggleChosen = (name: string) => {
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const commitField = (
    ingredient: DishIngredient,
    field: keyof DishIngredientUpdateInput,
    rawValue: string,
  ) => {
    let value: string | null = rawValue.trim() || null;
    if (field === "name") {
      if (!value) return;
    } else if (field === "quantity") {
      // Leere Menge ist gueltig ("Salz"), eine unlesbare nicht.
      if (value !== null) {
        const normalized = value.replace(",", ".");
        if (!Number.isFinite(Number(normalized)) || Number(normalized) <= 0) return;
        value = normalized;
      }
    }
    const previous = ingredient[field as keyof DishIngredient];
    if (value === previous || (value == null && previous == null)) return;
    updateMutation.mutate({ ingredientId: ingredient.id, patch: { [field]: value } });
  };

  const submit = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const normalized = quantity.trim().replace(",", ".");
    createMutation.mutate({
      dish_id: dish.id,
      name: trimmed,
      quantity: normalized && Number(normalized) > 0 ? normalized : undefined,
      unit: unit.trim() || undefined,
      category: category.trim() || undefined,
    });
  };

  return (
    <div className="food-ingredient-panel">
      <DishRecipe dishId={dish.id} note={dish.note} />
      <div className="food-ingredient-panel__head">
        <div className="food-ingredient-panel__title">
          <strong>Zutaten für {dish.default_servings} Portionen</strong>
          <button
            type="button"
            className="food-row-button"
            onClick={() => suggestMutation.mutate()}
            disabled={suggestMutation.isPending}
            title="Lokales KI-Modell fragen — der Vorschlag wird nur angezeigt, nicht gespeichert"
          >
            {suggestMutation.isPending ? "Fragt Modell …" : "✨ Zutaten vorschlagen"}
          </button>
        </div>
        <span className="food-section-hint">
          Mengen gelten für {dish.default_servings} Portionen — beim Übertragen in die Einkaufsliste
          wird auf die geplanten Portionen hochgerechnet. Menge darf leer bleiben („Salz", „etwas
          Öl").
        </span>
      </div>

      {suggestMutation.isError && (
        <AiErrorNotice
          className="food-fill-note food-fill-note--error"
          role="status"
          error={suggestMutation.error}
          fallback={describeError(suggestMutation.error)}
        />
      )}

      {proposal !== null && (
        <div className="food-proposal">
          <div className="food-proposal__head">
            <strong>Vorschlag — noch nicht gespeichert</strong>
            <span className="food-section-hint">
              Mengen sind eine Schätzung des Modells. Prüfen, abwählen was nicht passt, dann
              übernehmen. Ändern lässt sich danach jede Zeile.
            </span>
          </div>
          {proposal.length === 0 && (
            <p className="food-fill-note">
              Das Modell hatte keinen brauchbaren Vorschlag für „{dish.name}". Zutaten von Hand
              eintragen.
            </p>
          )}
          {proposal.map((item) => (
            <label key={item.name} className="food-proposal__row">
              <input
                type="checkbox"
                checked={chosen.has(item.name)}
                onChange={() => toggleChosen(item.name)}
                aria-label={`${item.name} übernehmen`}
              />
              <span className="food-proposal__name">{item.name}</span>
              <span className="food-proposal__amount">
                {item.quantity ? `${formatQuantity(item.quantity)} ${item.unit ?? ""}`.trim() : "—"}
              </span>
              <span className="food-section-hint">{item.category ?? ""}</span>
              {item.already_present && (
                <span className="status-badge status-badge--neutral">schon vorhanden</span>
              )}
            </label>
          ))}
          <div className="food-proposal__actions">
            <button
              type="button"
              className="btn-primary"
              disabled={chosen.size === 0 || applyMutation.isPending}
              onClick={() => applyMutation.mutate(proposal.filter((i) => chosen.has(i.name)))}
            >
              {applyMutation.isPending ? "Übernimmt …" : `${chosen.size} übernehmen`}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setProposal(null)}>
              Verwerfen
            </button>
            {applyMutation.isError && (
              <span className="food-save-state food-save-state--error" role="status">
                {describeError(applyMutation.error)}
              </span>
            )}
          </div>
        </div>
      )}

      <table className="txn-table food-ledger food-ledger--ingredients">
        <thead>
          <tr>
            <th className="txn-th">Zutat</th>
            <th className="txn-th">Menge</th>
            <th className="txn-th">Einheit</th>
            <th className="txn-th">Kategorie</th>
            <th className="txn-th">Kosten</th>
            <th className="txn-th">Aktion</th>
          </tr>
        </thead>
        <tbody>
          {isLoading && (
            <tr>
              <td className="food-table-message" colSpan={6}>
                Zutaten werden geladen …
              </td>
            </tr>
          )}
          {!isLoading && (ingredients ?? []).length === 0 && (
            <tr>
              <td className="food-table-message" colSpan={6}>
                Noch keine Zutaten — unten eintragen. Danach lässt sich die Einkaufsliste aus dem
                Wochenplan füllen.
              </td>
            </tr>
          )}
          {(ingredients ?? []).map((ingredient) => {
            const fieldProps = (original: string) => ({
              "data-original": original,
              onKeyDown: handleCellKeyDown,
            });
            return (
              <tr key={ingredient.id} className="txn-tr food-edit-row">
                <td className="txn-td">
                  <input
                    className="food-cell-input food-cell-input--strong"
                    aria-label={`${ingredient.name}: Zutat`}
                    defaultValue={ingredient.name}
                    onBlur={(e) => commitField(ingredient, "name", e.currentTarget.value)}
                    {...fieldProps(ingredient.name)}
                  />
                </td>
                <td className="txn-td">
                  <input
                    inputMode="decimal"
                    className="food-cell-input food-cell-input--mono"
                    aria-label={`${ingredient.name}: Menge`}
                    defaultValue={formatQuantity(ingredient.quantity)}
                    placeholder="nach Bedarf"
                    onBlur={(e) => commitField(ingredient, "quantity", e.currentTarget.value)}
                    {...fieldProps(formatQuantity(ingredient.quantity))}
                  />
                </td>
                <td className="txn-td">
                  <input
                    className="food-cell-input"
                    aria-label={`${ingredient.name}: Einheit`}
                    defaultValue={ingredient.unit ?? ""}
                    placeholder="g, ml, Stk"
                    onBlur={(e) => commitField(ingredient, "unit", e.currentTarget.value)}
                    {...fieldProps(ingredient.unit ?? "")}
                  />
                </td>
                <td className="txn-td">
                  <input
                    className="food-cell-input"
                    aria-label={`${ingredient.name}: Kategorie`}
                    defaultValue={ingredient.category ?? ""}
                    placeholder="z. B. Gemüse"
                    onBlur={(e) => commitField(ingredient, "category", e.currentTarget.value)}
                    {...fieldProps(ingredient.category ?? "")}
                  />
                </td>
                {/* Drei unterscheidbare Zustände: Kosten, "kein Preis
                    hinterlegt", "Einheit passt nicht zur Preisliste". Das
                    eine legt man an, das andere korrigiert man. */}
                <td className="txn-td food-cost-cell">
                  {ingredient.cost_minor != null ? (
                    <span className="food-usage-count">
                      {formatMinorUnitsAsEuro(ingredient.cost_minor)}
                    </span>
                  ) : ingredient.unit_mismatch ? (
                    <span
                      className="food-cost-gap"
                      title={`Einheit „${ingredient.unit ?? "—"}" passt nicht zur Preisliste — dort steht eine andere. Im Reiter Preise lässt sich die Umrechnung dieser Zutat hinterlegen.`}
                    >
                      Einheit ≠
                    </span>
                  ) : ingredient.quantity == null ? (
                    <span
                      className="food-section-hint"
                      title="Ohne Menge keine Kosten — das ist bei Salz und Gewürzen so gewollt"
                    >
                      —
                    </span>
                  ) : (
                    <span
                      className="food-cost-gap"
                      title="Kein Preis hinterlegt — im Reiter Preise anlegen"
                    >
                      kein Preis
                    </span>
                  )}
                </td>
                <td className="txn-td food-row-actions">
                  <button
                    type="button"
                    className="food-delete-button"
                    aria-label={`${ingredient.name} entfernen`}
                    onClick={() => deleteMutation.mutate(ingredient.id)}
                  >
                    Entfernen
                  </button>
                </td>
              </tr>
            );
          })}
          <tr className="food-add-row">
            <td className="txn-td">
              <input
                className="food-cell-input food-cell-input--strong"
                aria-label={`${dish.name}: Neue Zutat`}
                value={name}
                placeholder="Zutat hinzufügen …"
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            </td>
            <td className="txn-td">
              <input
                inputMode="decimal"
                className="food-cell-input food-cell-input--mono"
                aria-label={`${dish.name}: Neue Zutat, Menge`}
                value={quantity}
                placeholder="500"
                onChange={(e) => setQuantity(e.target.value)}
              />
            </td>
            <td className="txn-td">
              <input
                className="food-cell-input"
                aria-label={`${dish.name}: Neue Zutat, Einheit`}
                value={unit}
                placeholder="g"
                onChange={(e) => setUnit(e.target.value)}
              />
            </td>
            <td className="txn-td">
              <input
                className="food-cell-input"
                aria-label={`${dish.name}: Neue Zutat, Kategorie`}
                value={category}
                placeholder="Kategorie"
                onChange={(e) => setCategory(e.target.value)}
              />
            </td>
            <td className="txn-td" />
            <td className="txn-td food-row-actions">
              <span
                className={`food-save-state ${createMutation.isError ? "food-save-state--error" : ""}`}
                role="status"
              >
                {createMutation.isPending
                  ? "Wird angelegt …"
                  : createMutation.isError
                    ? describeError(createMutation.error)
                    : ""}
              </span>
              <button
                type="button"
                className="btn-primary food-add-button"
                disabled={!name.trim() || createMutation.isPending}
                onClick={submit}
              >
                + Zutat
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

interface ShoppingListCardProps {
  list: ShoppingList;
  meals: Meal[];
  weekStart: string;
  token: string;
  householdId: string;
  currentWeekId: string;
  onOpenPrices: () => void;
}

type ShoppingSortKey = "created" | "name" | "category" | "quantity" | "planned" | "actual";
type SortDirection = "asc" | "desc";

/** Zahlenwert einer Mengenangabe; unlesbares zaehlt als 0. */
function quantityValue(raw: string | null | undefined): number {
  const parsed = Number.parseFloat((raw ?? "").replace(",", "."));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Sucht, filtert und sortiert die Posten einer Einkaufsliste.
 *
 * Zwei Festlegungen, die nicht aus der Sortierrichtung folgen:
 *
 *  * Zeilen OHNE Wert (keine Kategorie, kein Preis) stehen immer am Ende,
 *    auch bei absteigender Sortierung. Sonst begruesst einen die Liste beim
 *    Sortieren nach Plan mit einem Block leerer Zeilen, und das Sortieren
 *    haette genau das verdeckt, wonach man gesucht hat.
 *  * Innerhalb derselben Kategorie wird nach Namen sortiert. Eine Kategorie
 *    hat schnell zehn Zeilen; die in Anlagereihenfolge stehen zu lassen macht
 *    das Gruppieren wertlos.
 */
function filterAndSortShoppingItems(
  items: ShoppingItem[],
  search: string,
  hidePurchased: boolean,
  sort: { key: ShoppingSortKey; direction: SortDirection },
): ShoppingItem[] {
  const needle = search.trim().toLowerCase();
  const gefiltert = items.filter((item) => {
    if (hidePurchased && item.is_purchased) return false;
    if (!needle) return true;
    return (
      item.name.toLowerCase().includes(needle) ||
      (item.category ?? "").toLowerCase().includes(needle) ||
      (item.note ?? "").toLowerCase().includes(needle)
    );
  });

  const richtung = sort.direction === "asc" ? 1 : -1;
  const nachName = (a: ShoppingItem, b: ShoppingItem) => a.name.localeCompare(b.name, "de");

  const leerZuletzt = (
    a: string | number | null,
    b: string | number | null,
    vergleich: () => number,
  ): number | null => {
    const aLeer = a === null || a === "";
    const bLeer = b === null || b === "";
    if (aLeer && bLeer) return 0;
    if (aLeer) return 1;
    if (bLeer) return -1;
    return vergleich();
  };

  return [...gefiltert].sort((a, b) => {
    switch (sort.key) {
      case "name":
        return richtung * nachName(a, b);
      case "category": {
        const rang = leerZuletzt(a.category ?? "", b.category ?? "", () =>
          (a.category ?? "").localeCompare(b.category ?? "", "de"),
        );
        if (rang === null) return 0;
        if (rang !== 0 && ((a.category ?? "") === "" || (b.category ?? "") === "")) return rang;
        return rang !== 0 ? richtung * rang : nachName(a, b);
      }
      case "quantity":
        return richtung * (quantityValue(a.quantity) - quantityValue(b.quantity)) || nachName(a, b);
      case "planned":
      case "actual": {
        const feld = sort.key === "planned" ? "planned_price_minor" : "actual_price_minor";
        const rang = leerZuletzt(a[feld], b[feld], () => (a[feld] ?? 0) - (b[feld] ?? 0));
        if (rang === null) return 0;
        if (a[feld] === null || b[feld] === null) return rang;
        return rang !== 0 ? richtung * rang : nachName(a, b);
      }
      case "created":
      default:
        return richtung * a.created_at.localeCompare(b.created_at);
    }
  });
}

function ShoppingListCard({
  list,
  meals,
  weekStart,
  token,
  householdId,
  currentWeekId,
  onOpenPrices,
}: ShoppingListCardProps) {
  const queryClient = useQueryClient();
  const { formatDate } = useFormatDate();
  const [isPickerOpen, setIsPickerOpen] = useState(false);

  const {
    data: items,
    isLoading: areItemsLoading,
    isError: areItemsError,
  } = useQuery({
    queryKey: ["shopping-items", list.id],
    queryFn: () => listShoppingItems(token, householdId, list.id),
    enabled: Boolean(token && householdId),
  });

  const [itemName, setItemName] = useState("");
  const [itemCategory, setItemCategory] = useState("");
  const [itemQuantity, setItemQuantity] = useState("1");
  const [itemUnit, setItemUnit] = useState("");
  const [itemPlannedEuro, setItemPlannedEuro] = useState("");
  const [itemActualEuro, setItemActualEuro] = useState("");
  const [itemMealId, setItemMealId] = useState("");
  const [openItemId, setOpenItemId] = useState<string | null>(null);

  // Suchen, Filtern, Sortieren geschieht im Browser: eine Einkaufsliste hat
  // Dutzende Zeilen, keine Tausende - ein Serverdurchgang je Tastendruck waere
  // hier nur Wartezeit.
  const [itemSearch, setItemSearch] = useState("");
  const [hidePurchased, setHidePurchased] = useState(false);
  // Vorgabe ist die Kategorie und nicht die Anlagereihenfolge: im Laden laeuft
  // man Regal fuer Regal ab, nicht in der Reihenfolge, in der der Wochenplan
  // die Zutaten ausgespuckt hat.
  const [itemSort, setItemSort] = useState<{ key: ShoppingSortKey; direction: SortDirection }>({
    key: "category",
    direction: "asc",
  });

  const toggleItemSort = (key: ShoppingSortKey) => {
    setItemSort((current) =>
      current.key === key
        ? { key, direction: current.direction === "asc" ? "desc" : "asc" }
        : { key, direction: "asc" },
    );
  };

  const visibleItems = useMemo(
    () => filterAndSortShoppingItems(items ?? [], itemSearch, hidePurchased, itemSort),
    [items, itemSearch, hidePurchased, itemSort],
  );
  const hiddenCount = (items?.length ?? 0) - visibleItems.length;
  const totalItems = items?.length ?? 0;
  const purchasedCount = (items ?? []).filter((item) => item.is_purchased).length;
  const missingPriceCount = (items ?? []).filter((item) => item.planned_price_minor == null).length;
  const itemGroups =
    itemSort.key === "category"
      ? Array.from(
          visibleItems.reduce((groups, item) => {
            const category = item.category?.trim() ?? "";
            const group = groups.get(category) ?? [];
            group.push(item);
            groups.set(category, group);
            return groups;
          }, new Map<string, ShoppingItem[]>()),
        )
      : [["", visibleItems] as const];

  const invalidateList = () => {
    void queryClient.invalidateQueries({ queryKey: ["shopping-items", list.id] });
    void queryClient.invalidateQueries({ queryKey: ["shopping-lists", currentWeekId] });
    void queryClient.invalidateQueries({ queryKey: ["meal-week-summary", currentWeekId] });
  };

  const createItemMutation = useMutation({
    mutationFn: (input: {
      shopping_list_id: string;
      name: string;
      category?: string;
      quantity?: string;
      unit?: string;
      planned_price_minor?: number;
      actual_price_minor?: number;
      meal_id?: string;
    }) => createShoppingItem(token, householdId, input),
    onSuccess: () => {
      invalidateList();
      setItemName("");
      setItemCategory("");
      setItemQuantity("1");
      setItemUnit("");
      setItemPlannedEuro("");
      setItemActualEuro("");
      setItemMealId("");
      setItemSearch("");
    },
  });

  const updateItemMutation = useMutation({
    mutationFn: (input: { itemId: string; patch: ShoppingItemUpdateInput }) =>
      updateShoppingItem(token, householdId, input.itemId, input.patch),
    onMutate: async ({ itemId, patch }) => {
      if (typeof patch.is_purchased !== "boolean") return;
      const key = ["shopping-items", list.id];
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient
        .getQueryData<ShoppingItem[]>(key)
        ?.find((item) => item.id === itemId)?.is_purchased;
      queryClient.setQueryData<ShoppingItem[]>(key, (current) =>
        current?.map((item) =>
          item.id === itemId ? { ...item, is_purchased: patch.is_purchased! } : item,
        ),
      );
      return { previous };
    },
    onError: (_error, { itemId }, context) => {
      if (context?.previous == null) return;
      queryClient.setQueryData<ShoppingItem[]>(["shopping-items", list.id], (current) =>
        current?.map((item) =>
          item.id === itemId ? { ...item, is_purchased: context.previous! } : item,
        ),
      );
    },
    onSuccess: invalidateList,
  });

  const commitItemField = (
    item: ShoppingItem,
    field: keyof ShoppingItemUpdateInput,
    rawValue: string | boolean,
  ) => {
    let value: string | number | boolean | null = rawValue;
    if (field === "planned_price_minor" || field === "actual_price_minor") {
      value = String(rawValue).trim() ? parseAmountToMinorUnits(String(rawValue)) : null;
      if (String(rawValue).trim() && value == null) return;
    } else if (field === "name") {
      value = String(rawValue).trim();
      if (!value) return;
    } else if (field === "quantity") {
      const quantity = String(rawValue).trim().replace(",", ".");
      if (!quantity || !Number.isFinite(Number(quantity)) || Number(quantity) <= 0) return;
      value = quantity;
    } else if (field === "category" || field === "unit" || field === "meal_id") {
      value = String(rawValue).trim() || null;
    }
    const previous = item[field as keyof ShoppingItem];
    if (value === previous || (value == null && previous == null)) return;
    updateItemMutation.mutate({ itemId: item.id, patch: { [field]: value } });
  };

  const deleteItemMutation = useMutation({
    mutationFn: (itemId: string) => deleteShoppingItem(token, householdId, itemId),
    onSuccess: invalidateList,
  });

  const linkMutation = useMutation({
    mutationFn: (transactionId: string) =>
      linkPurchase(token, householdId, list.id, { transaction_id: transactionId }),
    onSuccess: () => {
      invalidateList();
      setIsPickerOpen(false);
    },
  });

  const unlinkMutation = useMutation({
    mutationFn: (purchaseLinkId: string) => unlinkPurchase(token, householdId, purchaseLinkId),
    onSuccess: invalidateList,
  });

  // Die Liste loeschen raeumt per Fremdschluessel-Kaskade auch ihre Artikel
  // und Verknuepfungen ab - deshalb Rueckfrage mit Nennung der Anzahl.
  const deleteListMutation = useMutation({
    mutationFn: () => deleteShoppingList(token, householdId, list.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["shopping-lists", currentWeekId] });
      void queryClient.invalidateQueries({ queryKey: ["meal-week-summary", currentWeekId] });
    },
  });

  // Rein rechnerisch aus den Zutaten der geplanten Gerichte - keine KI, keine
  // Schaetzung. Was fehlt, meldet der Server als uebersprungene Mahlzeit.
  const fillMutation = useMutation({
    mutationFn: () => fillShoppingListFromMeals(token, householdId, list.id),
    onSuccess: invalidateList,
  });
  const fillResult = fillMutation.data;

  const { data: candidateTransactions } = useQuery<Transaction[]>({
    queryKey: ["transactions-picker", list.id, weekStart],
    queryFn: () =>
      listTransactions(token, householdId, {
        fromDate: addDays(weekStart, -3),
        toDate: addDays(weekStart, 10),
        limit: 50,
      }),
    enabled: isPickerOpen,
  });

  const linkedIds = new Set(list.linked_transactions.map((t) => t.id));
  const sortOptions: { key: ShoppingSortKey; label: string }[] = [
    { key: "category", label: "Kategorie" },
    { key: "name", label: "Artikel" },
    { key: "quantity", label: "Menge" },
    { key: "planned", label: "Planpreis" },
    { key: "actual", label: "Istpreis" },
    { key: "created", label: "Anlagereihenfolge" },
  ];

  const itemDraftQuantity = itemQuantity.trim().replace(",", ".");
  const itemDraftQuantityIsValid =
    Boolean(itemDraftQuantity) &&
    Number.isFinite(Number(itemDraftQuantity)) &&
    Number(itemDraftQuantity) > 0;
  const itemDraftPlanMinor = itemPlannedEuro.trim()
    ? parseAmountToMinorUnits(itemPlannedEuro)
    : null;
  const itemDraftActualMinor = itemActualEuro.trim()
    ? parseAmountToMinorUnits(itemActualEuro)
    : null;
  const itemDraftPricesAreValid =
    (!itemPlannedEuro.trim() || (itemDraftPlanMinor != null && itemDraftPlanMinor >= 0)) &&
    (!itemActualEuro.trim() || (itemDraftActualMinor != null && itemDraftActualMinor >= 0));

  const createItem = (event: React.FormEvent) => {
    event.preventDefault();
    if (
      !itemName.trim() ||
      !itemDraftQuantityIsValid ||
      !itemDraftPricesAreValid ||
      createItemMutation.isPending
    )
      return;
    createItemMutation.mutate({
      shopping_list_id: list.id,
      name: itemName.trim(),
      category: itemCategory.trim() || undefined,
      quantity: itemDraftQuantity,
      unit: itemUnit.trim() || undefined,
      planned_price_minor: itemDraftPlanMinor ?? undefined,
      actual_price_minor: itemDraftActualMinor ?? undefined,
      meal_id: itemMealId || undefined,
    });
  };

  return (
    <section className="food-shopping-card" aria-label={list.store || "Einkaufsliste"}>
      <header className="food-shopping-card__head">
        <div>
          <h3>{list.store || "Einkaufsliste"}</h3>
          <p className="food-section-hint">
            {list.status === "completed"
              ? "Abgeschlossen"
              : list.status === "shopping"
                ? "Im Einkauf"
                : "In Planung"}
            {" · "}Erstellt {formatCreatedAt(list.created_at)}
          </p>
        </div>
        <div className="food-shopping-card__totals">
          <div className="food-week-figure">
            <span>Geplant</span>
            <strong>{formatMinorUnitsAsEuro(list.planned_total_minor)}</strong>
          </div>
          <div className="food-week-figure">
            <span>Ausgegeben</span>
            <strong>{formatMinorUnitsAsEuro(list.actual_total_minor)}</strong>
          </div>
        </div>
        <button
          type="button"
          className="btn-primary"
          onClick={() => fillMutation.mutate()}
          disabled={fillMutation.isPending}
          title="Zutaten aller geplanten Gerichte dieser Woche übernehmen"
        >
          {fillMutation.isPending ? "Übernimmt …" : "Aus Wochenplan füllen"}
        </button>
      </header>

      {totalItems > 0 && (
        <div className="food-shopping-progress">
          <div>
            <strong>
              {purchasedCount} von {totalItems} gekauft
            </strong>
            <span className="food-section-hint">
              {totalItems - purchasedCount} offen
              {missingPriceCount > 0 && ` · ${missingPriceCount} ohne Planpreis`}
            </span>
            {missingPriceCount > 0 && (
              <button type="button" className="food-text-button" onClick={onOpenPrices}>
                Preise ergänzen
              </button>
            )}
          </div>
          <progress
            className="food-progress"
            max={totalItems}
            value={purchasedCount}
            aria-label="Einkaufsfortschritt"
          />
        </div>
      )}

      {fillMutation.isError && (
        <p className="food-fill-note food-fill-note--error" role="status">
          {describeError(fillMutation.error)}
        </p>
      )}
      {fillResult && (
        <p className="food-fill-note" role="status">
          {fillResult.created_items} neu, {fillResult.merged_items} aktualisiert — aus{" "}
          {fillResult.considered_meals}{" "}
          {fillResult.considered_meals === 1 ? "Gericht" : "Gerichten"}. Preise gelten für ganze
          Packungen.
          {fillResult.unpriced_items > 0 && (
            <> {fillResult.unpriced_items} Posten ohne Preis — im Reiter Preise hinterlegen.</>
          )}
          {fillResult.skipped_meals.length > 0 && (
            <> Ohne hinterlegte Zutaten übersprungen: {fillResult.skipped_meals.join(", ")}.</>
          )}
        </p>
      )}

      <form className="food-item-create" onSubmit={createItem}>
        <div className="food-create-grid food-create-grid--item">
          <FoodField label="Artikel">
            <input
              className="form-input"
              aria-label="Neuer Artikel: Artikel"
              value={itemName}
              placeholder="z. B. Äpfel"
              onChange={(e) => setItemName(e.target.value)}
              required
            />
          </FoodField>
          <FoodField label="Menge">
            <input
              inputMode="decimal"
              className="form-input form-input--mono"
              aria-label="Neuer Artikel: Menge"
              value={itemQuantity}
              onChange={(e) => setItemQuantity(e.target.value)}
            />
          </FoodField>
          <FoodField label="Einheit">
            <input
              className="form-input"
              aria-label="Neuer Artikel: Einheit"
              value={itemUnit}
              placeholder="Stk"
              onChange={(e) => setItemUnit(e.target.value)}
            />
          </FoodField>
          <button
            type="submit"
            className="btn-primary"
            disabled={
              !itemName.trim() ||
              !itemDraftQuantityIsValid ||
              !itemDraftPricesAreValid ||
              createItemMutation.isPending
            }
          >
            {createItemMutation.isPending ? "Wird angelegt …" : "+ Artikel"}
          </button>
        </div>
        <details className="food-optional-details">
          <summary>Weitere Angaben zum Artikel</summary>
          <div className="food-row-details">
            <FoodField label="Kategorie">
              <input
                className="form-input"
                aria-label="Neuer Artikel: Kategorie"
                value={itemCategory}
                placeholder="Gemüse"
                onChange={(e) => setItemCategory(e.target.value)}
              />
            </FoodField>
            <FoodField label="Planpreis (€)">
              <input
                inputMode="decimal"
                className="form-input"
                aria-label="Neuer Artikel: Planpreis"
                value={itemPlannedEuro}
                placeholder="optional"
                onChange={(e) => setItemPlannedEuro(e.target.value)}
              />
            </FoodField>
            <FoodField label="Istpreis (€)">
              <input
                inputMode="decimal"
                className="form-input"
                aria-label="Neuer Artikel: Istpreis"
                value={itemActualEuro}
                placeholder="optional"
                onChange={(e) => setItemActualEuro(e.target.value)}
              />
            </FoodField>
            <FoodField label="Mahlzeit">
              <select
                className="form-input"
                aria-label="Neuer Artikel: Mahlzeit"
                value={itemMealId}
                onChange={(e) => setItemMealId(e.target.value)}
              >
                <option value="">Keine</option>
                {meals.map((meal) => (
                  <option key={meal.id} value={meal.id}>
                    {meal.dish_name}
                  </option>
                ))}
              </select>
            </FoodField>
          </div>
        </details>
        {createItemMutation.isError && (
          <p className="food-field-error" role="alert">
            {describeError(createItemMutation.error)}
          </p>
        )}
        {(!itemDraftQuantityIsValid || !itemDraftPricesAreValid) && (
          <p className="food-field-error" role="alert">
            Bitte eine positive Menge und gültige Preise eingeben.
          </p>
        )}
      </form>

      <div className="food-filter-bar">
        <FoodSearch
          label="Einkaufsliste durchsuchen"
          value={itemSearch}
          onChange={setItemSearch}
          placeholder="Artikel oder Kategorie suchen"
        />
        <label className="food-toolbar-check">
          <input
            type="checkbox"
            checked={hidePurchased}
            onChange={(e) => setHidePurchased(e.target.checked)}
          />
          Gekauftes ausblenden
        </label>
        <span className="food-section-hint" role="status">
          {hiddenCount > 0
            ? `${visibleItems.length} von ${totalItems} Posten — ${hiddenCount} ausgeblendet`
            : `${visibleItems.length} Posten`}
        </span>
      </div>
      <div className="food-sort-bar" aria-label="Einkaufsliste sortieren">
        <span>Sortieren:</span>
        {sortOptions.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            className={`food-sort-button ${itemSort.key === key ? "food-sort-button--active" : ""}`}
            aria-label={`Nach ${label} sortieren`}
            aria-pressed={itemSort.key === key}
            onClick={() => toggleItemSort(key)}
          >
            {label}
            {itemSort.key === key && (
              <span aria-hidden="true">{itemSort.direction === "asc" ? " ↑" : " ↓"}</span>
            )}
          </button>
        ))}
      </div>

      {areItemsLoading && (
        <p className="food-list-message" role="status">
          Einkaufsliste wird geladen …
        </p>
      )}
      {areItemsError && (
        <p className="food-list-message food-field-error" role="alert">
          Artikel konnten nicht geladen werden.
        </p>
      )}
      {!areItemsLoading && !areItemsError && totalItems === 0 && (
        <p className="food-list-message">
          Noch keine Artikel. Übernimm die Zutaten aus dem Wochenplan oder füge einen Artikel hinzu.
        </p>
      )}
      {!areItemsLoading && !areItemsError && totalItems > 0 && visibleItems.length === 0 && (
        <p className="food-list-message">
          {hidePurchased && !itemSearch.trim() && purchasedCount === totalItems
            ? "Alles erledigt – alle Artikel sind gekauft."
            : "Kein Posten passt zur Suche bzw. ist noch offen."}
        </p>
      )}
      {visibleItems.length > 0 && (
        <div className="food-shopping-items">
          {itemGroups.map(([category, group]) => (
            <div className="food-shopping-group" key={category}>
              {itemSort.key === "category" && (
                <div className="food-shopping-group__head">
                  <strong>{category || "Ohne Kategorie"}</strong>
                  <span>
                    {group.filter((item) => !item.is_purchased).length} offen · {group.length}{" "}
                    Artikel
                  </span>
                </div>
              )}
              {group.map((item) => (
                <ShoppingItemRow
                  key={item.id}
                  item={item}
                  meals={meals}
                  showCategory={itemSort.key !== "category"}
                  expanded={openItemId === item.id}
                  onToggle={() => setOpenItemId(openItemId === item.id ? null : item.id)}
                  saving={
                    updateItemMutation.isPending && updateItemMutation.variables?.itemId === item.id
                  }
                  error={
                    updateItemMutation.isError && updateItemMutation.variables?.itemId === item.id
                  }
                  onCommit={commitItemField}
                  onDelete={(id) => deleteItemMutation.mutate(id)}
                />
              ))}
            </div>
          ))}
        </div>
      )}
      <details className="food-shopping-bookings">
        <summary>
          <strong>Verknüpfte Buchungen</strong>
          <span>
            {list.linked_transactions.length} · {formatMinorUnitsAsEuro(list.actual_total_minor)}
          </span>
        </summary>
        {list.linked_transactions.length === 0 && (
          <p className="food-section-hint">
            Noch keine Buchung verknüpft. Damit werden die tatsächlichen Wochenausgaben erfasst.
          </p>
        )}
        {list.linked_transactions.map((tx) => (
          <div key={tx.id} className="food-booking-row">
            <span>
              {formatDate(tx.booked_date)} · {tx.payee_label || "—"} ·{" "}
              <strong>{formatMinorUnitsAsEuro(tx.amount_minor)}</strong>
            </span>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => unlinkMutation.mutate(list.id)}
            >
              Entfernen
            </button>
          </div>
        ))}
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setIsPickerOpen((open) => !open)}
        >
          {isPickerOpen ? "Auswahl schließen" : "+ Buchung verknüpfen"}
        </button>
        {isPickerOpen && (
          <div className="food-booking-picker">
            {(candidateTransactions ?? [])
              .filter((tx) => !linkedIds.has(tx.id))
              .map((tx) => (
                <div key={tx.id} className="food-booking-row">
                  <span>
                    {formatDate(tx.booked_date)} · {tx.payee_label || "—"} ·{" "}
                    <strong>{formatMinorUnitsAsEuro(tx.amount_minor)}</strong>
                  </span>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={linkMutation.isPending}
                    onClick={() => linkMutation.mutate(tx.id)}
                  >
                    Verknüpfen
                  </button>
                </div>
              ))}
            {(candidateTransactions ?? []).filter((tx) => !linkedIds.has(tx.id)).length === 0 && (
              <p className="food-section-hint">Keine weiteren Buchungen im Zeitraum gefunden.</p>
            )}
          </div>
        )}
        {(linkMutation.isError || unlinkMutation.isError) && (
          <p className="food-field-error" role="alert">
            {describeError(linkMutation.error ?? unlinkMutation.error)}
          </p>
        )}
      </details>
      <footer className="food-shopping-card__foot">
        <button
          type="button"
          className="food-delete-button"
          aria-label={`Einkaufsliste ${list.store || "ohne Laden"} löschen`}
          disabled={deleteListMutation.isPending}
          onClick={() => {
            const detail = totalItems > 0 ? ` samt ${totalItems} Artikel` : "";
            const linked = list.linked_transactions.length;
            const linkNote =
              linked > 0
                ? ` ${linked} verknüpfte Buchung${linked === 1 ? "" : "en"} wird gelöst (die Buchung selbst bleibt).`
                : "";
            if (
              window.confirm(
                `Einkaufsliste „${list.store || "ohne Laden"}“${detail} wirklich löschen?${linkNote}`,
              )
            ) {
              deleteListMutation.mutate();
            }
          }}
        >
          {deleteListMutation.isPending ? "Löscht …" : "Liste löschen"}
        </button>
        {deleteListMutation.isError && (
          <p className="food-field-error" role="alert">
            {describeError(deleteListMutation.error)}
          </p>
        )}
      </footer>
    </section>
  );
}

function ShoppingItemRow({
  item,
  meals,
  showCategory,
  expanded,
  onToggle,
  saving,
  error,
  onCommit,
  onDelete,
}: {
  item: ShoppingItem;
  meals: Meal[];
  showCategory: boolean;
  expanded: boolean;
  onToggle: () => void;
  saving: boolean;
  error: boolean;
  onCommit: (
    item: ShoppingItem,
    field: keyof ShoppingItemUpdateInput,
    value: string | boolean,
  ) => void;
  onDelete: (id: string) => void;
}) {
  const fieldProps = (original: string) => ({
    "data-original": original,
    onKeyDown: handleCellKeyDown,
  });
  const mealName = meals.find((meal) => meal.id === item.meal_id)?.dish_name;
  return (
    <div
      className={`food-shopping-item ${item.is_purchased ? "food-shopping-item--purchased" : ""}`}
    >
      <div className="food-shopping-item__main">
        <label className="food-shopping-item__check">
          <input
            type="checkbox"
            aria-label={`${item.name} gekauft`}
            checked={item.is_purchased}
            disabled={saving}
            onChange={(e) => onCommit(item, "is_purchased", e.target.checked)}
          />
        </label>
        <div className="food-shopping-item__name">
          <textarea
            rows={1}
            className="food-cell-input food-cell-input--strong food-cell-input--name"
            aria-label={`${item.name}: Artikel`}
            title={item.name}
            defaultValue={item.name}
            onBlur={(e) =>
              onCommit(item, "name", e.currentTarget.value.replace(/\s*[\r\n]+\s*/g, " "))
            }
            {...fieldProps(item.name)}
          />
          {(showCategory || item.note || mealName) && (
            <span className="food-row-note">
              {[showCategory ? item.category || "Ohne Kategorie" : null, item.note, mealName]
                .filter(Boolean)
                .join(" · ")}
            </span>
          )}
        </div>
        <div
          className="food-shopping-item__quantity"
          aria-label={`${item.name}: Menge und Einheit`}
        >
          <strong>{formatQuantity(item.quantity)}</strong>
          <span>{item.unit || "Stk"}</span>
        </div>
        <div className="food-shopping-item__price">
          <span className="food-field__label">Plan</span>
          <strong>
            {item.planned_price_minor == null
              ? "—"
              : formatMinorUnitsAsEuro(item.planned_price_minor)}
          </strong>
          {item.actual_price_minor != null && (
            <small>Ist: {formatMinorUnitsAsEuro(item.actual_price_minor)}</small>
          )}
        </div>
        <button
          type="button"
          className="food-row-button food-row-detail-button"
          aria-label={`Details zu ${item.name}`}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {expanded ? "Weniger" : "Details"}
        </button>
      </div>
      {(saving || error) && (
        <p role="status" className={error ? "food-field-error" : "food-section-hint"}>
          {saving ? "Speichert …" : "Änderung konnte nicht gespeichert werden."}
        </p>
      )}
      {expanded && (
        <div className="food-row-details">
          <FoodField label="Kategorie">
            <input
              className="form-input"
              aria-label={`${item.name}: Kategorie`}
              defaultValue={item.category ?? ""}
              placeholder="Gemüse"
              {...fieldProps(item.category ?? "")}
              onBlur={(e) => onCommit(item, "category", e.currentTarget.value)}
            />
          </FoodField>
          <FoodField label="Menge">
            <input
              className="form-input form-input--mono"
              inputMode="decimal"
              aria-label={`${item.name}: Menge`}
              defaultValue={formatQuantity(item.quantity)}
              {...fieldProps(formatQuantity(item.quantity))}
              onBlur={(e) => onCommit(item, "quantity", e.currentTarget.value)}
            />
          </FoodField>
          <FoodField label="Einheit">
            <input
              className="form-input"
              aria-label={`${item.name}: Einheit`}
              defaultValue={item.unit ?? ""}
              {...fieldProps(item.unit ?? "")}
              onBlur={(e) => onCommit(item, "unit", e.currentTarget.value)}
            />
          </FoodField>
          <FoodField label="Planpreis (€)">
            <input
              className="form-input form-input--mono"
              inputMode="decimal"
              aria-label={`${item.name}: Planpreis`}
              defaultValue={amountDraft(item.planned_price_minor)}
              placeholder="—"
              {...fieldProps(amountDraft(item.planned_price_minor))}
              onBlur={(e) => onCommit(item, "planned_price_minor", e.currentTarget.value)}
            />
          </FoodField>
          <FoodField label="Istpreis (€)">
            <input
              className="form-input form-input--mono"
              inputMode="decimal"
              aria-label={`${item.name}: Istpreis`}
              defaultValue={amountDraft(item.actual_price_minor)}
              placeholder="—"
              {...fieldProps(amountDraft(item.actual_price_minor))}
              onBlur={(e) => onCommit(item, "actual_price_minor", e.currentTarget.value)}
            />
          </FoodField>
          <FoodField label={item.from_meal_plan ? "Bedarf aus Wochenplan" : "Notiz"}>
            <input
              className="form-input"
              aria-label={`${item.name}: Bedarf`}
              defaultValue={item.note ?? ""}
              {...fieldProps(item.note ?? "")}
              title={
                item.from_meal_plan
                  ? "Beim nächsten Abgleich mit dem Wochenplan wird der Bedarf aktualisiert"
                  : "Eigene Notiz"
              }
              onBlur={(e) => onCommit(item, "note", e.currentTarget.value)}
            />
          </FoodField>
          <FoodField label="Mahlzeit">
            <select
              className="form-input"
              aria-label={`${item.name}: Mahlzeit`}
              defaultValue={item.meal_id ?? ""}
              {...fieldProps(item.meal_id ?? "")}
              onBlur={(e) => onCommit(item, "meal_id", e.currentTarget.value)}
            >
              <option value="">Keine</option>
              {meals.map((meal) => (
                <option key={meal.id} value={meal.id}>
                  {meal.dish_name}
                </option>
              ))}
            </select>
          </FoodField>
          <button
            type="button"
            className="food-delete-button"
            aria-label={`${item.name} löschen`}
            onClick={() => onDelete(item.id)}
          >
            Löschen
          </button>
        </div>
      )}
    </div>
  );
}
