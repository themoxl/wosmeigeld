import { HEALTH_DOCUMENT_TYPE_LABELS, type HouseholdDocument } from "../../lib/documentsApi";

type HealthFields = Pick<
  HouseholdDocument,
  "health_person_id" | "health_person_name" | "health_suggested" | "health_document_type"
>;

/** Kennzeichnet Gesundheitsbelege und offene Vorschläge der Erkennung. */
export function HealthChip({ document }: { document: HealthFields }) {
  const kind = document.health_document_type
    ? HEALTH_DOCUMENT_TYPE_LABELS[document.health_document_type]
    : undefined;
  if (document.health_person_id) {
    const label = document.health_person_name
      ? `Gesundheitsbeleg · ${document.health_person_name}`
      : "Gesundheitsbeleg";
    return (
      <span
        className="documents-chip documents-chip--health"
        title={`${kind ? `${kind}. ` : ""}Nur mit Gesundheitsfreigabe sichtbar.`}
      >
        {label}
      </span>
    );
  }
  if (document.health_suggested) {
    return (
      <span
        className="documents-chip documents-chip--health-suggested"
        title={kind ? `Vermutlich: ${kind}` : "Die Erkennung ist sich nicht sicher."}
      >
        Möglicher Gesundheitsbeleg
      </span>
    );
  }
  return null;
}
