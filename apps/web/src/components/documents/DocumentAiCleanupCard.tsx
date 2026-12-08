import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Modal } from "../Modal";
import { NavIcon } from "../NavIcon";
import { useAISettings, type AISettingsView } from "../../hooks/useAISettings";
import { useStoredState } from "../../hooks/useStoredState";
import { AI_SETTINGS_PATH } from "../../lib/aiReasons";
import {
  documentCountLabel,
  filingSettingsQueryKey,
  getFilingSettings,
  startFilingCleanup,
} from "../../lib/documentAiApi";
import { documentErrorMessage, documentsQueryKey } from "../../lib/documentsApi";
import { DocumentAiTaskProgress } from "./DocumentAiTaskProgress";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentAi.css";

export interface DocumentAiCleanupCardProps {
  /** Alle Dokumente des Haushalts; ohne Dokumente gibt es nichts aufzuräumen. */
  documentCount: number | undefined;
}

/**
 * Ziel ausserhalb des Heimnetzes, an das die Dokumenttexte gehen (Anbietername
 * oder Adresse); null, wenn die KI im Heimnetz läuft.
 */
function remoteTarget(settings: AISettingsView | undefined): string | null {
  if (!settings) return null;
  const info = settings.providers?.find((provider) => provider.id === settings.provider);
  const leaves = settings.privacy ? settings.privacy.leaves_home : Boolean(info?.leaves_house);
  if (!leaves) return null;
  if (info?.leaves_house) return info.name;
  return settings.privacy?.target ?? info?.name ?? "einen externen KI-Anbieter";
}

/**
 * Angebot für den Owner, solange die KI-Ablage aus ist: den ganzen Bestand
 * einmal von der KI ordnen lassen (schaltet die Ablage mit Umfang "alle" ein).
 * Nach dem Start zeigt die Karte den Fortschritt.
 */
export function DocumentAiCleanupCard({ documentCount }: DocumentAiCleanupCardProps) {
  const { householdId, enabled } = useDocumentsContext();
  if (!enabled) return null;
  return <CleanupCard key={householdId} householdId={householdId} documentCount={documentCount} />;
}

function CleanupCard({
  householdId,
  documentCount,
}: DocumentAiCleanupCardProps & { householdId: string }) {
  const { token, enabled } = useDocumentsContext();
  const queryClient = useQueryClient();
  const titleId = useId();
  const settingsQuery = useQuery({
    queryKey: filingSettingsQueryKey(householdId),
    queryFn: () => getFilingSettings(token, householdId),
    enabled,
    retry: false,
  });
  const aiSettings = useAISettings();
  const [dismissed, setDismissed] = useStoredState(
    `dokumente.ki-aufraeumen.spaeter.${householdId}`,
    false,
  );
  const [confirming, setConfirming] = useState(false);
  const [closed, setClosed] = useState(false);
  const invalidateDocuments = () =>
    void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
  const start = useMutation({
    mutationFn: () => startFilingCleanup(token, householdId),
    onSuccess: () => {
      setConfirming(false);
      invalidateDocuments();
    },
  });

  if (closed) return null;

  // Nach dem Start bleibt die Karte stehen (die Ablage ist dann eingeschaltet).
  if (start.data) {
    const { task_id: taskId, requested } = start.data;
    return (
      <section className="document-ai-cleanup" aria-labelledby={titleId}>
        <h3 id={titleId} className="document-ai-cleanup__title">
          <NavIcon name="sparkles" className="documents-icon" /> Mit KI aufräumen
        </h3>
        {requested > 0 && (
          <p className="documents-muted">
            {documentCountLabel(requested)} angefragt. Die KI-Ablage bleibt eingeschaltet und legt
            auch neue Dokumente ab.
          </p>
        )}
        {taskId ? (
          <DocumentAiTaskProgress
            key={taskId}
            taskId={taskId}
            canCancel
            onSettled={invalidateDocuments}
          />
        ) : (
          <p role="status">
            Es gibt gerade nichts aufzuräumen. Die KI-Ablage ist eingeschaltet und legt neue
            Dokumente ab.
          </p>
        )}
        <div className="document-ai-actions">
          <button type="button" className="btn-secondary" onClick={() => setClosed(true)}>
            Schließen
          </button>
        </div>
      </section>
    );
  }

  const settings = settingsQuery.data;
  if (
    !settings ||
    settings.enabled !== false ||
    settings.can_change !== true ||
    !documentCount ||
    documentCount <= 0 ||
    dismissed ||
    !aiSettings.data
  ) {
    return null;
  }

  const later = (
    <button type="button" className="btn-secondary" onClick={() => setDismissed(true)}>
      Später
    </button>
  );

  if (!aiSettings.data.is_enabled) {
    return (
      <section className="document-ai-cleanup" aria-labelledby={titleId}>
        <h3 id={titleId} className="document-ai-cleanup__title">
          <NavIcon name="sparkles" className="documents-icon" /> Mit KI aufräumen
        </h3>
        <p>
          Die KI kann deine {documentCountLabel(documentCount)} ordnen – dafür muss sie für diesen
          Haushalt eingeschaltet sein.
        </p>
        <div className="document-ai-actions">
          <Link className="btn-secondary" to={AI_SETTINGS_PATH}>
            KI-Einstellungen öffnen
          </Link>
          {later}
        </div>
      </section>
    );
  }

  const remote = remoteTarget(aiSettings.data);
  const allLabel =
    documentCount === 1 ? "das Dokument" : `alle ${documentCountLabel(documentCount)}`;

  return (
    <section className="document-ai-cleanup" aria-labelledby={titleId}>
      <h3 id={titleId} className="document-ai-cleanup__title">
        <NavIcon name="sparkles" className="documents-icon" /> Mit KI aufräumen
      </h3>
      <p>
        Die KI liest {allLabel}, auch den Text von Gesundheitsbelegen; neue Akten dafür sind privat.
        Sie setzt Titel, Tags, Typ und Datum, sortiert in deine Akten, legt neue (Unter-)Akten an,
        wenn nichts passt, und blendet Duplikate aus.
      </p>
      <p className="documents-muted">
        Von Hand gesetzte Werte bleiben. Alles lässt sich pro Dokument und für den ganzen Lauf
        zurücknehmen.
        {remote ? ` Die Dokumenttexte gehen dafür an ${remote} – außerhalb deines Heimnetzes.` : ""}
      </p>
      <div className="document-ai-actions">
        <button
          type="button"
          className="btn-primary"
          onClick={() => {
            start.reset();
            setConfirming(true);
          }}
        >
          Mit KI aufräumen
        </button>
        {later}
      </div>
      {confirming && (
        <Modal title="Mit KI aufräumen?" onClose={() => !start.isPending && setConfirming(false)}>
          <p className="card-body">
            Die KI-Ablage wird für alle Dokumente eingeschaltet und arbeitet jetzt{" "}
            {documentCount === 1 ? "das Dokument" : `die ${documentCountLabel(documentCount)}`} im
            Hintergrund ab – auch Gesundheitsbelege. Danach legt sie auch neue Dokumente ab;
            ausschalten lässt sie sich jederzeit unter „KI-Ablage“.
          </p>
          {remote && (
            <p className="card-body">
              Die Dokumenttexte werden dafür an {remote} gesendet (außerhalb deines Heimnetzes).
            </p>
          )}
          {start.error && (
            <p role="alert" className="documents-error">
              {documentErrorMessage(start.error)}
            </p>
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setConfirming(false)}
              disabled={start.isPending}
            >
              Abbrechen
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={() => start.mutate()}
              disabled={start.isPending}
            >
              {start.isPending ? "Wird gestartet …" : "Jetzt aufräumen"}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
