import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import { ApiError, replaceTransactionSplits } from "../../lib/api";
import { formatMinorUnitsAsEuro, parseAmountToMinorUnits } from "../../lib/money";
import type {
  CategoryGroup,
  SavingsGoal,
  TransactionDetail,
  TransactionSplit,
} from "../../lib/types";
import { CategoryPicker } from "../../components/CategoryPicker";
import { GoalSelect } from "./GoalSelect";

// Split-Editor des Buchungsregisters. Splits muessen sich exakt zum
// Buchungsbetrag summieren. Der Editor bearbeitet ueber PUT .../splits sowohl
// den Gesamtbetrag als auch die Kategorie(n)/Splits einer Buchung und
// verhindert das Abschicken bereits clientseitig, wenn die Restsumme nicht
// null ist.

function minorToInputString(minor: number): string {
  const negative = minor < 0;
  const abs = Math.abs(minor);
  const euros = Math.floor(abs / 100);
  const cents = abs % 100;
  return `${negative ? "-" : ""}${euros},${String(cents).padStart(2, "0")}`;
}

interface SplitRow {
  key: string;
  category_id: string;
  goal_id: string;
  amountInput: string;
  note: string;
}

let rowKeySeq = 0;
function nextRowKey(): string {
  rowKeySeq += 1;
  return `split-${rowKeySeq}`;
}

function rowsFromSplits(splits: TransactionSplit[]): SplitRow[] {
  if (splits.length === 0) {
    return [{ key: nextRowKey(), category_id: "", goal_id: "", amountInput: "", note: "" }];
  }
  return splits.map((split) => ({
    key: nextRowKey(),
    category_id: split.category_id ?? "",
    goal_id: split.goal_id ?? "",
    amountInput: minorToInputString(split.amount_minor),
    note: split.note ?? "",
  }));
}

interface SplitTransactionFormProps {
  detail: TransactionDetail;
  categoryGroups: CategoryGroup[] | undefined;
  goals: SavingsGoal[] | undefined;
  readOnly?: boolean;
  onClose: () => void;
}

export function SplitTransactionForm({
  detail,
  categoryGroups,
  goals,
  readOnly = false,
  onClose,
}: SplitTransactionFormProps) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const queryClient = useQueryClient();

  const [totalInput, setTotalInput] = useState(minorToInputString(detail.amount_minor));
  const [rows, setRows] = useState<SplitRow[]>(() => rowsFromSplits(detail.splits));
  const [formError, setFormError] = useState<string | null>(null);
  const [startVersion] = useState(detail.version);

  const totalMinor = parseAmountToMinorUnits(totalInput);
  const parsedRows = rows.map((row) => ({
    row,
    amountMinor: parseAmountToMinorUnits(row.amountInput),
  }));
  const hasInvalidRowAmount = parsedRows.some(({ amountMinor }) => amountMinor === null);
  const splitsSum = parsedRows.reduce((sum, { amountMinor }) => sum + (amountMinor ?? 0), 0);
  const remaining = totalMinor === null ? null : totalMinor - splitsSum;
  const canSubmit =
    totalMinor !== null && !hasInvalidRowAmount && remaining === 0 && rows.length > 0;

  const saveMutation = useMutation({
    mutationFn: () => {
      if (totalMinor === null) {
        throw new Error("Bitte einen gültigen Gesamtbetrag eingeben.");
      }
      if (hasInvalidRowAmount) {
        throw new Error("Bitte gültige Teilbeträge eingeben.");
      }
      if (remaining !== 0) {
        throw new Error(
          `Die Splits ergeben ${formatMinorUnitsAsEuro(splitsSum)}, die Buchung aber ` +
            `${formatMinorUnitsAsEuro(totalMinor)}. Restsumme muss 0,00 € sein.`,
        );
      }
      return replaceTransactionSplits(
        accessToken as string,
        selectedHouseholdId as string,
        detail.id,
        {
          amount_minor: totalMinor,
          expected_version: startVersion,
          splits: rows.map(({ category_id, goal_id, amountInput, note }) => ({
            category_id: category_id || null,
            goal_id: goal_id || null,
            amount_minor: parseAmountToMinorUnits(amountInput) as number,
            note: note.trim() || undefined,
          })),
        },
      );
    },
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: ["transactions", selectedHouseholdId] });
      queryClient.setQueryData(["transaction-detail", selectedHouseholdId, detail.id], updated);
      void queryClient.invalidateQueries({
        queryKey: ["transaction-provenance", selectedHouseholdId, detail.id],
      });
    },
    onError: (error: unknown) => {
      setFormError(
        error instanceof ApiError && error.status === 409
          ? "Die Buchung wurde inzwischen geändert. Öffne die Aufteilung erneut."
          : error instanceof Error
            ? error.message
            : "Splits konnten nicht gespeichert werden.",
      );
    },
  });

  const updateRow = (key: string, patch: Partial<SplitRow>) => {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const addRow = () => {
    setRows((current) => [
      ...current,
      { key: nextRowKey(), category_id: "", goal_id: "", amountInput: "", note: "" },
    ]);
  };

  const removeRow = (key: string) => {
    setRows((current) => (current.length > 1 ? current.filter((row) => row.key !== key) : current));
  };

  return (
    <form
      className="transaction-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (readOnly || saveMutation.isPending) return;
        setFormError(null);
        if (!canSubmit) {
          setFormError("Die Restsumme muss 0,00 € sein, bevor gespeichert werden kann.");
          return;
        }
        saveMutation.mutate(undefined, { onSuccess: onClose });
      }}
    >
      <label className="form-field">
        <span className="form-label">Gesamtbetrag</span>
        <input
          className="form-input form-input--mono"
          inputMode="decimal"
          readOnly={readOnly}
          value={totalInput}
          onChange={(event) => setTotalInput(event.target.value)}
        />
      </label>

      <div className="split-rows">
        {rows.map((row, index) => (
          <fieldset
            className="transaction-split"
            key={row.key}
            disabled={readOnly || saveMutation.isPending}
          >
            <legend className="transaction-split__legend">Teil {index + 1}</legend>
            <div className="form-field transaction-split__wide">
              <label className="form-label" htmlFor={`${row.key}-category`}>
                Kategorie
              </label>
              <CategoryPicker
                id={`${row.key}-category`}
                categoryGroups={categoryGroups}
                value={row.category_id}
                onChange={(value) => updateRow(row.key, { category_id: value })}
                aria-label="Kategorie dieses Splits"
                amountMinor={parseAmountToMinorUnits(row.amountInput)}
              />
            </div>
            <label className="form-field">
              <span className="form-label">Sparziel</span>
              <GoalSelect
                goals={goals}
                value={row.goal_id}
                onChange={(value) => updateRow(row.key, { goal_id: value })}
                className="form-input"
              />
            </label>
            <label className="form-field">
              <span className="form-label">Teilbetrag</span>
              <input
                className="form-input form-input--mono"
                inputMode="decimal"
                placeholder="0,00"
                value={row.amountInput}
                onChange={(event) => updateRow(row.key, { amountInput: event.target.value })}
              />
            </label>
            <label className="form-field transaction-split__wide">
              <span className="form-label">Notiz (optional)</span>
              <input
                className="form-input"
                value={row.note}
                onChange={(event) => updateRow(row.key, { note: event.target.value })}
              />
            </label>
            {!readOnly && rows.length > 1 && (
              <button
                type="button"
                className="btn-secondary transaction-split__remove"
                onClick={() => removeRow(row.key)}
                aria-label={`Teil ${index + 1} entfernen`}
              >
                Entfernen
              </button>
            )}
          </fieldset>
        ))}
      </div>

      {!readOnly && (
        <div className="transaction-form__footer">
          <button
            type="button"
            className="btn-secondary"
            onClick={addRow}
            disabled={saveMutation.isPending}
          >
            Teil hinzufügen
          </button>
          <p
            className={`split-remaining ${remaining === 0 ? "split-remaining--ok" : "split-remaining--error"}`}
            aria-live="polite"
          >
            Restsumme:{" "}
            {remaining === null ? "—" : formatMinorUnitsAsEuro(remaining, detail.currency)}
          </p>
        </div>
      )}

      {formError && (
        <p role="alert" className="status-error">
          {formError}
        </p>
      )}

      {!readOnly && (
        <div className="modal-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Abbrechen
          </button>
          <button
            type="submit"
            className="btn-primary"
            disabled={!canSubmit || saveMutation.isPending}
          >
            {saveMutation.isPending ? "Wird gespeichert…" : "Speichern"}
          </button>
        </div>
      )}
    </form>
  );
}
