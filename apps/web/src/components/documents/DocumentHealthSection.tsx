import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  HEALTH_DOCUMENT_TYPE_LABELS,
  assignHealthPerson,
  dismissHealthSuggestion,
  documentErrorMessage,
  documentsQueryKey,
  unassignHealthPerson,
  type HouseholdDocument,
} from "../../lib/documentsApi";
import { listReimbursementPeople } from "../../lib/reimbursementsApi";
import { useDocumentsContext } from "./useDocumentsContext";

type HealthDocument = Pick<
  HouseholdDocument,
  | "id"
  | "status"
  | "health_person_id"
  | "health_person_name"
  | "health_suggested"
  | "health_suggested_person_id"
  | "health_document_type"
  | "reimbursement_document_id"
>;

export interface DocumentHealthSectionProps {
  doc: HealthDocument;
  /** Darf der Nutzer dieses Dokument ändern (Rolle und Gesundheitsfreigabe)? */
  canEdit: boolean;
}

/**
 * Gesundheitsbeleg im DMS: zeigt die Zuordnung zu einer versicherten Person,
 * führt zu Erstattungen und lässt zuordnen, aufheben oder einen Vorschlag der
 * Erkennung ablehnen. Zur Auswahl stehen nur Personen, deren Belege der
 * Nutzer verwalten darf.
 */
export function DocumentHealthSection({ doc, canEdit }: DocumentHealthSectionProps) {
  const { token, householdId, enabled } = useDocumentsContext();
  const queryClient = useQueryClient();
  const baseId = useId();
  const assigned = Boolean(doc.health_person_id);
  const suggested = !assigned && Boolean(doc.health_suggested);
  const [open, setOpen] = useState(false);
  const peopleQuery = useQuery({
    queryKey: ["reimbursement-people", householdId],
    queryFn: () => listReimbursementPeople(token, householdId),
    enabled: enabled && canEdit,
    staleTime: 60_000,
  });
  const people = (peopleQuery.data ?? []).filter(
    (person) => person.is_active && person.can_manage !== false,
  );
  const preselected =
    people.find((person) => person.id === doc.health_suggested_person_id)?.id ??
    (people.length === 1 ? people[0]?.id : undefined) ??
    "";
  const [personId, setPersonId] = useState<string>("");
  const chosen = personId || preselected;

  const refresh = () => queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
  const assign = useMutation({
    mutationFn: (target: string) => assignHealthPerson(token, householdId, doc.id, target),
    onSuccess: async () => {
      setOpen(false);
      await Promise.all([
        refresh(),
        // Erstattungen fuehrt den Beleg jetzt; deren Listen neu laden.
        queryClient.invalidateQueries({
          predicate: (query) => String(query.queryKey[0]).startsWith("reimbursement"),
        }),
      ]);
    },
  });
  const unassign = useMutation({
    mutationFn: () => unassignHealthPerson(token, householdId, doc.id),
    onSuccess: refresh,
  });
  const dismiss = useMutation({
    mutationFn: () => dismissHealthSuggestion(token, householdId, doc.id),
    onSuccess: refresh,
  });
  const pending = assign.isPending || unassign.isPending || dismiss.isPending;
  const error = assign.error ?? unassign.error ?? dismiss.error;
  const kind = doc.health_document_type
    ? HEALTH_DOCUMENT_TYPE_LABELS[doc.health_document_type]
    : undefined;

  // Allgemeine Dokumente: nur anbieten, wenn es eine verwaltbare Person gibt.
  if (!assigned && !suggested && (!canEdit || people.length === 0 || doc.status !== "ready")) {
    return null;
  }

  const personSelect = (
    <label className="documents-health-person">
      <span>Versicherte Person</span>
      <select
        value={chosen}
        onChange={(event) => setPersonId(event.target.value)}
        disabled={pending}
      >
        {!preselected && <option value="">Bitte wählen</option>}
        {people.map((person) => (
          <option key={person.id} value={person.id}>
            {person.display_name}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section
      className={`documents-health${suggested ? " documents-health--suggested" : ""}`}
      aria-labelledby={`${baseId}-health`}
    >
      <h3 id={`${baseId}-health`}>Gesundheitsbeleg</h3>
      {assigned ? (
        <>
          <p>
            {kind ? `${kind} von ` : "Beleg von "}
            <strong>{doc.health_person_name ?? "einer versicherten Person"}</strong>. Nur mit
            Gesundheitsfreigabe sichtbar; wer sie hat, kann ihn auch mit Thea durchsuchen und von
            der KI-Ablage ordnen lassen. Globale Suche, Export und Home Assistant bekommen den Text
            nie.
          </p>
          <div className="documents-health-actions">
            {doc.reimbursement_document_id ? (
              <a
                className="btn-secondary"
                href={`/erstattungen?document_id=${encodeURIComponent(doc.reimbursement_document_id)}`}
              >
                In Erstattungen öffnen
              </a>
            ) : (
              canEdit &&
              doc.health_person_id && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => assign.mutate(doc.health_person_id as string)}
                  disabled={pending}
                >
                  {assign.isPending ? "Wird übernommen …" : "In Erstattungen führen"}
                </button>
              )
            )}
            {canEdit && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => unassign.mutate()}
                disabled={pending || Boolean(doc.reimbursement_document_id)}
                title={
                  doc.reimbursement_document_id
                    ? "Erst in Erstattungen entfernen, dann aufheben."
                    : "Wieder ein allgemeines Dokument"
                }
              >
                {unassign.isPending ? "Wird aufgehoben …" : "Zuordnung aufheben"}
              </button>
            )}
          </div>
          {canEdit && doc.reimbursement_document_id && (
            <p className="documents-muted">
              Zum Aufheben den Beleg zuerst in Erstattungen entfernen.
            </p>
          )}
        </>
      ) : suggested ? (
        <>
          <p>
            Die Erkennung hält das für einen Gesundheitsbeleg
            {kind ? ` (${kind})` : ""}, ist sich aber nicht sicher. Zugeordnet wird er privat und in
            Erstattungen geführt.
          </p>
          {canEdit && people.length > 0 && personSelect}
          {canEdit && peopleQuery.isSuccess && people.length === 0 && (
            <p className="documents-muted">
              Es gibt keine versicherte Person, deren Belege du verwalten darfst.
            </p>
          )}
          {canEdit && (
            <div className="documents-health-actions">
              {people.length > 0 && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => chosen && assign.mutate(chosen)}
                  disabled={pending || !chosen}
                >
                  {assign.isPending ? "Wird zugeordnet …" : "Als Gesundheitsbeleg zuordnen"}
                </button>
              )}
              <button
                type="button"
                className="btn-secondary"
                onClick={() => dismiss.mutate()}
                disabled={pending}
              >
                {dismiss.isPending ? "Wird gespeichert …" : "Kein Gesundheitsbeleg"}
              </button>
            </div>
          )}
        </>
      ) : open ? (
        <>
          <p className="documents-muted">
            Der Beleg wird privat (nur mit Gesundheitsfreigabe sichtbar) und in Erstattungen
            ausgelesen.
          </p>
          {personSelect}
          <div className="documents-health-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => chosen && assign.mutate(chosen)}
              disabled={pending || !chosen}
            >
              {assign.isPending ? "Wird zugeordnet …" : "Zuordnen"}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>
              Abbrechen
            </button>
          </div>
        </>
      ) : (
        <button type="button" className="documents-link-button" onClick={() => setOpen(true)}>
          Als Gesundheitsbeleg zuordnen
        </button>
      )}
      {error && (
        <p className="documents-error" role="alert">
          {documentErrorMessage(error)}
        </p>
      )}
    </section>
  );
}
