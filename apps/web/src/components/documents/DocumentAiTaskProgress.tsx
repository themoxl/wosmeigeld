import { useEffect, useEffectEvent, useRef } from "react";
import { isAiTaskWorking, useAiTask, useCancelAiTask } from "../../hooks/useAiTaskQueue";
import { describeFilingCounts } from "../../lib/documentAiApi";
import { documentErrorMessage } from "../../lib/documentsApi";
import "./documentAi.css";

interface DocumentAiTaskProgressProps {
  taskId: string;
  /** Abbrechen nur mit Schreibrecht. */
  canCancel: boolean;
  /** Einmal, sobald die Aufgabe nicht mehr läuft (fertig, fehlgeschlagen, abgebrochen). */
  onSettled?: () => void;
}

/**
 * Fortschritt der KI-Ablage (Aufgabe vom Typ document_filing): "Dokument 12
 * von 140", Abbrechen und danach das Ergebnis aus result_summary.
 */
export function DocumentAiTaskProgress({
  taskId,
  canCancel,
  onSettled,
}: DocumentAiTaskProgressProps) {
  const taskQuery = useAiTask(taskId);
  const cancel = useCancelAiTask();
  const task = taskQuery.data;
  const settled = Boolean(
    task && !isAiTaskWorking(task) && task.status !== "awaiting_confirmation",
  );
  const reported = useRef(false);
  const settle = useEffectEvent(() => onSettled?.());

  useEffect(() => {
    if (!settled || reported.current) return;
    reported.current = true;
    settle();
  }, [settled]);

  if (!task) {
    return (
      <div className="document-ai-progress">
        <p role="status" className="documents-muted">
          {taskQuery.error
            ? `Der Stand der KI-Ablage ist gerade nicht abrufbar. ${documentErrorMessage(taskQuery.error)}`
            : "KI-Ablage wird gestartet …"}
        </p>
      </div>
    );
  }

  const total = task.progress_total ?? 0;
  const current = Math.min(task.progress_current, total || task.progress_current);
  let text: string;
  if (task.status === "queued") {
    text = task.status_message || "Wartet in der KI-Warteschlange …";
  } else if (task.status === "running" || task.status === "awaiting_confirmation") {
    text =
      task.status_message ||
      (total > 0 ? `Dokument ${current} von ${total}` : "Die KI liest die Dokumente …");
  } else if (task.status === "completed") {
    const counts = describeFilingCounts(task.result_summary);
    text = counts ? `Fertig: ${counts}.` : "Fertig.";
  } else if (task.status === "cancelled") {
    text =
      "Abgebrochen. Was die KI schon abgelegt hat, bleibt – du kannst es pro Dokument oder für den Lauf zurücknehmen.";
  } else {
    text = `KI-Ablage fehlgeschlagen${task.error_message ? `: ${task.error_message}` : "."}`;
  }
  const working = isAiTaskWorking(task);

  return (
    <div className="document-ai-progress">
      <p
        role={task.status === "failed" ? "alert" : "status"}
        className={task.status === "failed" ? "documents-error" : undefined}
      >
        {text}
      </p>
      {working && total > 0 && (
        <progress
          className="document-ai-progress__bar"
          max={total}
          value={current}
          aria-label="Fortschritt der KI-Ablage"
        />
      )}
      {working && canCancel && (
        <div className="document-ai-actions">
          {task.cancel_requested ? (
            <span className="documents-muted">Wird nach dem aktuellen Dokument abgebrochen …</span>
          ) : (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => cancel.mutate(task.id)}
              disabled={cancel.isPending}
            >
              {cancel.isPending ? "Wird abgebrochen …" : "Abbrechen"}
            </button>
          )}
        </div>
      )}
      {cancel.error && (
        <p role="alert" className="documents-error">
          {documentErrorMessage(cancel.error)}
        </p>
      )}
    </div>
  );
}
