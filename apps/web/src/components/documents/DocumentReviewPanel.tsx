import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useFormatDate } from "../../hooks/useProfile";
import {
  HEALTH_DOCUMENT_TYPE_LABELS,
  documentFilingSuggestionsQueryKey,
  getDocumentFilingSuggestions,
  type DocumentReviewChanges,
  type DocumentReviewState,
  type HouseholdDocumentDetail,
} from "../../lib/documentsApi";
import { NavIcon } from "../NavIcon";
import { useDocumentsContext } from "./useDocumentsContext";

export interface DocumentReviewAction {
  pending: boolean;
  error: string | null;
  continueAfter: boolean;
  onReview: (state: DocumentReviewState, changes?: DocumentReviewChanges) => void;
}

/** Ablage ist von der Texterkennung und der Bestaetigung einzelner Felder
 * getrennt. Vorschlaege werden erst mit dem ausdruecklichen Ablegen gespeichert. */
export function DocumentReviewPanel({
  doc,
  action,
  editing,
}: {
  doc: HouseholdDocumentDetail;
  action: DocumentReviewAction;
  editing: boolean;
}) {
  const { token, householdId, enabled } = useDocumentsContext();
  const { formatDate } = useFormatDate();
  const [skipTitle, setSkipTitle] = useState(false);
  const [skipTags, setSkipTags] = useState(false);
  const [takeLinkId, setTakeLinkId] = useState<string | null>(null);
  const [takeCollections, setTakeCollections] = useState<Set<string>>(() => new Set());
  // Gesundheitsbeleg nur auf ausdrueckliche Auswahl zuordnen (standardmaessig aus).
  const [takeHealth, setTakeHealth] = useState(false);
  const [healthPersonId, setHealthPersonId] = useState("");
  const ready = doc.status === "ready";
  const filed = Boolean(doc.filed_at);
  const finished = ready || doc.status === "failed";
  const suggestions = useQuery({
    queryKey: documentFilingSuggestionsQueryKey(householdId, doc.id, doc.updated_at),
    queryFn: () => getDocumentFilingSuggestions(token, householdId, doc.id),
    enabled: enabled && ready && !filed,
    staleTime: 60_000,
    retry: false,
  });
  const draft = suggestions.data;
  const tags = draft?.tags ?? [];
  const collections = draft?.collections ?? [];
  const linkKey = draft?.link ? `${draft.link.entity_type}:${draft.link.entity_id}` : null;
  const healthCandidates = draft?.health_person?.candidates ?? [];
  const chosenHealth =
    healthPersonId || draft?.health_person?.person_id || healthCandidates[0]?.person_id || "";
  const healthKind = draft?.health_person?.document_type
    ? HEALTH_DOCUMENT_TYPE_LABELS[draft.health_person.document_type]
    : undefined;
  const hasSuggestions = Boolean(
    draft?.title || tags.length || draft?.link || collections.length || healthCandidates.length,
  );
  const changes: DocumentReviewChanges = { expected_updated_at: doc.updated_at };
  if (draft?.title && !skipTitle) changes.title = draft.title;
  if (tags.length && !skipTags) changes.add_tags = tags;
  if (draft?.link && linkKey === takeLinkId)
    changes.link = {
      entity_type: draft.link.entity_type,
      entity_id: draft.link.entity_id,
    };
  const selectedCollections = collections.filter((item) => takeCollections.has(item.collection_id));
  if (selectedCollections.length)
    changes.collection_ids = selectedCollections.map((item) => item.collection_id);
  if (takeHealth && chosenHealth) changes.health_person_id = chosenHealth;
  const hasChanges = Object.keys(changes).length > 1;
  const locked = action.pending || editing;

  return (
    <section className="documents-review-panel" aria-label="Ablage">
      <div className="documents-review-main">
        <div className="documents-review-state">
          <span
            className={`documents-review-state-label${filed ? " documents-review-state-label--filed" : ""}`}
          >
            <NavIcon name={filed ? "folder" : "inbox"} className="documents-icon" />
            {filed ? "Abgelegt" : "Posteingang"}
          </span>
          {doc.filed_at ? (
            <span className="documents-muted">{formatDate(doc.filed_at)}</span>
          ) : (
            <span className="documents-muted">
              {editing
                ? "Bearbeitung zuerst abschließen"
                : ready
                  ? "Bereit zur Ablage"
                  : doc.status === "failed"
                    ? "Lesefehler prüfen"
                    : "Wird gelesen …"}
            </span>
          )}
        </div>
        {filed ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={locked}
            onClick={() => action.onReview("inbox")}
          >
            In Eingang verschieben
          </button>
        ) : (
          <button
            type="button"
            className="btn-primary documents-file-button"
            disabled={locked || !finished}
            onClick={() => action.onReview("filed", ready && hasChanges ? changes : undefined)}
          >
            {action.pending
              ? "Wird abgelegt …"
              : doc.status === "failed"
                ? "Trotz Fehler ablegen"
                : action.continueAfter
                  ? "Ablegen & weiter"
                  : "Ablegen"}
          </button>
        )}
      </div>
      {!filed && ready && hasSuggestions && !editing && (
        <fieldset className="documents-review-suggestions" disabled={action.pending}>
          <legend>
            <NavIcon name="sparkles" className="documents-icon" /> Ablagevorschläge
          </legend>
          {healthCandidates.length > 0 && (
            <div className="documents-review-health">
              <label>
                <input
                  type="checkbox"
                  checked={takeHealth}
                  onChange={(event) => setTakeHealth(event.target.checked)}
                />
                <span>
                  <small>Möglicher Gesundheitsbeleg{healthKind ? ` · ${healthKind}` : ""}</small>
                  Als Gesundheitsbeleg zuordnen und in Erstattungen führen
                </span>
              </label>
              {healthCandidates.length > 1 && (
                <select
                  aria-label="Versicherte Person"
                  value={chosenHealth}
                  onChange={(event) => setHealthPersonId(event.target.value)}
                >
                  {healthCandidates.map((person) => (
                    <option key={person.person_id} value={person.person_id}>
                      {person.display_name}
                    </option>
                  ))}
                </select>
              )}
              {healthCandidates.length === 1 && (
                <span className="documents-muted">für {healthCandidates[0]?.display_name}</span>
              )}
            </div>
          )}
          {draft?.title && (
            <label>
              <input
                type="checkbox"
                checked={!skipTitle}
                onChange={(event) => setSkipTitle(!event.target.checked)}
              />
              <span>
                <small>Titel</small>
                {draft.title}
              </span>
            </label>
          )}
          {tags.length > 0 && (
            <label>
              <input
                type="checkbox"
                checked={!skipTags}
                onChange={(event) => setSkipTags(!event.target.checked)}
              />
              <span>
                <small>{tags.length === 1 ? "Tag" : "Tags"}</small>
                {tags.join(", ")}
              </span>
            </label>
          )}
          {draft?.link && (
            <label>
              <input
                type="checkbox"
                checked={linkKey === takeLinkId}
                onChange={(event) => setTakeLinkId(event.target.checked ? linkKey : null)}
              />
              <span>
                <small>
                  {draft.link.reason === "policy_number"
                    ? "Passende Policennummer"
                    : draft.link.reason === "invoice_match"
                      ? "Betrag, Zeitraum und Zahlungsempfänger stimmen überein"
                      : "Übereinstimmender Anbieter"}
                </small>
                {draft.link.entity_label} verknüpfen
              </span>
            </label>
          )}
          {collections.map((item) => (
            <label key={item.collection_id}>
              <input
                type="checkbox"
                checked={takeCollections.has(item.collection_id)}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setTakeCollections((previous) => {
                    const next = new Set(previous);
                    if (checked) next.add(item.collection_id);
                    else next.delete(item.collection_id);
                    return next;
                  });
                }}
              />
              <span>
                <small>
                  Passende Akte ·{" "}
                  {item.reason === "rule"
                    ? "Gemerkte Regel"
                    : item.reason === "tag"
                      ? "Tag"
                      : item.reason === "title"
                        ? "Titel"
                        : "Volltext"}
                </small>
                {item.collection_name} hinzufügen
              </span>
            </label>
          ))}
          <p className="documents-muted">Ausgewählte Vorschläge werden beim Ablegen übernommen.</p>
        </fieldset>
      )}
      {!filed && ready && suggestions.isError && (
        <p className="documents-muted">
          Ablagevorschläge sind momentan nicht verfügbar. Ablegen bleibt möglich.
        </p>
      )}
      {action.error && (
        <p className="documents-error" role="alert">
          {action.error}
        </p>
      )}
    </section>
  );
}
