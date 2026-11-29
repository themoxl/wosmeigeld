import { useId, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  listAssetsAndDebts,
  listContracts,
  listDebtPlans,
  listDishes,
  listFundingPrograms,
  listProjects,
  listTransactions,
} from "../../lib/api";
import { listInsuranceClaims, listInsurancePolicies } from "../../lib/insuranceApi";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import { useFormatDate } from "../../hooks/useProfile";
import {
  ENTITY_TYPES,
  ENTITY_TYPE_LABEL,
  entityPath,
  type EntityType,
  type HouseholdDocumentLink,
} from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";

interface EntityOption {
  id: string;
  label: string;
}

/** Auswahlliste der moeglichen Ziele einer Verknuepfung, je Art aus der
 *  vorhandenen API des jeweiligen Bereichs. Buchungen kommen ueber die Suche -
 *  eine vollstaendige Liste waere zu lang. */
function useEntityOptions(entityType: EntityType, search: string, active: boolean) {
  const { token, householdId, enabled } = useDocumentsContext();
  const { formatDate } = useFormatDate();
  const needsSearch = entityType === "transaction";
  return useQuery<EntityOption[]>({
    queryKey: ["document-link-targets", householdId, entityType, needsSearch ? search : ""],
    enabled: enabled && active && (!needsSearch || search.trim().length >= 2),
    staleTime: 60_000,
    queryFn: async () => {
      switch (entityType) {
        case "contract":
          return (await listContracts(token, householdId, { includeEnded: true })).map((item) => ({
            id: item.id,
            label: item.provider_label ? `${item.name} · ${item.provider_label}` : item.name,
          }));
        case "insurance_policy":
          return (await listInsurancePolicies(token, householdId)).map((item) => ({
            id: item.id,
            label: `${item.line_label} · ${item.insurer_name}${item.policy_number ? ` · ${item.policy_number}` : ""}`,
          }));
        case "insurance_claim":
          return (await listInsuranceClaims(token, householdId)).map((item) => ({
            id: item.id,
            label: `${item.title} · ${formatDate(item.occurred_on)}`,
          }));
        case "project":
          return (await listProjects(token, householdId)).map((item) => ({
            id: item.id,
            label: item.name,
          }));
        case "asset":
          return (await listAssetsAndDebts(token, householdId)).map((item) => ({
            id: item.id,
            label: item.name,
          }));
        case "debt":
          return (await listDebtPlans(token, householdId)).map((item) => ({
            id: item.id,
            label: item.name,
          }));
        case "dish":
          return (await listDishes(token, householdId)).map((item) => ({
            id: item.id,
            label: item.name,
          }));
        case "funding_program_version":
          return (await listFundingPrograms(token, householdId, { includeInactive: true })).flatMap(
            (item) =>
              item.current_version_id
                ? [
                    {
                      id: item.current_version_id,
                      label: `${item.title} · ${item.provider_name} · ${item.source_version ?? "Stand"}`,
                    },
                  ]
                : [],
          );
        case "transaction":
          return (
            await listTransactions(token, householdId, { search: search.trim(), limit: 20 })
          ).map((item) => ({
            id: item.id,
            label: `${formatDate(item.booked_date)} · ${item.payee_label ?? "Ohne Empfänger"} · ${formatMinorUnitsAsEuro(item.amount_minor, item.currency)}`,
          }));
      }
    },
  });
}

export interface DocumentLinksProps {
  links: HouseholdDocumentLink[];
  canEdit: boolean;
  pending: boolean;
  error: string | null;
  onAdd: (input: { entity_type: EntityType; entity_id: string; role: string | null }) => void;
  onRemove: (linkId: string) => void;
}

/** Verknuepfungen eines Dokuments: anzeigen, dorthin springen, anlegen, loesen. */
export function DocumentLinks({
  links,
  canEdit,
  pending,
  error,
  onAdd,
  onRemove,
}: DocumentLinksProps) {
  const baseId = useId();
  const [adding, setAdding] = useState(false);
  const [entityType, setEntityType] = useState<EntityType>("contract");
  const [entityId, setEntityId] = useState("");
  const [search, setSearch] = useState("");
  const [role, setRole] = useState("");
  // Erst laden, wenn jemand wirklich verknuepfen will.
  const options = useEntityOptions(entityType, search, adding && canEdit);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!entityId) return;
    onAdd({ entity_type: entityType, entity_id: entityId, role: role.trim() || null });
    setEntityId("");
    setRole("");
    setAdding(false);
  };

  return (
    <div className="documents-links">
      {links.length === 0 ? (
        <p className="documents-muted">Noch mit nichts verknüpft.</p>
      ) : (
        <ul className="documents-link-list">
          {links.map((link) => (
            <li key={link.id}>
              <span className="documents-chip">{ENTITY_TYPE_LABEL[link.entity_type]}</span>
              {link.entity_label ? (
                <Link to={entityPath(link.entity_type, link.entity_id, link.entity_parent_id)}>
                  {link.entity_label}
                </Link>
              ) : (
                <span className="documents-muted">für dich nicht sichtbar</span>
              )}
              {link.role && <span className="documents-muted">({link.role})</span>}
              {canEdit && (
                <button
                  type="button"
                  className="documents-link-button"
                  disabled={pending}
                  onClick={() => onRemove(link.id)}
                  aria-label={`Verknüpfung mit ${link.entity_label ?? ENTITY_TYPE_LABEL[link.entity_type]} lösen`}
                >
                  Lösen
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="documents-error" role="alert">
          {error}
        </p>
      )}
      {canEdit &&
        (adding ? (
          <form className="documents-link-form" onSubmit={submit} aria-label="Verknüpfung anlegen">
            <label className="documents-field-input">
              <span>Art</span>
              <select
                className="form-input"
                value={entityType}
                onChange={(event) => {
                  setEntityType(event.target.value as EntityType);
                  setEntityId("");
                }}
              >
                {ENTITY_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {ENTITY_TYPE_LABEL[type]}
                  </option>
                ))}
              </select>
            </label>
            {entityType === "transaction" && (
              <label className="documents-field-input">
                <span>Buchung suchen</span>
                <input
                  className="form-input"
                  type="search"
                  value={search}
                  placeholder="Empfänger oder Verwendungszweck"
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
            )}
            {entityType === "funding_program_version" && (
              <p className="documents-muted">
                Hier sind die aktuellen Katalogstände auswählbar. Ältere Stände können direkt in den
                Programmdetails verknüpft werden.
              </p>
            )}
            <label className="documents-field-input">
              <span>{ENTITY_TYPE_LABEL[entityType]}</span>
              <select
                className="form-input"
                id={`${baseId}-target`}
                value={entityId}
                onChange={(event) => setEntityId(event.target.value)}
                disabled={options.isLoading}
              >
                <option value="">
                  {options.isLoading
                    ? "Wird geladen …"
                    : entityType === "transaction" && search.trim().length < 2
                      ? "Erst suchen (mind. 2 Zeichen)"
                      : (options.data?.length ?? 0) === 0
                        ? "Nichts gefunden"
                        : "Bitte wählen"}
                </option>
                {(options.data ?? []).map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="documents-field-input">
              <span>Rolle (optional)</span>
              <input
                className="form-input"
                value={role}
                maxLength={60}
                placeholder="z. B. Vertragsunterlage"
                onChange={(event) => setRole(event.target.value)}
              />
            </label>
            {options.error && (
              <p className="documents-error" role="alert">
                Die Auswahl konnte nicht geladen werden.
              </p>
            )}
            <div className="documents-actions">
              <button type="submit" className="btn-primary" disabled={!entityId || pending}>
                Verknüpfen
              </button>
              <button type="button" className="btn-secondary" onClick={() => setAdding(false)}>
                Abbrechen
              </button>
            </div>
          </form>
        ) : (
          <button type="button" className="btn-secondary" onClick={() => setAdding(true)}>
            Verknüpfung anlegen
          </button>
        ))}
    </div>
  );
}
