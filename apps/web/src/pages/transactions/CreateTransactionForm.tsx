import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useAuth } from "../../auth/AuthProvider";
import { CategoryPicker } from "../../components/CategoryPicker";
import { useHousehold } from "../../household/HouseholdProvider";
import { createTransaction } from "../../lib/api";
import { parseAmountToMinorUnits } from "../../lib/money";
import type { Account, CategoryGroup } from "../../lib/types";

interface CreateTransactionFormProps {
  accounts: Account[] | undefined;
  accountsFailed: boolean;
  categoryGroups: CategoryGroup[] | undefined;
  onClose: () => void;
}

const DIRECTIONS = [
  { value: "expense", label: "Ausgabe" },
  { value: "income", label: "Einnahme" },
] as const;

export function CreateTransactionForm({
  accounts,
  accountsFailed,
  categoryGroups,
  onClose,
}: CreateTransactionFormProps) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const queryClient = useQueryClient();
  const amountLabelId = useId();
  const currencyId = `${amountLabelId}-currency`;
  const [accountId, setAccountId] = useState("");
  const [bookedDate, setBookedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [amountInput, setAmountInput] = useState("");
  const [direction, setDirection] = useState<"expense" | "income">("expense");
  const [categoryId, setCategoryId] = useState("");
  const [payeeLabel, setPayeeLabel] = useState("");
  const [note, setNote] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const activeAccount = accountId
    ? accounts?.find((account) => account.id === accountId)
    : accounts?.[0];
  const activeAccountId = activeAccount?.id ?? "";
  const currency = activeAccount?.currency;
  const amount = parseAmountToMinorUnits(amountInput);
  const signedAmount = (direction === "expense" ? -1 : 1) * Math.abs(amount ?? 0);

  const createMutation = useMutation({
    mutationFn: () => {
      if (amount === null || amount === 0) throw new Error("Bitte einen gültigen Betrag eingeben.");
      if (!activeAccountId) throw new Error("Bitte ein Konto wählen.");
      return createTransaction(accessToken as string, selectedHouseholdId as string, {
        account_id: activeAccountId,
        booked_date: bookedDate,
        amount_minor: signedAmount,
        category_id: categoryId || undefined,
        payee_label: payeeLabel.trim() || undefined,
        note: note.trim() || undefined,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["transactions", selectedHouseholdId] });
    },
    onError: (error) => setFormError(error.message || "Buchung konnte nicht angelegt werden."),
  });

  return (
    <form
      className="transaction-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (createMutation.isPending) return;
        setFormError(null);
        createMutation.mutate(undefined, { onSuccess: onClose });
      }}
    >
      <div className="transaction-form__pair">
        <label className="form-field">
          <span className="form-label">Konto</span>
          <select
            className="form-input"
            value={activeAccountId}
            onChange={(event) => setAccountId(event.target.value)}
            required
          >
            <option value="" disabled>
              Konto wählen
            </option>
            {accounts?.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </label>

        <label className="form-field">
          <span className="form-label">Datum</span>
          <input
            type="date"
            className="form-input"
            value={bookedDate}
            onChange={(event) => setBookedDate(event.target.value)}
            required
          />
        </label>
      </div>

      {accountsFailed ? (
        <p className="status-error" role="alert">
          Konten konnten nicht geladen werden.
        </p>
      ) : (
        accounts &&
        accounts.length === 0 && (
          <p className="placeholder-note">
            <Link to="/konten">Konto anlegen</Link>, um zu buchen.
          </p>
        )
      )}

      <div className="transaction-form__pair">
        <div className="form-field">
          <span className="form-label">Art</span>
          <div className="direction-toggle" role="group" aria-label="Ausgabe oder Einnahme">
            {DIRECTIONS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                className={`direction-btn${value === direction ? " direction-btn--active" : ""}`}
                onClick={() => setDirection(value)}
                aria-pressed={value === direction}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="form-field">
          <span className="form-label transaction-form__amount-label">
            <span id={amountLabelId}>Betrag</span>
            {currency && (
              <span id={currencyId} className="transaction-form__currency">
                {currency}
              </span>
            )}
          </span>
          <input
            className="form-input form-input--mono"
            aria-labelledby={amountLabelId}
            aria-describedby={currency ? currencyId : undefined}
            inputMode="decimal"
            placeholder="0,00"
            value={amountInput}
            onChange={(event) => setAmountInput(event.target.value)}
            required
          />
        </label>
      </div>

      <div className="form-field">
        <label className="form-label" htmlFor="new-transaction-category">
          Kategorie (optional)
        </label>
        <CategoryPicker
          id="new-transaction-category"
          categoryGroups={categoryGroups}
          value={categoryId}
          onChange={setCategoryId}
          amountMinor={signedAmount}
        />
      </div>

      <label className="form-field">
        <span className="form-label">Empfänger (optional)</span>
        <input
          className="form-input"
          value={payeeLabel}
          onChange={(event) => setPayeeLabel(event.target.value)}
        />
      </label>

      <label className="form-field">
        <span className="form-label">Notiz (optional)</span>
        <input
          className="form-input"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </label>

      {formError && (
        <p role="alert" className="status-error">
          {formError}
        </p>
      )}

      <div className="modal-actions">
        <button type="button" className="btn-secondary" onClick={onClose}>
          Abbrechen
        </button>
        <button
          type="submit"
          className="btn-primary"
          disabled={createMutation.isPending || !activeAccountId}
        >
          {createMutation.isPending ? "Wird angelegt…" : "Buchung anlegen"}
        </button>
      </div>
    </form>
  );
}
