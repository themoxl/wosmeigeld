import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { contractsQueryKey, useInvalidateContracts } from "../../hooks/useContracts";
import { ApiError, listContracts } from "../../lib/api";
import {
  createInsurancePolicy,
  FREQUENCY_LABEL,
  insurancePoliciesQueryKey,
  invalidateInsuranceQueries,
  PREMIUM_PAYER_LABEL,
  type Frequency,
  type InsuranceLine,
  type InsurancePolicy,
  type InsurancePolicyCreateInput,
  type PremiumPayer,
} from "../../lib/insuranceApi";
import { formatMinorUnitsAsEuro, parseAmountToMinorUnits } from "../../lib/money";
import "./newInsurancePolicyForm.css";

type PremiumSource = "none" | "contract" | "external";

const FREQUENCIES: Frequency[] = [
  "monthly",
  "quarterly",
  "semiannual",
  "yearly",
  "weekly",
  "single",
];
const PAYERS: PremiumPayer[] = ["employer", "self_payroll", "partner", "other"];

function createErrorMessage(error: Error): string {
  if (error instanceof ApiError) {
    switch (error.detail) {
      case "insurance_policy_number_duplicate":
        return "Diese Policennummer ist bei dem Versicherer bereits erfasst.";
      case "insurance_contract_already_linked":
        return "Der gewählte Vertrag ist bereits mit einer Police verknüpft.";
      case "insurance_contract_not_found":
        return "Der gewählte Vertrag ist nicht mehr verfügbar.";
      case "insurance_line_unknown":
        return "Die gewählte Sparte ist nicht mehr verfügbar.";
    }
    if (error.isNetworkError) {
      return "Keine Verbindung. Bitte versuche es erneut.";
    }
    if (error.status === 403) {
      return "Für diesen Haushalt fehlt das Recht, Policen anzulegen.";
    }
  }
  return "Die Police konnte nicht gespeichert werden. Bitte versuche es erneut.";
}

interface NewInsurancePolicyFormProps {
  token: string;
  householdId: string;
  policies: InsurancePolicy[];
  lines: InsuranceLine[];
  linesLoading: boolean;
  linesError: boolean;
  initialLineKey?: string;
  onReloadLines: () => void;
  onCreated: (policy: InsurancePolicy) => void;
  onClose: () => void;
}

/** Die Erfassung nutzt dieselben drei Beitragswege wie der bestehende API-Endpunkt. */
export function NewInsurancePolicyForm({
  token,
  householdId,
  policies,
  lines,
  linesLoading,
  linesError,
  initialLineKey,
  onReloadLines,
  onCreated,
  onClose,
}: NewInsurancePolicyFormProps) {
  const id = useId();
  const queryClient = useQueryClient();
  const invalidateContracts = useInvalidateContracts();
  const [insurerName, setInsurerName] = useState("");
  const [lineKey, setLineKey] = useState(initialLineKey ?? "unknown");
  const [policyNumber, setPolicyNumber] = useState("");
  const [premiumSource, setPremiumSource] = useState<PremiumSource>("none");
  const [contractId, setContractId] = useState("");
  const [amount, setAmount] = useState("");
  const [frequency, setFrequency] = useState<Frequency | "">("");
  const [payer, setPayer] = useState<PremiumPayer | "">("");
  const [claimsPhone, setClaimsPhone] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const contractsQuery = useQuery({
    queryKey: [...contractsQueryKey(householdId), { includeEnded: false }],
    queryFn: () => listContracts(token, householdId, { includeEnded: false }),
    enabled: premiumSource === "contract",
    retry: false,
  });

  const linkedContracts = new Set(
    policies
      .filter((policy) => policy.status !== "entered_in_error")
      .map((policy) => policy.premium.contract_id),
  );
  const contracts = (contractsQuery.data ?? []).filter(
    (contract) => contract.direction === "expense" && !linkedContracts.has(contract.id),
  );
  const offeredLines = lines
    .filter((line) => line.line_key !== "unknown")
    .sort((a, b) => a.label.localeCompare(b.label, "de"));

  const create = useMutation({
    mutationFn: (input: InsurancePolicyCreateInput) =>
      createInsurancePolicy(token, householdId, input),
    retry: false,
    onSuccess: async (policy) => {
      const policyKey = insurancePoliciesQueryKey(householdId);
      await queryClient.cancelQueries({ queryKey: policyKey, exact: true });
      queryClient.setQueryData<InsurancePolicy[]>(policyKey, (current) => [
        policy,
        ...(current ?? []).filter((item) => item.id !== policy.id),
      ]);
      void invalidateInsuranceQueries(queryClient, householdId);
      invalidateContracts();
    },
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (create.isPending) return;

    const insurer = insurerName.trim();
    if (insurer === "") {
      setValidationError("Bitte gib den Versicherer an.");
      return;
    }
    const input: InsurancePolicyCreateInput = {
      insurer_name: insurer,
      line_key: lineKey,
      policy_number: policyNumber.trim() || null,
      claims_phone: claimsPhone.trim() || null,
    };
    if (premiumSource === "contract") {
      if (!contracts.some((contract) => contract.id === contractId)) {
        setValidationError("Bitte wähle einen Ausgabenvertrag.");
        return;
      }
      input.contract_id = contractId;
    } else if (premiumSource === "external") {
      const premiumMinor = parseAmountToMinorUnits(amount);
      if (premiumMinor === null || !Number.isSafeInteger(premiumMinor) || premiumMinor <= 0) {
        setValidationError("Bitte gib einen Beitrag über 0 € ein.");
        return;
      }
      if (!frequency || !payer) {
        setValidationError("Bitte wähle die Zahlweise und wer den Beitrag zahlt.");
        return;
      }
      input.external = {
        external_premium_minor: premiumMinor,
        external_frequency: frequency,
        premium_payer: payer,
      };
    }
    setValidationError(null);
    // Dieser UI-Callback läuft nur solange das Formular noch offen ist.
    create.mutate(input, { onSuccess: onCreated });
  };

  return (
    <form className="insurance-policy-form" onSubmit={submit}>
      <fieldset
        className="insurance-policy-form__fields"
        disabled={create.isPending}
        onChange={() => {
          if (validationError) setValidationError(null);
          if (create.isError) create.reset();
        }}
      >
        <div className="form-field">
          <label className="form-label" htmlFor={id + "-insurer"}>
            Versicherer
          </label>
          <input
            id={id + "-insurer"}
            className="form-input"
            value={insurerName}
            onChange={(event) => setInsurerName(event.target.value)}
            maxLength={160}
            required
          />
        </div>

        <div className="insurance-policy-form__row">
          <div className="form-field">
            <label className="form-label" htmlFor={id + "-line"}>
              Sparte
            </label>
            <select
              id={id + "-line"}
              className="form-input"
              value={lineKey}
              onChange={(event) => setLineKey(event.target.value)}
            >
              <option value="unknown">Noch offen</option>
              {offeredLines.map((line) => (
                <option key={line.line_key} value={line.line_key}>
                  {line.label}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor={id + "-number"}>
              Policennummer (optional)
            </label>
            <input
              id={id + "-number"}
              className="form-input"
              value={policyNumber}
              onChange={(event) => setPolicyNumber(event.target.value)}
              maxLength={80}
            />
          </div>
        </div>
        {linesLoading && (
          <p role="status" className="insurance-note">
            Sparten werden geladen …
          </p>
        )}
        {linesError && (
          <p role="status" className="insurance-note">
            Sparten konnten nicht geladen werden.{" "}
            <button type="button" className="btn-secondary" onClick={onReloadLines}>
              Sparten erneut laden
            </button>
          </p>
        )}

        <div className="form-field">
          <label className="form-label" htmlFor={id + "-premium"}>
            Beitragsquelle
          </label>
          <select
            id={id + "-premium"}
            className="form-input"
            value={premiumSource}
            onChange={(event) => setPremiumSource(event.target.value as PremiumSource)}
          >
            <option value="none">Noch offen</option>
            <option value="contract">Über einen Vertrag</option>
            <option value="external">Über Gehalt oder andere Zahler</option>
          </select>
        </div>

        {premiumSource === "contract" && (
          <div className="insurance-policy-form__extra">
            {contractsQuery.isPending && (
              <p role="status" className="insurance-note">
                Verträge werden geladen …
              </p>
            )}
            {contractsQuery.isError && (
              <p role="status" className="insurance-note">
                Verträge konnten nicht geladen werden.{" "}
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void contractsQuery.refetch()}
                >
                  Verträge erneut laden
                </button>
              </p>
            )}
            {contractsQuery.isSuccess && contracts.length === 0 && (
              <p role="status" className="insurance-note">
                Kein freier Ausgabenvertrag vorhanden.
              </p>
            )}
            {contracts.length > 0 && (
              <div className="form-field">
                <label className="form-label" htmlFor={id + "-contract"}>
                  Ausgabenvertrag
                </label>
                <select
                  id={id + "-contract"}
                  className="form-input"
                  value={contractId}
                  onChange={(event) => setContractId(event.target.value)}
                  required
                >
                  <option value="">Vertrag auswählen</option>
                  {contracts.map((contract) => (
                    <option value={contract.id} key={contract.id}>
                      {contract.name} · {formatMinorUnitsAsEuro(contract.amount_minor)} ·{" "}
                      {FREQUENCY_LABEL[contract.frequency]}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}

        {premiumSource === "external" && (
          <div className="insurance-policy-form__extra">
            <div className="insurance-policy-form__row">
              <div className="form-field">
                <label className="form-label" htmlFor={id + "-amount"}>
                  Betrag (€)
                </label>
                <input
                  id={id + "-amount"}
                  className="form-input form-input--mono"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  inputMode="decimal"
                  required
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor={id + "-frequency"}>
                  Zahlweise
                </label>
                <select
                  id={id + "-frequency"}
                  className="form-input"
                  value={frequency}
                  onChange={(event) => setFrequency(event.target.value as Frequency | "")}
                  required
                >
                  <option value="">Zahlweise auswählen</option>
                  {FREQUENCIES.map((option) => (
                    <option key={option} value={option}>
                      {FREQUENCY_LABEL[option]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor={id + "-payer"}>
                Wer zahlt?
              </label>
              <select
                id={id + "-payer"}
                className="form-input"
                value={payer}
                onChange={(event) => setPayer(event.target.value as PremiumPayer | "")}
                required
              >
                <option value="">Zahler auswählen</option>
                {PAYERS.map((option) => (
                  <option key={option} value={option}>
                    {PREMIUM_PAYER_LABEL[option]}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}

        <details className="insurance-policy-form__contact">
          <summary>Kontakt ergänzen</summary>
          <div className="form-field">
            <label className="form-label" htmlFor={id + "-phone"}>
              Schadenhotline
            </label>
            <input
              id={id + "-phone"}
              className="form-input"
              type="tel"
              value={claimsPhone}
              onChange={(event) => setClaimsPhone(event.target.value)}
            />
          </div>
        </details>
      </fieldset>

      {(validationError || create.error) && (
        <p role="alert" className="insurance-error">
          {validationError ?? (create.error ? createErrorMessage(create.error) : null)}
        </p>
      )}
      <div className="insurance-policy-form__actions">
        <button
          type="button"
          className="insurance-quiet-action"
          onClick={onClose}
          disabled={create.isPending}
        >
          Abbrechen
        </button>
        <button
          type="submit"
          className="btn-primary"
          disabled={create.isPending || (premiumSource === "contract" && contracts.length === 0)}
        >
          {create.isPending ? "Wird angelegt …" : "Police anlegen"}
        </button>
      </div>
    </form>
  );
}
