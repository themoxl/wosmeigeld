import { useContext, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { DetailPanel } from "../components/DetailPanel";
import { TheaDraftContext } from "../components/thea/theaDraftContext";
import {
  createWishlistItem,
  listGoals,
  listWishlistItems,
  startWishlistSavingsPlan,
  updateWishlistItem,
} from "../lib/api";
import { formatMinorUnitsAsEuro, parseAmountToMinorUnits } from "../lib/money";
import type {
  SavingsGoal,
  SavingsPlanningMode,
  TrafficLightStatus,
  WishlistItem,
  WishlistItemUpdateInput,
  WishlistStatus,
} from "../lib/types";
import "./wishlistPage.css";

const TRAFFIC_LIGHT_LABEL: Record<TrafficLightStatus, string> = {
  green: "Jetzt leistbar",
  yellow: "Bald leistbar",
  red: "Noch sparen",
};

const TRAFFIC_LIGHT_CLASS: Record<TrafficLightStatus, string> = {
  green: "status-badge--positive",
  yellow: "status-badge--highlight",
  red: "status-badge--error",
};

const WISHLIST_STATUS_LABELS: Record<WishlistStatus, string> = {
  open: "Offen",
  deferred: "Zurückgestellt",
  purchased: "Gekauft",
  archived: "Archiviert",
};

type WishlistFilter = WishlistStatus | "all";

function amountDraft(value: number): string {
  return (value / 100).toFixed(2).replace(".", ",");
}

function wishlistStatus(item: WishlistItem): WishlistStatus {
  // Alte API- und Cache-Antworten hatten noch keinen Lebenszyklus. Diese
  // Einträge entsprechen fachlich offenen Wünschen und werden überall so behandelt.
  return item.status ?? "open";
}

export function WishlistPage({ embedded = false }: { embedded?: boolean }) {
  const { selectedHouseholdId } = useHousehold();
  return <WishlistWorkspace key={selectedHouseholdId ?? "none"} embedded={embedded} />;
}

function WishlistWorkspace({ embedded }: { embedded: boolean }) {
  const { session } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const queryClient = useQueryClient();
  const askThea = useContext(TheaDraftContext);
  const mutationInFlight = useRef(false);

  const token = session?.access_token;
  const householdId = selectedHouseholdId ?? "";

  const [filter, setFilter] = useState<WishlistFilter>("open");
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<
    { kind: "add" } | { kind: "edit"; item: WishlistItem } | null
  >(null);
  const editingItem = editor?.kind === "edit" ? editor.item : null;
  const [name, setName] = useState("");
  const [priceEuro, setPriceEuro] = useState("");
  const [priority, setPriority] = useState(1);
  const [note, setNote] = useState("");
  const [goalId, setGoalId] = useState("");
  const [status, setStatus] = useState<WishlistStatus>("open");
  const [editorError, setEditorError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [planWish, setPlanWish] = useState<WishlistItem | null>(null);
  const [planMode, setPlanMode] = useState<SavingsPlanningMode>("target_date");
  const [planTargetDate, setPlanTargetDate] = useState("");
  const [planMonthlyEuro, setPlanMonthlyEuro] = useState("");
  const [planStartingEuro, setPlanStartingEuro] = useState("");
  const [planInclude, setPlanInclude] = useState(true);
  const [planError, setPlanError] = useState("");

  const {
    data: items,
    isLoading,
    isError,
  } = useQuery<WishlistItem[]>({
    queryKey: ["wishlist", householdId],
    queryFn: () => listWishlistItems(token!, householdId),
    enabled: Boolean(token && householdId),
  });

  const {
    data: goals,
    isLoading: goalsLoading,
    isError: goalsError,
  } = useQuery<SavingsGoal[]>({
    queryKey: ["goals", householdId],
    queryFn: () => listGoals(token!, householdId),
    enabled: Boolean(token && householdId),
  });

  const allItems = items ?? [];
  const openItems = allItems.filter((item) => wishlistStatus(item) === "open");
  const searchTerm = search.trim().toLocaleLowerCase("de");
  const filteredItems = [...allItems]
    .filter((item) => filter === "all" || wishlistStatus(item) === filter)
    .filter(
      (item) =>
        !searchTerm ||
        [item.name, item.note ?? ""].some((value) =>
          value.toLocaleLowerCase("de").includes(searchTerm),
        ),
    )
    .sort((a, b) => a.priority - b.priority);
  const filterCounts: Record<WishlistFilter, number> = {
    open: openItems.length,
    deferred: allItems.filter((item) => wishlistStatus(item) === "deferred").length,
    purchased: allItems.filter((item) => wishlistStatus(item) === "purchased").length,
    archived: allItems.filter((item) => wishlistStatus(item) === "archived").length,
    all: allItems.length,
  };
  const newItemGoals = (goals ?? []).filter((goal) => goal.status !== "cancelled");
  const totalValueMinor = openItems.reduce((sum, item) => sum + item.price_minor, 0);
  const affordableCount = openItems.filter((item) => item.buy_traffic_light === "green").length;
  const linkedGoalCount = openItems.filter(
    (item) => item.goal_id && newItemGoals.some((goal) => goal.id === item.goal_id),
  ).length;

  const createMutation = useMutation({
    mutationFn: (input: {
      name: string;
      price_minor: number;
      priority: number;
      note?: string;
      goal_id?: string;
    }) => createWishlistItem(token!, householdId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["wishlist", householdId] });
      setEditor(null);
      setFilter("open");
      setSearch("");
      setFeedback("Wunsch hinzugefügt.");
    },
    onSettled: () => {
      mutationInFlight.current = false;
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ itemId, patch }: { itemId: string; patch: WishlistItemUpdateInput }) =>
      updateWishlistItem(token!, householdId, itemId, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["wishlist", householdId] });
      setEditor(null);
      setFeedback("Änderungen gespeichert.");
    },
    onSettled: () => {
      mutationInFlight.current = false;
    },
  });

  const startPlanMutation = useMutation({
    mutationFn: (input: {
      itemId: string;
      householdId: string;
      planning_mode: SavingsPlanningMode;
      target_date: string | null;
      monthly_contribution_minor: number | null;
      starting_amount_minor: number;
      include_in_planning: boolean;
    }) =>
      startWishlistSavingsPlan(token!, input.householdId, input.itemId, {
        planning_mode: input.planning_mode,
        target_date: input.target_date,
        monthly_contribution_minor: input.monthly_contribution_minor,
        starting_amount_minor: input.starting_amount_minor,
        include_in_planning: input.include_in_planning,
      }),
    onSuccess: (_, { householdId: scopeId, itemId }) => {
      void queryClient.invalidateQueries({ queryKey: ["wishlist", scopeId] });
      void queryClient.invalidateQueries({ queryKey: ["goals", scopeId] });
      void queryClient.invalidateQueries({ queryKey: ["budget", scopeId] });
      setPlanWish((open) => (open?.id === itemId ? null : open));
      setPlanTargetDate("");
      setPlanMonthlyEuro("");
      setPlanStartingEuro("");
      setPlanError("");
      setFeedback("Spartopf angelegt und mit dem Wunsch verknüpft.");
    },
    onSettled: () => {
      mutationInFlight.current = false;
    },
  });

  const isSaving = createMutation.isPending || updateMutation.isPending;
  const openEditor = (item?: WishlistItem) => {
    if (editor || planWish || mutationInFlight.current || isSaving || startPlanMutation.isPending)
      return;
    createMutation.reset();
    updateMutation.reset();
    setPlanWish(null);
    setFeedback("");
    setName(item?.name ?? "");
    setPriceEuro(item ? amountDraft(item.price_minor) : "");
    setPriority(item?.priority ?? 1);
    setNote(item?.note ?? "");
    setGoalId(item?.goal_id ?? "");
    setStatus(item ? wishlistStatus(item) : "open");
    setEditorError("");
    setEditor(item ? { kind: "edit", item } : { kind: "add" });
  };

  const closeEditor = () => {
    if (!isSaving && !mutationInFlight.current) setEditor(null);
  };

  const handleSave = (event: React.FormEvent) => {
    event.preventDefault();
    if (mutationInFlight.current || isSaving || !editor || !token || !householdId) return;
    const normalizedName = name.trim();
    const priceMinor = parseAmountToMinorUnits(priceEuro);

    if (!normalizedName) {
      setEditorError("Bezeichnung fehlt");
      return;
    }
    if (priceMinor == null || priceMinor <= 0) {
      setEditorError("Preis ungültig");
      return;
    }
    if (!Number.isInteger(priority) || priority < 1 || priority > 5) {
      setEditorError("Priorität 1–5");
      return;
    }

    setEditorError("");
    if (editingItem) {
      const patch: WishlistItemUpdateInput = {};
      if (normalizedName !== editingItem.name) patch.name = normalizedName;
      if (priceMinor !== editingItem.price_minor) patch.price_minor = priceMinor;
      if (priority !== editingItem.priority) patch.priority = priority;
      if ((note.trim() || null) !== (editingItem.note || null)) patch.note = note.trim() || null;
      if ((goalId || null) !== (editingItem.goal_id || null)) patch.goal_id = goalId || null;
      if (status !== wishlistStatus(editingItem)) patch.status = status;
      if (Object.keys(patch).length) {
        mutationInFlight.current = true;
        updateMutation.mutate({ itemId: editingItem.id, patch });
      } else setEditor(null);
      return;
    }
    mutationInFlight.current = true;
    createMutation.mutate({
      name: normalizedName,
      price_minor: priceMinor,
      priority,
      note: note.trim() || undefined,
      goal_id: goalId || undefined,
    });
  };

  const handleStartPlan = (event: React.FormEvent) => {
    event.preventDefault();
    if (
      !planWish ||
      mutationInFlight.current ||
      startPlanMutation.isPending ||
      !token ||
      !householdId
    )
      return;
    const monthlyMinor = planMonthlyEuro.trim() ? parseAmountToMinorUnits(planMonthlyEuro) : null;
    const startingMinor = planStartingEuro.trim() ? parseAmountToMinorUnits(planStartingEuro) : 0;
    if (startingMinor == null || startingMinor < 0) {
      setPlanError("Bereits gespart ist ungültig");
      return;
    }
    if (planMode === "target_date" && !planTargetDate) {
      setPlanError("Bitte ein Zieldatum wählen");
      return;
    }
    if (planMode === "monthly_amount" && (monthlyMinor == null || monthlyMinor <= 0)) {
      setPlanError("Bitte einen positiven Monatsbetrag angeben");
      return;
    }
    setPlanError("");
    mutationInFlight.current = true;
    startPlanMutation.mutate({
      itemId: planWish.id,
      householdId,
      planning_mode: planMode,
      target_date: planMode === "target_date" ? planTargetDate : null,
      monthly_contribution_minor: planMode === "monthly_amount" ? monthlyMinor : null,
      starting_amount_minor: startingMinor,
      include_in_planning: planInclude,
    });
  };

  const panelOpen = Boolean(editor || planWish);
  const goalOptions = (goals ?? []).filter(
    (goal) => goal.status !== "cancelled" || goal.id === editingItem?.goal_id,
  );
  const fieldLabelPrefix = editingItem?.name ?? "Neuer Wunsch";

  return (
    <section className={`goals-page wishlist-page ${embedded ? "goals-page--embedded" : "page"}`}>
      {!embedded && (
        <div className="page-header">
          <div>
            <h1 className="page-heading">Wunschliste</h1>
            <p className="placeholder-note">
              Wünsche sammeln, priorisieren und gezielt darauf sparen.
            </p>
          </div>
        </div>
      )}

      <div
        className="metric-grid wishlist-metrics"
        aria-label="Kennzahlen der offenen Wunschliste"
        aria-busy={isLoading}
      >
        <div className="card metric-card">
          <span className="metric-label">Offener Wunschwert</span>
          <strong className="metric-value">
            {isLoading || isError ? "—" : formatMinorUnitsAsEuro(totalValueMinor)}
          </strong>
        </div>
        <div className="card metric-card">
          <span className="metric-label">Rechnerisch leistbar</span>
          <strong className="metric-value wishlist-positive">
            {isLoading || isError ? "—" : affordableCount}
          </strong>
          <span className="metric-hint">Keine bestätigte Rücklage</span>
        </div>
        <div className="card metric-card">
          <span className="metric-label">Mit Sparziel</span>
          <strong className="metric-value">
            {isLoading || isError || goalsLoading || goalsError ? "—" : linkedGoalCount}
          </strong>
        </div>
        <div className="card metric-card">
          <span className="metric-label">Offene Wünsche</span>
          <strong className="metric-value">{isLoading || isError ? "—" : openItems.length}</strong>
        </div>
      </div>

      <section className="wishlist-ledger" aria-labelledby="wishlist-ledger-title">
        <header className="wishlist-toolbar">
          <div>
            <h2 id="wishlist-ledger-title" className="goal-section-title">
              Meine Wünsche
            </h2>
            <p className="goal-section-hint">
              Priorität 1 ist am wichtigsten. Die Kaufampel ist eine rechnerische Orientierung.
            </p>
          </div>
          <div className="wishlist-actions">
            {askThea && (
              <button
                type="button"
                className="btn-secondary"
                disabled={panelOpen}
                onClick={() =>
                  askThea(
                    "Hilf mir, meine offenen Wünsche anhand der Prioritäten, der verknüpften Sparziele und des verfügbaren Monatsbudgets sinnvoll einzuordnen. Zeige Optionen und die jeweiligen Zielkonflikte, ohne etwas zu ändern.",
                  )
                }
              >
                ✦ Thea fragen
              </button>
            )}
            <button
              type="button"
              className="btn-primary"
              aria-haspopup="dialog"
              disabled={panelOpen || !householdId || !token}
              onClick={() => openEditor()}
            >
              + Neuer Wunsch
            </button>
          </div>
        </header>
        <div className="wishlist-controls">
          <div
            className="direction-toggle goal-filter-toggle"
            role="group"
            aria-label="Wünsche filtern"
          >
            {(
              [
                ["open", "Offen"],
                ["deferred", "Zurückgestellt"],
                ["purchased", "Gekauft"],
                ["archived", "Archiviert"],
                ["all", "Alle"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`direction-btn ${filter === value ? "direction-btn--active" : ""}`}
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
              >
                {label} ({filterCounts[value]})
              </button>
            ))}
          </div>
          <input
            type="search"
            aria-label="Wünsche durchsuchen"
            className="field-input wishlist-search"
            placeholder="Wunsch suchen …"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        {feedback && (
          <p className="wishlist-feedback" role="status">
            {feedback}
          </p>
        )}
        {isLoading ? (
          <div className="card wishlist-empty" role="status">
            Wunschliste wird geladen …
          </div>
        ) : isError ? (
          <div className="card wishlist-empty status-error" role="alert">
            Wunschliste konnte nicht geladen werden.
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="card wishlist-empty">
            <strong>
              {searchTerm ? "Keine passenden Wünsche" : "Keine Wünsche in dieser Ansicht"}
            </strong>
            <span>
              {searchTerm
                ? "Versuche einen anderen Suchbegriff."
                : "Hier kannst du Ideen sammeln, ohne gleich einen Sparplan anzulegen."}
            </span>
            {searchTerm && (
              <button type="button" className="btn-secondary" onClick={() => setSearch("")}>
                Suche zurücksetzen
              </button>
            )}
            {!searchTerm && filter === "open" && (
              <button
                type="button"
                className="btn-primary"
                disabled={panelOpen || !householdId || !token}
                onClick={() => openEditor()}
              >
                Wunsch hinzufügen
              </button>
            )}
          </div>
        ) : (
          <div className="wishlist-table-wrap">
            <table className="wishlist-table" aria-label="Wunschliste">
              <thead>
                <tr>
                  <th scope="col">Wunsch</th>
                  <th scope="col" className="wishlist-price-heading">
                    Preis
                  </th>
                  <th scope="col">Priorität</th>
                  <th scope="col">Status</th>
                  <th scope="col">Sparziel &amp; Kaufampel</th>
                  <th scope="col">
                    <span className="wishlist-visually-hidden">Aktionen</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => {
                  const itemStatus = wishlistStatus(item);
                  const linkedGoal = (goals ?? []).find((goal) => goal.id === item.goal_id);
                  const hasActiveLinkedGoal = Boolean(
                    linkedGoal && linkedGoal.status !== "cancelled",
                  );
                  const canStartPlan =
                    (itemStatus === "open" || itemStatus === "deferred") &&
                    !hasActiveLinkedGoal &&
                    (!item.goal_id || Boolean(goals));
                  const selected = editingItem?.id === item.id || planWish?.id === item.id;
                  return (
                    <tr key={item.id} className={selected ? "wishlist-row--selected" : undefined}>
                      <td className="wishlist-identity">
                        <button
                          type="button"
                          className="wishlist-title-button"
                          aria-label={`${item.name}: Details öffnen`}
                          aria-haspopup="dialog"
                          disabled={panelOpen}
                          onClick={() => openEditor(item)}
                        >
                          {item.name}
                        </button>
                        {item.note && (
                          <span className="wishlist-note-preview" title={item.note}>
                            {item.note}
                          </span>
                        )}
                      </td>
                      <td className="wishlist-price" data-label="Preis">
                        {formatMinorUnitsAsEuro(item.price_minor)}
                      </td>
                      <td className="wishlist-priority" data-label="Priorität">
                        <span
                          className={`wishlist-priority-value ${item.priority <= 2 ? "wishlist-priority-value--high" : ""}`}
                          aria-label={`Priorität ${item.priority} von 5`}
                        >
                          {item.priority}
                        </span>
                      </td>
                      <td className="wishlist-status" data-label="Status">
                        <span
                          className={`status-badge ${itemStatus === "purchased" ? "status-badge--positive" : itemStatus === "open" ? "status-badge--highlight" : "status-badge--neutral"}`}
                        >
                          {WISHLIST_STATUS_LABELS[itemStatus]}
                        </span>
                      </td>
                      <td className="wishlist-funding" data-label="Sparziel">
                        <span className="wishlist-goal-name">
                          {linkedGoal
                            ? `${linkedGoal.name}${linkedGoal.status === "cancelled" ? " (Archiviert)" : ""}`
                            : item.goal_id
                              ? goalsLoading
                                ? "Sparziel wird geladen …"
                                : "Sparziel nicht verfügbar"
                              : "Kein Sparziel"}
                        </span>
                        <span
                          className={`status-badge goal-traffic-badge ${TRAFFIC_LIGHT_CLASS[item.buy_traffic_light]}`}
                          title="Rechnerische Orientierung aus Monatsbudget und Sparziel – keine bestätigte Rücklage."
                        >
                          <span className="goal-traffic-dot" aria-hidden="true" />
                          {TRAFFIC_LIGHT_LABEL[item.buy_traffic_light]}
                        </span>
                      </td>
                      <td className="wishlist-row-actions">
                        {canStartPlan && (
                          <button
                            type="button"
                            className="btn-secondary wishlist-plan-button"
                            aria-haspopup="dialog"
                            aria-expanded={planWish?.id === item.id}
                            disabled={panelOpen || startPlanMutation.isPending}
                            onClick={() => {
                              if (
                                panelOpen ||
                                mutationInFlight.current ||
                                startPlanMutation.isPending
                              )
                                return;
                              startPlanMutation.reset();
                              setPlanWish(item);
                              setPlanMode("target_date");
                              setPlanTargetDate("");
                              setPlanMonthlyEuro("");
                              setPlanStartingEuro("");
                              setPlanInclude(true);
                              setPlanError("");
                              setFeedback("");
                            }}
                          >
                            Sparplan starten
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-secondary"
                          aria-label={`${item.name} bearbeiten`}
                          aria-haspopup="dialog"
                          aria-expanded={editingItem?.id === item.id}
                          disabled={panelOpen}
                          onClick={() => openEditor(item)}
                        >
                          Bearbeiten
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {editor && (
        <DetailPanel
          title={editingItem ? "Wunsch bearbeiten" : "Neuer Wunsch"}
          subtitle={editingItem?.name ?? "Noch kein Kauf und kein Sparplan – nur eine Idee."}
          onClose={closeEditor}
        >
          <form className="goal-modal-form wishlist-editor" onSubmit={handleSave} noValidate>
            <label className="field-label">
              Bezeichnung
              <input
                className="field-input"
                aria-label={`${fieldLabelPrefix}: Bezeichnung`}
                placeholder="z. B. Neues Fahrrad"
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={isSaving}
              />
            </label>
            <div className="goal-modal-grid">
              <label className="field-label">
                Geschätzter Preis
                <input
                  className="field-input goal-cell-input--mono"
                  inputMode="decimal"
                  aria-label={`${fieldLabelPrefix}: Preis`}
                  placeholder="0,00"
                  value={priceEuro}
                  onChange={(event) => setPriceEuro(event.target.value)}
                  disabled={isSaving}
                />
              </label>
              <label className="field-label">
                Priorität (1–5)
                <input
                  className="field-input"
                  type="number"
                  min={1}
                  max={5}
                  aria-label={`${fieldLabelPrefix}: Priorität`}
                  value={priority}
                  onChange={(event) => setPriority(Number(event.target.value))}
                  disabled={isSaving}
                />
              </label>
            </div>
            {editingItem && (
              <label className="field-label">
                Status
                <select
                  className="field-input"
                  aria-label={`${fieldLabelPrefix}: Status`}
                  value={status}
                  onChange={(event) => setStatus(event.target.value as WishlistStatus)}
                  disabled={isSaving}
                >
                  {(Object.keys(WISHLIST_STATUS_LABELS) as WishlistStatus[]).map((value) => (
                    <option key={value} value={value}>
                      {WISHLIST_STATUS_LABELS[value]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="field-label">
              Sparziel (optional)
              <select
                className="field-input"
                aria-label={`${fieldLabelPrefix}: Sparziel`}
                value={goalId}
                disabled={isSaving}
                onChange={(event) => setGoalId(event.target.value)}
              >
                <option value="">Kein Sparziel</option>
                {editingItem?.goal_id &&
                  !goalOptions.some((goal) => goal.id === editingItem.goal_id) && (
                    <option value={editingItem.goal_id}>Sparziel nicht verfügbar</option>
                  )}
                {goalOptions.map((goal) => (
                  <option value={goal.id} key={goal.id}>
                    {goal.name}
                    {goal.status === "cancelled" ? " (Archiviert)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className="field-label">
              Notiz (optional)
              <textarea
                className="field-input wishlist-note-field"
                aria-label={`${fieldLabelPrefix}: Notiz`}
                rows={3}
                placeholder="Modell, Link, Gedanken oder Wünsche …"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                disabled={isSaving}
              />
            </label>
            <p className="goal-form-hint">
              Die Wunschliste löst keine Buchung aus. Ein verknüpfter Spartopf bleibt eigenständig.
            </p>
            {(editorError || createMutation.isError || updateMutation.isError) && (
              <p className="goal-form-error" role="alert">
                {editorError ||
                  (editingItem ? "Speichern fehlgeschlagen" : "Anlegen fehlgeschlagen")}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={closeEditor}
                disabled={isSaving}
              >
                Abbrechen
              </button>
              <button type="submit" className="btn-primary" disabled={isSaving}>
                {isSaving
                  ? "Wird gespeichert …"
                  : editingItem
                    ? "Änderungen speichern"
                    : "+ Hinzufügen"}
              </button>
            </div>
          </form>
        </DetailPanel>
      )}
      {planWish && (
        <DetailPanel
          title={`Sparplan für ${planWish.name}`}
          subtitle={`Zielbetrag ${formatMinorUnitsAsEuro(planWish.price_minor)} · Kalkulatorisch`}
          onClose={() => {
            if (!startPlanMutation.isPending && !mutationInFlight.current) setPlanWish(null);
          }}
        >
          <form className="goal-modal-form" onSubmit={handleStartPlan}>
            <div className="goal-modal-grid">
              <label className="field-label">
                Planungsart
                <select
                  className="field-input"
                  value={planMode}
                  disabled={startPlanMutation.isPending}
                  onChange={(event) => setPlanMode(event.target.value as SavingsPlanningMode)}
                >
                  <option value="target_date">Zieltermin vorgeben</option>
                  <option value="monthly_amount">Monatsbetrag vorgeben</option>
                </select>
              </label>
              {planMode === "target_date" ? (
                <label className="field-label">
                  Zieldatum
                  <input
                    type="date"
                    className="field-input"
                    value={planTargetDate}
                    disabled={startPlanMutation.isPending}
                    onChange={(event) => setPlanTargetDate(event.target.value)}
                  />
                </label>
              ) : (
                <label className="field-label">
                  Monatsbetrag
                  <input
                    className="field-input goal-cell-input--mono"
                    inputMode="decimal"
                    placeholder="50,00"
                    value={planMonthlyEuro}
                    disabled={startPlanMutation.isPending}
                    onChange={(event) => setPlanMonthlyEuro(event.target.value)}
                  />
                </label>
              )}
              <label className="field-label">
                Bereits gespart
                <input
                  className="field-input goal-cell-input--mono"
                  inputMode="decimal"
                  placeholder="0,00"
                  value={planStartingEuro}
                  disabled={startPlanMutation.isPending}
                  onChange={(event) => setPlanStartingEuro(event.target.value)}
                />
              </label>
            </div>
            <label className="planning-checkbox">
              <input
                type="checkbox"
                checked={planInclude}
                disabled={startPlanMutation.isPending}
                onChange={(event) => setPlanInclude(event.target.checked)}
              />
              Im Monatsplan berücksichtigen
            </label>
            <p className="goal-form-hint">
              Der Sparplan ist kalkulatorisch. Es entsteht keine Ausgabe oder Überweisung.
            </p>
            {(planError || startPlanMutation.isError) && (
              <p className="goal-form-error" role="alert">
                {planError || "Sparplan konnte nicht angelegt werden."}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={startPlanMutation.isPending}
                onClick={() => {
                  if (!mutationInFlight.current) setPlanWish(null);
                }}
              >
                Abbrechen
              </button>
              <button type="submit" className="btn-primary" disabled={startPlanMutation.isPending}>
                {startPlanMutation.isPending ? "Wird gestartet …" : "Spartopf anlegen"}
              </button>
            </div>
          </form>
        </DetailPanel>
      )}
    </section>
  );
}
