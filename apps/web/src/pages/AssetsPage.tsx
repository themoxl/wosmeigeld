import { Fragment, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { useFormatDate } from "../hooks/useProfile";
import { Modal } from "../components/Modal";
import { EntityDocuments } from "../components/documents/EntityDocuments";
import { TheaPromptButton } from "../components/thea/TheaPromptButton";
import {
  createAssetOrDebt,
  deleteAssetOrDebt,
  getDebtPlan,
  getNetWorthReport,
  listAssetValuations,
  listAssetsAndDebts,
  updateAssetOrDebt,
} from "../lib/api";
import { formatMinorUnitsAsEuro, parseAmountToMinorUnits } from "../lib/money";
import type {
  AssetClass,
  AssetDebt,
  AssetDebtCreateInput,
  AssetDebtUpdateInput,
  AssetType,
  AssetValuation,
  NetWorthReportResponse,
} from "../lib/types";
import "./assetsDebtsPage.css";

const ASSET_CLASS_LABELS: Record<AssetClass, string> = {
  real_estate: "Immobilie",
  vehicle: "Fahrzeug",
  depot: "Depot",
  cash: "Bargeld / Konto",
  loan: "Kredit",
  credit: "Kreditkarte",
  other: "Sonstiges",
};

const CLASS_OPTIONS: Record<AssetType, AssetClass[]> = {
  asset: ["real_estate", "vehicle", "depot", "cash", "other"],
  debt: ["loan", "credit", "other"],
};

const money = formatMinorUnitsAsEuro;
const amountDraft = (value: number) => (value / 100).toFixed(2).replace(".", ",");
const percent = (value: number) =>
  `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 }).format(value)} %`;

function classLabel(value: string): string {
  return ASSET_CLASS_LABELS[value as AssetClass] ?? value;
}

function formatPayoff(item: AssetDebt) {
  if (item.current_value_minor === 0) return "Getilgt";
  if (item.payoff_months_projected != null) return `${item.payoff_months_projected} Mon.`;
  return item.monthly_payment_minor > 0 ? "Keine Prognose" : "Keine Rate";
}

function NetWorthOverview({
  report,
  type,
  items,
  itemsLoaded,
  reportError,
  onRetry,
}: {
  report?: NetWorthReportResponse;
  type: AssetType;
  items: AssetDebt[];
  itemsLoaded: boolean;
  reportError: boolean;
  onRetry: () => void;
}) {
  const isDebt = type === "debt";
  const totalAssets = report?.total_assets_minor;
  const totalDebts = report?.total_debts_minor;
  const netWorth = report?.net_worth_minor;
  const figures = [
    { label: "Vermögen gesamt", value: totalAssets, kind: "positive" },
    { label: "Schulden gesamt", value: totalDebts, kind: "debt" },
  ];
  const largest = Math.max(totalAssets ?? 0, totalDebts ?? 0, 1);
  const classes = Object.entries((isDebt ? report?.debts_by_class : report?.assets_by_class) ?? {})
    .filter(([, value]) => value > 0)
    .sort(([, a], [, b]) => b - a);
  const classTotal = classes.reduce((sum, [, value]) => sum + value, 0);
  const recorded = items.reduce((sum, item) => sum + item.current_value_minor, 0);
  const monthlyTotal = items.reduce((sum, item) => sum + item.monthly_payment_minor, 0);

  return (
    <div className="wealth-overview" aria-label="Finanzlage im Überblick">
      <section className="card wealth-net-worth" aria-labelledby="wealth-net-worth-title">
        <div className="wealth-kpi-heading">
          <div>
            <h2 id="wealth-net-worth-title">Nettovermögen</h2>
            <strong
              className={`wealth-net-value ${netWorth !== undefined && netWorth < 0 ? "transaction-amount--negative" : netWorth !== undefined ? "transaction-amount--positive" : ""}`}
            >
              {netWorth === undefined || reportError ? "—" : money(netWorth)}
            </strong>
            <p>Vermögen minus Schulden · inklusive Kontensalden</p>
          </div>
          <Link to="/konten" className="wealth-link">
            Konten ansehen →
          </Link>
        </div>
        {reportError ? (
          <div className="wealth-report-error" role="alert">
            Nettovermögen konnte nicht geladen werden.
            <button type="button" className="btn-secondary" onClick={onRetry}>
              Neu laden
            </button>
          </div>
        ) : (
          <div className="wealth-balances">
            {figures.map(({ label, value, kind }) => (
              <div key={label} className={`wealth-balance wealth-balance--${kind}`}>
                <div>
                  <span>{label}</span>
                  <strong>{value === undefined ? "—" : money(value)}</strong>
                </div>
                {value !== undefined && (
                  <div className="wealth-bar" aria-hidden="true">
                    <span
                      style={{ width: `${Math.max(0, Math.min(value / largest, 1)) * 100}%` }}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="wealth-recorded-summary">
          <div>
            <span>{isDebt ? "Erfasste Restschulden" : "Erfasste Vermögenswerte"}</span>
            <strong>{itemsLoaded ? money(recorded) : "—"}</strong>
            <small>
              {itemsLoaded
                ? `${items.length} ${items.length === 1 ? "Position" : "Positionen"}`
                : "Positionen werden geladen"}
            </small>
          </div>
          {isDebt && (
            <div>
              <span>Monatliche Raten</span>
              <strong>{itemsLoaded ? money(monthlyTotal) : "—"}</strong>
              <small>Nur erfasste Schuldenpositionen</small>
            </div>
          )}
        </div>
      </section>
      <section className="card wealth-mix" aria-labelledby="wealth-mix-title">
        <div className="wealth-section-heading">
          <h2 id="wealth-mix-title">{isDebt ? "Schulden nach Art" : "Vermögensaufteilung"}</h2>
          <span className="wealth-muted">Gesamtbericht</span>
        </div>
        {reportError ? (
          <p className="wealth-muted">Aufteilung nicht verfügbar.</p>
        ) : !report ? (
          <p className="wealth-muted">Aufteilung wird geladen …</p>
        ) : classes.length === 0 ? (
          <p className="wealth-muted">Noch keine Beträge vorhanden.</p>
        ) : (
          <ul className="wealth-mix-list">
            {classes.map(([assetClass, value], index) => (
              <li key={assetClass}>
                <div className="wealth-mix-caption">
                  <span>{classLabel(assetClass)}</span>
                  <strong>{money(value)}</strong>
                  <span>{Math.round((value / classTotal) * 100)} %</span>
                </div>
                <div className="wealth-bar" aria-hidden="true">
                  <span
                    className={`wealth-mix-bar wealth-mix-bar--${index % 3}`}
                    style={{ width: `${(value / classTotal) * 100}%` }}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function ValuationHistory({ item, columnCount }: { item: AssetDebt; columnCount: number }) {
  const { session } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const { formatDate } = useFormatDate();
  const token = session?.access_token;
  const householdId = selectedHouseholdId ?? "";
  const {
    data: valuations,
    isLoading,
    isError,
    refetch,
  } = useQuery<AssetValuation[]>({
    queryKey: ["asset-valuations", householdId, item.id],
    queryFn: () => listAssetValuations(token!, householdId, item.id),
    enabled: Boolean(token && householdId),
  });
  const latest = valuations?.[0];
  const previous = valuations?.[1];
  const change = latest && previous ? latest.value_minor - previous.value_minor : null;

  return (
    <tr className="wealth-history-row">
      <td colSpan={columnCount}>
        <div className="wealth-history-panel" aria-label={`Wertverlauf für ${item.name}`}>
          <div className="wealth-section-heading">
            <h3>Wertverlauf</h3>
            {change !== null && (
              <span
                className={`wealth-change ${change === 0 ? "" : (item.type === "debt" ? change < 0 : change > 0) ? "transaction-amount--positive" : "transaction-amount--negative"}`}
              >
                {change > 0 ? "+" : ""}
                {money(change)} seit letzter Bewertung
              </span>
            )}
          </div>
          {isLoading && <p className="wealth-muted">Wertverlauf wird geladen …</p>}
          {isError && (
            <p className="status-error" role="alert">
              Wertverlauf konnte nicht geladen werden.{" "}
              <button type="button" className="btn-secondary" onClick={() => void refetch()}>
                Erneut laden
              </button>
            </p>
          )}
          {!isLoading && !isError && (valuations?.length ?? 0) === 0 && (
            <p className="wealth-muted">Noch keine Bewertung erfasst.</p>
          )}
          {valuations && valuations.length > 0 && (
            <ul className="wealth-history-list">
              {valuations.map((valuation) => (
                <li key={valuation.id}>
                  <time dateTime={valuation.valued_on}>{formatDate(valuation.valued_on)}</time>
                  <strong>{money(valuation.value_minor)}</strong>
                </li>
              ))}
            </ul>
          )}
        </div>
      </td>
    </tr>
  );
}

interface ItemDraft {
  name: string;
  assetClass: AssetClass;
  valueEuro: string;
  interestRate: string;
  monthlyPaymentEuro: string;
}

function itemDraft(type: AssetType, item?: AssetDebt): ItemDraft {
  return {
    name: item?.name ?? "",
    assetClass: item?.asset_class ?? (type === "debt" ? "loan" : "cash"),
    valueEuro: item ? amountDraft(item.current_value_minor) : "",
    interestRate: item ? String(item.interest_rate_percent).replace(".", ",") : "",
    monthlyPaymentEuro: item ? amountDraft(item.monthly_payment_minor) : "",
  };
}

function ItemEditor({
  type,
  item,
  onClose,
  onSave,
  busy,
  failure,
}: {
  type: AssetType;
  item?: AssetDebt;
  onClose: () => void;
  onSave: (input: AssetDebtCreateInput | AssetDebtUpdateInput) => void;
  busy: boolean;
  failure: boolean;
}) {
  const isDebt = type === "debt";
  const newLabel = isDebt ? "Neue Schuld" : "Neuer Vermögenswert";
  const fieldLabel = item?.name ?? newLabel;
  const [draft, setDraft] = useState(() => itemDraft(type, item));
  const [validationError, setValidationError] = useState("");
  const change = <Key extends keyof ItemDraft>(key: Key, value: ItemDraft[Key]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setValidationError("");
  };
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const name = draft.name.trim();
    const valueMinor = parseAmountToMinorUnits(draft.valueEuro);
    const interest = draft.interestRate.trim()
      ? Number(draft.interestRate.replace(",", "."))
      : item
        ? NaN
        : 0;
    const monthly = draft.monthlyPaymentEuro.trim()
      ? parseAmountToMinorUnits(draft.monthlyPaymentEuro)
      : item
        ? null
        : 0;
    if (!name) return setValidationError(item ? "Name fehlt" : "Bezeichnung fehlt");
    if (name.length > 160)
      return setValidationError("Bezeichnung darf höchstens 160 Zeichen enthalten.");
    if (valueMinor == null || valueMinor < 0 || !Number.isSafeInteger(valueMinor))
      return setValidationError(isDebt ? "Restschuld ungültig" : "Wert ungültig");
    if (isDebt && (!Number.isFinite(interest) || interest < 0))
      return setValidationError("Zinssatz ungültig");
    if (isDebt && (monthly == null || monthly < 0 || !Number.isSafeInteger(monthly)))
      return setValidationError("Rate ungültig");
    if (!item) {
      onSave({
        name,
        type,
        asset_class: draft.assetClass,
        current_value_minor: valueMinor,
        ...(isDebt ? { interest_rate_percent: interest, monthly_payment_minor: monthly ?? 0 } : {}),
      });
      return;
    }
    // Send only changed fields: the backend historizes changes to the value and
    // synchronizes simple debt plans. An unchanged field must not trigger either.
    const patch: AssetDebtUpdateInput = {};
    if (name !== item.name) patch.name = name;
    if (draft.assetClass !== item.asset_class) patch.asset_class = draft.assetClass;
    if (valueMinor !== item.current_value_minor) patch.current_value_minor = valueMinor;
    if (isDebt && interest !== item.interest_rate_percent) patch.interest_rate_percent = interest;
    if (isDebt && monthly !== item.monthly_payment_minor)
      patch.monthly_payment_minor = monthly ?? 0;
    if (Object.keys(patch).length === 0) return onClose();
    onSave(patch);
  };

  return (
    <Modal
      title={item ? `${item.name} bearbeiten` : `${newLabel} erfassen`}
      onClose={onClose}
      size="wide"
      className="wealth-editor"
    >
      <p className="wealth-muted">
        {isDebt
          ? "Restschuld, Zins und Rate bilden die Basis für die Tilgungsprognose."
          : "Neue Bewertungen werden im Wertverlauf gespeichert."}
        {!item && " Bereits erfasste Kontensalden nicht erneut eintragen."}
      </p>
      {item?.account_id && (
        <p className="wealth-muted">
          Diese Position ist mit einem Konto verknüpft. Die Kontoverknüpfung bleibt unverändert.
        </p>
      )}
      <form onSubmit={handleSubmit} noValidate>
        <fieldset disabled={busy} className="wealth-editor-fields">
          <label className="form-field wealth-field--full">
            <span className="form-label">Bezeichnung</span>
            <input
              className="form-input"
              aria-label={`${fieldLabel}: Bezeichnung`}
              title={item?.name}
              maxLength={160}
              placeholder={isDebt ? "z. B. Autokredit" : "z. B. ETF-Depot"}
              value={draft.name}
              onChange={(event) => change("name", event.target.value)}
            />
          </label>
          <label className="form-field">
            <span className="form-label">Klasse</span>
            <select
              className="form-input"
              aria-label={`${fieldLabel}: Klasse`}
              value={draft.assetClass}
              onChange={(event) => change("assetClass", event.target.value as AssetClass)}
            >
              {item && !CLASS_OPTIONS[type].includes(item.asset_class) && (
                <option value={item.asset_class}>{classLabel(item.asset_class)} (Bestand)</option>
              )}
              {CLASS_OPTIONS[type].map((value) => (
                <option key={value} value={value}>
                  {classLabel(value)}
                </option>
              ))}
            </select>
          </label>
          <label className="form-field">
            <span className="form-label">{isDebt ? "Restschuld (€)" : "Aktueller Wert (€)"}</span>
            <input
              className="form-input"
              inputMode="decimal"
              aria-label={`${fieldLabel}: ${isDebt ? "Restschuld" : "Aktueller Wert"}`}
              placeholder="0,00"
              value={draft.valueEuro}
              onChange={(event) => change("valueEuro", event.target.value)}
            />
          </label>
          {isDebt && (
            <>
              <label className="form-field">
                <span className="form-label">Zinssatz (% p. a.)</span>
                <input
                  className="form-input"
                  inputMode="decimal"
                  aria-label={`${fieldLabel}: Zinssatz`}
                  placeholder="0,00"
                  value={draft.interestRate}
                  onChange={(event) => change("interestRate", event.target.value)}
                />
              </label>
              <label className="form-field">
                <span className="form-label">Monatliche Rate (€)</span>
                <input
                  className="form-input"
                  inputMode="decimal"
                  aria-label={`${fieldLabel}: Rate pro Monat`}
                  placeholder="0,00"
                  value={draft.monthlyPaymentEuro}
                  onChange={(event) => change("monthlyPaymentEuro", event.target.value)}
                />
              </label>
            </>
          )}
        </fieldset>
        {(validationError || failure) && (
          <p className="status-error" role="alert">
            {validationError ||
              "Speichern fehlgeschlagen. Die Änderungen wurden nicht bestätigt. Bitte erneut versuchen."}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>
            Abbrechen
          </button>
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? "Speichert …" : item ? "Änderungen speichern" : "+ Hinzufügen"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function AssetsDebtsView({ type }: { type: AssetType }) {
  const { session } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const { formatDate } = useFormatDate();
  const queryClient = useQueryClient();
  const token = session?.access_token;
  const householdId = selectedHouseholdId ?? "";
  const isDebt = type === "debt";
  const rowLabel = isDebt ? "Schuld" : "Vermögenswert";
  const title = isDebt ? "Schulden" : "Vermögen";
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ item?: AssetDebt } | null>(null);
  const [deleteItem, setDeleteItem] = useState<AssetDebt | null>(null);
  const [params, setParams] = useSearchParams();
  const documentAssetId = params.get("asset_id");
  const documentDebtId = documentAssetId ? null : params.get("debt_plan_id");
  const [search, setSearch] = useState("");
  const [classFilter, setClassFilter] = useState("all");
  const [sort, setSort] = useState("value");

  const itemsQuery = useQuery<AssetDebt[]>({
    queryKey: ["assets", householdId],
    queryFn: () => listAssetsAndDebts(token!, householdId),
    enabled: Boolean(token && householdId),
  });
  const debtPlanQuery = useQuery({
    queryKey: ["document-debt-plan", householdId, documentDebtId],
    queryFn: () => getDebtPlan(token!, householdId, encodeURIComponent(documentDebtId!)),
    enabled: Boolean(token && householdId && documentDebtId),
  });
  const documentDebtPlan = debtPlanQuery.data?.id === documentDebtId ? debtPlanQuery.data : null;
  // Vermögenswerte und einfache Schuldenpositionen verwenden denselben
  // DMS-Zieltyp; die Liste enthält unabhängig von der Übersichtsseite beide.
  const documentItem = (itemsQuery.data ?? []).find((item) => item.id === documentAssetId);
  const closeDocuments = () =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("asset_id");
        next.delete("debt_plan_id");
        return next;
      },
      { replace: true },
    );
  const openDocuments = (id: string) =>
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("asset_id", id);
      next.delete("debt_plan_id");
      return next;
    });
  const reportQuery = useQuery<NetWorthReportResponse>({
    queryKey: ["net-worth", householdId],
    queryFn: () => getNetWorthReport(token!, householdId),
    enabled: Boolean(token && householdId),
  });
  const invalidateOverview = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["assets", householdId] }),
      queryClient.invalidateQueries({ queryKey: ["net-worth", householdId] }),
    ]);

  const createMutation = useMutation({
    mutationFn: (input: AssetDebtCreateInput) => createAssetOrDebt(token!, householdId, input),
    onSuccess: async () => {
      await invalidateOverview();
      setEditor(null);
    },
  });
  const updateMutation = useMutation({
    mutationFn: ({ itemId, patch }: { itemId: string; patch: AssetDebtUpdateInput }) =>
      updateAssetOrDebt(token!, householdId, itemId, patch),
    onSuccess: async (_item, { itemId, patch }) => {
      const updates = [invalidateOverview()];
      if (Object.hasOwn(patch, "current_value_minor")) {
        await queryClient.invalidateQueries({
          queryKey: ["asset-valuations", householdId, itemId],
        });
      }
      await Promise.all(updates);
      setEditor(null);
    },
  });
  const deleteMutation = useMutation({
    mutationFn: (itemId: string) => deleteAssetOrDebt(token!, householdId, itemId),
    onSuccess: async (_result, itemId) => {
      await invalidateOverview();
      setDeleteItem(null);
      setExpandedItemId((current) => (current === itemId ? null : current));
    },
  });
  const busy = createMutation.isPending || updateMutation.isPending || deleteMutation.isPending;
  const closeEditor = () => {
    if (!busy) setEditor(null);
  };
  const openEditor = (item?: AssetDebt) => {
    createMutation.reset();
    updateMutation.reset();
    setEditor({ item });
  };
  const openDelete = (item: AssetDebt) => {
    deleteMutation.reset();
    setDeleteItem(item);
  };
  const closeDelete = () => {
    if (!deleteMutation.isPending) setDeleteItem(null);
  };

  const items = (itemsQuery.data ?? []).filter((item) => item.type === type);
  const classOptions = Array.from(new Set(items.map((item) => item.asset_class)));
  const term = search.trim().toLocaleLowerCase("de");
  const filtered = items
    .filter(
      (item) =>
        (classFilter === "all" || item.asset_class === classFilter) &&
        (!term ||
          `${item.name} ${classLabel(item.asset_class)}`.toLocaleLowerCase("de").includes(term)),
    )
    .sort((a, b) =>
      sort === "name"
        ? a.name.localeCompare(b.name, "de")
        : sort === "interest"
          ? b.interest_rate_percent - a.interest_rate_percent || a.name.localeCompare(b.name, "de")
          : sort === "recent"
            ? b.updated_at.localeCompare(a.updated_at)
            : b.current_value_minor - a.current_value_minor || a.name.localeCompare(b.name, "de"),
    );
  const columnCount = isDebt ? 7 : 4;
  const canWrite = Boolean(token && householdId) && !busy;

  return (
    <section className={`page assets-page wealth-page wealth-page--${type}`}>
      <header className="page-header wealth-page-header">
        <div>
          <h1 className="page-heading">{title}</h1>
          <p className="wealth-muted">
            {isDebt
              ? "Kredite, Verbindlichkeiten und Tilgung im Blick."
              : "Was besitzt du – und wie entwickelt sich der Wert?"}
          </p>
        </div>
        <div className="wealth-header-actions">
          <TheaPromptButton
            question={
              isDebt
                ? "Wie setzen sich die Schulden meines Haushalts laut Nettovermögensbericht zusammen und worauf sollte ich bei der Einordnung achten? Bitte nur analysieren, nichts ändern."
                : "Erkläre mir mein heutiges Nettovermögen und die Vermögensaufteilung anhand des Nettovermögensberichts. Bitte nur analysieren, nichts ändern."
            }
          >
            Thea fragen
          </TheaPromptButton>
          <button
            type="button"
            className="btn-primary"
            disabled={!canWrite}
            onClick={() => openEditor()}
          >
            {isDebt ? "+ Schuld erfassen" : "+ Vermögenswert"}
          </button>
        </div>
      </header>
      <nav className="wealth-tabs" aria-label="Vermögensbereiche">
        <Link to="/vermoegen" aria-current={!isDebt ? "page" : undefined}>
          Vermögen
        </Link>
        <Link to="/schulden" aria-current={isDebt ? "page" : undefined}>
          Schulden
        </Link>
      </nav>
      <NetWorthOverview
        report={reportQuery.data}
        type={type}
        items={items}
        itemsLoaded={itemsQuery.isSuccess}
        reportError={reportQuery.isError}
        onRetry={() => void reportQuery.refetch()}
      />
      <section className="card wealth-ledger-panel" aria-labelledby="wealth-ledger-title">
        <div className="wealth-ledger-heading">
          <div>
            <h2 id="wealth-ledger-title">
              {isDebt ? "Schuldenpositionen" : "Vermögenswerte"}{" "}
              <span className="wealth-count">{items.length}</span>
            </h2>
            <p className="wealth-muted">
              Manuell erfasst · Bankkonten sind bereits im Gesamtbericht enthalten.
            </p>
          </div>
          {isDebt && (
            <p className="wealth-muted wealth-projection-note">
              Tilgung: Schätzung laut hinterlegtem Tilgungsplan, keine Zinsgarantie.
            </p>
          )}
        </div>
        <div className="wealth-ledger-toolbar">
          <input
            className="form-input"
            type="search"
            placeholder={isDebt ? "Schulden suchen …" : "Vermögenswerte suchen …"}
            aria-label={`${title} durchsuchen`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <label>
            <span className="wealth-muted">Klasse</span>
            <select
              className="form-input"
              aria-label="Klasse filtern"
              value={classFilter}
              onChange={(event) => setClassFilter(event.target.value)}
            >
              <option value="all">Alle Klassen</option>
              {classOptions.map((key) => (
                <option key={key} value={key}>
                  {classLabel(key)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="wealth-muted">Sortieren</span>
            <select
              className="form-input"
              aria-label="Positionen sortieren"
              value={sort}
              onChange={(event) => setSort(event.target.value)}
            >
              <option value="value">{isDebt ? "Höchste Restschuld" : "Höchster Wert"}</option>
              <option value="name">Name A–Z</option>
              <option value="recent">Zuletzt aktualisiert</option>
              {isDebt && <option value="interest">Höchster Zinssatz</option>}
            </select>
          </label>
        </div>
        <div className="wealth-table-scroll">
          <table
            className={`txn-table wealth-table wealth-table--${type}`}
            aria-label={isDebt ? "Erfasste Schulden" : "Erfasste Vermögenswerte"}
          >
            <thead>
              <tr>
                <th className="txn-th" scope="col">
                  Bezeichnung
                </th>
                <th className="txn-th" scope="col">
                  Klasse
                </th>
                <th className="txn-th txn-th--amount" scope="col">
                  {isDebt ? "Restschuld" : "Aktueller Wert"}
                </th>
                {isDebt && (
                  <>
                    <th className="txn-th txn-th--amount" scope="col">
                      Zins p. a.
                    </th>
                    <th className="txn-th txn-th--amount" scope="col">
                      Rate / Monat
                    </th>
                    <th className="txn-th" scope="col">
                      Tilgung
                    </th>
                  </>
                )}
                <th className="txn-th" scope="col">
                  Aktionen
                </th>
              </tr>
            </thead>
            <tbody>
              {itemsQuery.isPending ? (
                <tr>
                  <td className="wealth-table-message" colSpan={columnCount}>
                    Daten werden geladen …
                  </td>
                </tr>
              ) : itemsQuery.isError ? (
                <tr>
                  <td
                    className="wealth-table-message status-error"
                    colSpan={columnCount}
                    role="alert"
                  >
                    Daten konnten nicht geladen werden.{" "}
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void itemsQuery.refetch()}
                    >
                      Erneut laden
                    </button>
                  </td>
                </tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td className="wealth-table-message" colSpan={columnCount}>
                    {items.length
                      ? "Keine passenden Positionen gefunden."
                      : `Noch keine ${isDebt ? "Schulden" : "Vermögenswerte"} erfasst.`}{" "}
                    {items.length ? (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => {
                          setSearch("");
                          setClassFilter("all");
                        }}
                      >
                        Filter zurücksetzen
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={!canWrite}
                        onClick={() => openEditor()}
                      >
                        Erste Position anlegen
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                filtered.map((item) => (
                  <Fragment key={item.id}>
                    <tr className="txn-tr wealth-item">
                      <td className="txn-td">
                        <button
                          type="button"
                          className="wealth-item-name"
                          disabled={!canWrite}
                          aria-label={`${item.name} bearbeiten`}
                          onClick={() => openEditor(item)}
                        >
                          {item.name}
                        </button>
                        <span className="wealth-item-meta">
                          {item.account_id ? "Mit Konto verknüpft · " : ""}Aktualisiert{" "}
                          {formatDate(item.updated_at)}
                        </span>
                      </td>
                      <td className="txn-td">
                        <span className="wealth-class">{classLabel(item.asset_class)}</span>
                      </td>
                      <td className="txn-td txn-td--amount">
                        <strong className="wealth-item-amount">
                          {money(item.current_value_minor)}
                        </strong>
                      </td>
                      {isDebt && (
                        <>
                          <td className="txn-td txn-td--amount">
                            {percent(item.interest_rate_percent)}
                          </td>
                          <td className="txn-td txn-td--amount">
                            {money(item.monthly_payment_minor)}
                          </td>
                          <td className="txn-td">
                            <span
                              className={
                                item.current_value_minor > 0 && item.payoff_months_projected == null
                                  ? "wealth-muted"
                                  : ""
                              }
                            >
                              {formatPayoff(item)}
                            </span>
                          </td>
                        </>
                      )}
                      <td className="txn-td">
                        <div className="wealth-item-actions">
                          <button
                            type="button"
                            className="btn-secondary"
                            aria-label={`Wertverlauf für ${item.name} ${expandedItemId === item.id ? "ausblenden" : "anzeigen"}`}
                            aria-expanded={expandedItemId === item.id}
                            onClick={() =>
                              setExpandedItemId((current) => (current === item.id ? null : item.id))
                            }
                          >
                            {expandedItemId === item.id ? "Ausblenden" : "Verlauf"}
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            aria-label={`Dokumente zu ${item.name}`}
                            onClick={() => openDocuments(item.id)}
                          >
                            Dokumente
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            aria-label={`${rowLabel} ${item.name} bearbeiten`}
                            disabled={!canWrite}
                            onClick={() => openEditor(item)}
                          >
                            Bearbeiten
                          </button>
                          <button
                            type="button"
                            className="wealth-danger-button"
                            aria-label={`${rowLabel} ${item.name} löschen`}
                            disabled={!canWrite}
                            onClick={() => openDelete(item)}
                          >
                            Löschen
                          </button>
                        </div>
                      </td>
                    </tr>
                    {expandedItemId === item.id && (
                      <ValuationHistory item={item} columnCount={columnCount} />
                    )}
                  </Fragment>
                ))
              )}
            </tbody>
          </table>
        </div>
        {filtered.length > 0 && filtered.length !== items.length && (
          <p className="wealth-muted wealth-results">
            {filtered.length} von {items.length} Positionen
          </p>
        )}
      </section>
      {documentAssetId && (
        <Modal
          title={documentItem ? `Dokumente: ${documentItem.name}` : "Dokumente zur Position"}
          onClose={closeDocuments}
        >
          {documentItem ? (
            <EntityDocuments
              entityType="asset"
              entityId={documentItem.id}
              entityLabel={`der Position "${documentItem.name}"`}
            />
          ) : itemsQuery.isPending ? (
            <p role="status">Position wird geladen …</p>
          ) : (
            <p className="status-error" role="alert">
              Die verknüpfte Position ist nicht verfügbar.
            </p>
          )}
        </Modal>
      )}
      {documentDebtId && (
        <Modal
          title={documentDebtPlan ? `Dokumente: ${documentDebtPlan.name}` : "Kreditunterlagen"}
          onClose={closeDocuments}
        >
          {documentDebtPlan ? (
            <EntityDocuments
              entityType="debt"
              entityId={documentDebtPlan.id}
              entityLabel={`dem Darlehen "${documentDebtPlan.name}"`}
            />
          ) : debtPlanQuery.isPending ? (
            <p role="status">Kredit wird geladen …</p>
          ) : (
            <p className="status-error" role="alert">
              Der verknüpfte Kredit ist nicht verfügbar.
            </p>
          )}
        </Modal>
      )}
      {editor && (
        <ItemEditor
          key={editor.item?.id ?? "new"}
          type={type}
          item={editor.item}
          onClose={closeEditor}
          busy={createMutation.isPending || updateMutation.isPending}
          failure={createMutation.isError || updateMutation.isError}
          onSave={(input) => {
            if (!canWrite) return;
            if (editor.item) updateMutation.mutate({ itemId: editor.item.id, patch: input });
            else createMutation.mutate(input as AssetDebtCreateInput);
          }}
        />
      )}
      {deleteItem && (
        <Modal title={`${rowLabel} löschen`} onClose={closeDelete} className="wealth-editor">
          <p>
            <strong>{deleteItem.name}</strong> ({money(deleteItem.current_value_minor)}) wird aus
            der Übersicht entfernt.
          </p>
          <p className="wealth-muted">
            {isDebt
              ? "Der zugehörige einfache Tilgungsplan wird ebenfalls entfernt; Projektfinanzierungspläne bleiben erhalten."
              : "Der Wertverlauf dieser Position wird ebenfalls entfernt."}{" "}
            Diese Aktion lässt sich nicht rückgängig machen.
          </p>
          {deleteMutation.isError && (
            <p className="status-error" role="alert">
              Löschen fehlgeschlagen. Bitte erneut versuchen.
            </p>
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={deleteMutation.isPending}
              onClick={closeDelete}
            >
              Abbrechen
            </button>
            <button
              type="button"
              className="wealth-delete-confirm"
              aria-label={`${rowLabel} ${deleteItem.name} wirklich löschen`}
              disabled={deleteMutation.isPending}
              onClick={() => deleteMutation.mutate(deleteItem.id)}
            >
              {deleteMutation.isPending ? "Wird gelöscht …" : "Endgültig löschen"}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}

export function AssetsPage() {
  const { selectedHouseholdId } = useHousehold();
  return <AssetsDebtsView key={`asset-${selectedHouseholdId ?? "none"}`} type="asset" />;
}

export function DebtsPage() {
  const { selectedHouseholdId } = useHousehold();
  return <AssetsDebtsView key={`debt-${selectedHouseholdId ?? "none"}`} type="debt" />;
}
