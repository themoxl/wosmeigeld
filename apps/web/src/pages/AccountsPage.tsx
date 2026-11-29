import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { DetailPanel } from "../components/DetailPanel";
import { useFormatDate } from "../hooks/useProfile";
import { useHousehold } from "../household/HouseholdProvider";
import { useHouseholdDetailSearchParams } from "../hooks/useHouseholdDetailSearchParams";
import {
  createAccount,
  listAccounts,
  listReconciliations,
  reconcileAccount,
  updateAccount,
} from "../lib/api";
import { formatMinorUnitsAsEuro, parseAmountToMinorUnits } from "../lib/money";
import type { Account, AccountType } from "../lib/types";
import "./accountsPage.css";

const ACCOUNT_TYPE_LABEL: Record<AccountType, string> = {
  checking: "Girokonto",
  credit_card: "Kreditkarte",
  savings: "Tagesgeld/Sparen",
  cash: "Bargeld",
  brokerage: "Depot",
  loan: "Darlehen",
  real_estate: "Immobilie",
  other: "Sonstiges",
};

const ACCOUNT_TYPES = Object.keys(ACCOUNT_TYPE_LABEL) as AccountType[];

type AccountScope = { accessToken: string; householdId: string };
type AccountPanel = { type: "create" } | { type: "edit" | "reconcile"; accountId: string };
const ACCOUNT_DETAIL_KEYS = ["account_id"] as const;

function AccountForm({
  accessToken,
  householdId,
  account,
  onSaved,
}: AccountScope & { account?: Account; onSaved: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(account?.name ?? "");
  const [accountType, setAccountType] = useState<AccountType>("checking");
  const [institution, setInstitution] = useState(account?.institution ?? "");
  const [openingBalance, setOpeningBalance] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: (action: "save" | "close") => {
      if (account) {
        return updateAccount(
          accessToken,
          householdId,
          account.id,
          action === "close"
            ? { is_closed: true }
            : { name: name.trim(), institution: institution.trim() || null },
        );
      }
      const minorUnits = openingBalance.trim() ? parseAmountToMinorUnits(openingBalance) : 0;
      if (minorUnits === null) {
        throw new Error("Startsaldo ist keine gültige Zahl.");
      }
      return createAccount(accessToken, householdId, {
        name: name.trim(),
        account_type: accountType,
        institution: institution.trim() || undefined,
        opening_balance_minor: minorUnits,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["accounts", householdId] });
    },
  });

  function saveAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.isPending) return;
    if (!name.trim()) {
      setFormError("Bitte einen Namen angeben.");
      return;
    }
    setFormError(null);
    mutation.mutate("save", { onSuccess: onSaved });
  }

  function closeAccount() {
    if (
      !account ||
      mutation.isPending ||
      !window.confirm(`Konto „${account.name}“ wirklich schließen?`)
    ) {
      return;
    }
    setFormError(null);
    mutation.mutate("close", { onSuccess: onSaved });
  }

  const error = formError ?? mutation.error?.message;

  return (
    <form className="account-panel-form" onSubmit={saveAccount}>
      <label className="form-field">
        <span className="form-label">Name</span>
        <input
          className="form-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
        />
      </label>
      {!account && (
        <label className="form-field">
          <span className="form-label">Kontotyp</span>
          <select
            className="form-input"
            value={accountType}
            onChange={(event) => setAccountType(event.target.value as AccountType)}
          >
            {ACCOUNT_TYPES.map((type) => (
              <option key={type} value={type}>
                {ACCOUNT_TYPE_LABEL[type]}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="form-field">
        <span className="form-label">Institut (optional)</span>
        <input
          className="form-input"
          value={institution}
          onChange={(event) => setInstitution(event.target.value)}
        />
      </label>
      {!account && (
        <label className="form-field">
          <span className="form-label">Startsaldo (optional)</span>
          <input
            className="form-input form-input--mono"
            inputMode="decimal"
            placeholder="0,00"
            value={openingBalance}
            onChange={(event) => setOpeningBalance(event.target.value)}
          />
        </label>
      )}
      {error && (
        <p role="alert" className="status-error">
          {error}
        </p>
      )}
      <div className="account-panel-form__actions">
        <button type="submit" className="btn-primary" disabled={mutation.isPending}>
          {account ? "Speichern" : "Konto anlegen"}
        </button>
        {account && (
          <button
            type="button"
            className="btn-secondary"
            onClick={closeAccount}
            disabled={mutation.isPending}
          >
            Konto schließen
          </button>
        )}
        {mutation.isPending && (
          <span role="status">
            {mutation.variables === "close"
              ? "Wird geschlossen…"
              : account
                ? "Wird gespeichert…"
                : "Wird angelegt…"}
          </span>
        )}
      </div>
    </form>
  );
}

function AccountReconciliation({
  accessToken,
  householdId,
  account,
  canWrite,
}: AccountScope & { account: Account; canWrite: boolean }) {
  const queryClient = useQueryClient();
  const { formatDate } = useFormatDate();
  const [asOfDate, setAsOfDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [statementBalance, setStatementBalance] = useState("");
  const historyKey = ["reconciliations", householdId, account.id];
  const historyQuery = useQuery({
    queryKey: historyKey,
    queryFn: () => listReconciliations(accessToken, householdId, account.id),
  });
  const mutation = useMutation({
    mutationFn: () => {
      const minorUnits = parseAmountToMinorUnits(statementBalance);
      if (minorUnits === null) {
        throw new Error("Kontoauszugssaldo ist keine gültige Zahl.");
      }
      return reconcileAccount(accessToken, householdId, account.id, {
        as_of_date: asOfDate,
        statement_balance_minor: minorUnits,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: historyKey });
      void queryClient.invalidateQueries({ queryKey: ["transactions", householdId] });
    },
  });

  function submitReconciliation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!mutation.isPending) mutation.mutate();
  }

  const result = mutation.data;
  const formatAmount = (amount: number) => formatMinorUnitsAsEuro(amount, account.currency);

  return (
    <>
      {canWrite && (
        <form className="account-panel-form" onSubmit={submitReconciliation}>
          <label className="form-field">
            <span className="form-label">Stichtag</span>
            <input
              type="date"
              className="form-input"
              value={asOfDate}
              onChange={(event) => setAsOfDate(event.target.value)}
              required
            />
          </label>
          <label className="form-field">
            <span className="form-label">Kontoauszugssaldo</span>
            <input
              className="form-input form-input--mono"
              inputMode="decimal"
              placeholder="0,00"
              value={statementBalance}
              onChange={(event) => setStatementBalance(event.target.value)}
              required
            />
          </label>
          {mutation.isError && (
            <p role="alert" className="status-error">
              {mutation.error.message}
            </p>
          )}
          <div className="account-panel-form__actions">
            <button type="submit" className="btn-primary" disabled={mutation.isPending}>
              {mutation.isPending ? "Wird geprüft…" : "Abstimmen"}
            </button>
          </div>
        </form>
      )}
      {result && (
        <p
          className={
            result.status === "completed"
              ? "reconcile-result status-success"
              : "reconcile-result status-error"
          }
          role="status"
        >
          {result.status === "completed"
            ? "Saldo stimmt überein. Die Buchungen wurden als abgestimmt markiert."
            : `Abweichung von ${formatAmount(result.difference_minor)}. Berechnet ${formatAmount(result.computed_balance_minor)}, laut Kontoauszug ${formatAmount(result.statement_balance_minor)}.`}
        </p>
      )}
      <section aria-labelledby="account-reconciliation-history">
        <h3 className="account-panel-history-heading" id="account-reconciliation-history">
          Bisherige Abstimmungen
        </h3>
        {historyQuery.isLoading && <p role="status">Lade Abstimmungen…</p>}
        {historyQuery.isError && (
          <p role="alert" className="status-error">
            Abstimmungen konnten nicht geladen werden.
          </p>
        )}
        {historyQuery.data?.length === 0 && <p>Noch keine Abstimmung vorhanden.</p>}
        {historyQuery.data && historyQuery.data.length > 0 && (
          <ul className="reconciliation-list">
            {historyQuery.data.map((entry) => (
              <li key={entry.id} className="reconciliation-row">
                <span className="reconciliation-date">{formatDate(entry.as_of_date)}</span>
                <span
                  className={
                    entry.status === "completed"
                      ? "status-badge status-badge--positive"
                      : "status-badge status-badge--warning"
                  }
                >
                  {entry.status === "completed" ? "Übereinstimmend" : "Abweichung"}
                </span>
                <span className="reconciliation-diff">{formatAmount(entry.difference_minor)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function AccountsWorkspace({
  accessToken,
  householdId,
  canWrite,
  linkedAccountId,
  clearLink,
}: AccountScope & { canWrite: boolean; linkedAccountId: string | null; clearLink: () => void }) {
  const [panel, setPanel] = useState<AccountPanel | null>(
    linkedAccountId ? { type: "reconcile", accountId: linkedAccountId } : null,
  );
  const [seenLink, setSeenLink] = useState(linkedAccountId);
  if (seenLink !== linkedAccountId) {
    setSeenLink(linkedAccountId);
    if (linkedAccountId) setPanel({ type: "reconcile", accountId: linkedAccountId });
  }
  const accountsQuery = useQuery({
    queryKey: ["accounts", householdId],
    queryFn: () => listAccounts(accessToken, householdId),
  });
  const accounts = accountsQuery.data;
  const activeAccount =
    panel && panel.type !== "create"
      ? accounts?.find((account) => account.id === panel.accountId)
      : undefined;

  function closePanel() {
    setPanel(null);
    clearLink();
  }

  return (
    <section className="page accounts-page">
      <div className="page-header">
        <h1 className="page-heading">Konten</h1>
        {canWrite && (
          <button
            type="button"
            className="btn-primary"
            onClick={() => setPanel({ type: "create" })}
          >
            Neues Konto
          </button>
        )}
      </div>

      {accountsQuery.isLoading && <p role="status">Lade Konten…</p>}
      {accountsQuery.isError && (
        <p role="alert" className="status-error">
          Konten konnten nicht geladen werden.
        </p>
      )}
      {accounts && (
        <ul className="account-list">
          {accounts.length === 0 && (
            <li className="account-row account-row--empty">Noch keine Konten angelegt.</li>
          )}
          {accounts.map((account) => (
            <li key={account.id} className="account-row">
              <span className="account-row-name">{account.name}</span>
              <span className="account-row-type">
                {ACCOUNT_TYPE_LABEL[account.account_type as AccountType] ?? account.account_type}
              </span>
              <span className="account-row-institution">{account.institution ?? "—"}</span>
              <span className="account-row-budget">
                {account.on_budget ? "On-Budget" : "Off-Budget"}
              </span>
              <span
                className={
                  account.opening_balance_minor < 0
                    ? "account-row-balance account-row-balance--negative"
                    : "account-row-balance"
                }
              >
                <span className="account-row-balance-label">Startsaldo</span>
                {formatMinorUnitsAsEuro(account.opening_balance_minor, account.currency)}
              </span>
              <span className="account-row-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  aria-label={
                    canWrite ? `${account.name} abstimmen` : `Abstimmungen für ${account.name}`
                  }
                  onClick={() => setPanel({ type: "reconcile", accountId: account.id })}
                >
                  {canWrite ? "Abstimmen" : "Abstimmungen"}
                </button>
                {canWrite && (
                  <button
                    type="button"
                    className="btn-secondary"
                    aria-label={`${account.name} bearbeiten`}
                    onClick={() => setPanel({ type: "edit", accountId: account.id })}
                  >
                    Bearbeiten
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {panel?.type === "create" && canWrite && (
        <DetailPanel title="Neues Konto" onClose={closePanel}>
          <AccountForm accessToken={accessToken} householdId={householdId} onSaved={closePanel} />
        </DetailPanel>
      )}
      {panel?.type === "edit" && activeAccount && canWrite && (
        <DetailPanel
          key={activeAccount.id}
          title="Konto bearbeiten"
          subtitle={activeAccount.name}
          onClose={closePanel}
        >
          <AccountForm
            accessToken={accessToken}
            householdId={householdId}
            account={activeAccount}
            onSaved={closePanel}
          />
        </DetailPanel>
      )}
      {panel?.type === "reconcile" && activeAccount && (
        <DetailPanel
          title={canWrite ? "Konto abstimmen" : "Kontoabstimmungen"}
          onClose={closePanel}
        >
          <label className="form-field">
            <span className="form-label">Konto</span>
            <select
              className="form-input"
              value={activeAccount.id}
              onChange={(event) => setPanel({ type: "reconcile", accountId: event.target.value })}
            >
              {accounts?.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </select>
          </label>
          <AccountReconciliation
            key={activeAccount.id}
            accessToken={accessToken}
            householdId={householdId}
            account={activeAccount}
            canWrite={canWrite}
          />
        </DetailPanel>
      )}
    </section>
  );
}

export function AccountsPage() {
  const { accessToken, session } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  if (!accessToken || !selectedHouseholdId) return null;

  const role = selectedHousehold?.role;
  return (
    <AccountsLinkWorkspace
      accessToken={accessToken}
      householdId={selectedHouseholdId}
      canWrite={role === "owner" || role === "editor"}
      workspaceKey={`${session?.user.id}:${selectedHouseholdId}:${role}`}
    />
  );
}

function AccountsLinkWorkspace({
  accessToken,
  householdId,
  canWrite,
  workspaceKey,
}: AccountScope & { canWrite: boolean; workspaceKey: string }) {
  const [params, setParams] = useHouseholdDetailSearchParams(householdId, ACCOUNT_DETAIL_KEYS);
  return (
    <AccountsWorkspace
      key={workspaceKey}
      accessToken={accessToken}
      householdId={householdId}
      canWrite={canWrite}
      linkedAccountId={params.get("account_id")}
      clearLink={() => {
        if (!params.has("account_id")) return;
        setParams(
          (current) => {
            const next = new URLSearchParams(current);
            next.delete("account_id");
            return next;
          },
          { replace: true },
        );
      }}
    />
  );
}
