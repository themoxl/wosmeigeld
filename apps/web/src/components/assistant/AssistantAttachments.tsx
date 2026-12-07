import { useContext } from "react";
import { Link } from "react-router-dom";
import type { AssistantAttachment } from "../../lib/assistantTypes";
import { TheaLinkContext } from "../thea/theaLinkContext";
import type { DraftAttachment } from "./useAssistantAttachments";

/** Router-Pfad zum Dokument im Haushalts-DMS (wie links.household_document der API). */
function attachmentPath(documentId: string): string {
  return `/dokumente?document_id=${encodeURIComponent(documentId)}`;
}

function attachmentNote(attachment: AssistantAttachment): string | null {
  if (attachment.status === "pending" || attachment.status === "processing") return "wird gelesen";
  if (attachment.status === "failed") return "nicht lesbar";
  return null;
}

/**
 * Anhaenge einer Frage im Verlauf (docs/THEA.md 4.10): je Dokument ein Chip
 * mit Verweis auf das Dokument; ein geloeschtes steht ohne Verweis da.
 */
export function AssistantMessageAttachments({
  attachments,
}: {
  attachments: AssistantAttachment[] | null | undefined;
}) {
  const { onFollowLink } = useContext(TheaLinkContext);
  if (!attachments?.length) return null;
  return (
    <ul className="assistant-attachments" aria-label="Angehängte Dokumente">
      {attachments.map((attachment) => {
        const note = attachmentNote(attachment);
        return (
          <li key={attachment.document_id} className="assistant-attachments__item">
            {attachment.available ? (
              <Link
                className="assistant-attachment"
                to={attachmentPath(attachment.document_id)}
                onClick={onFollowLink}
                title={`Dokument öffnen: ${attachment.title ?? ""}`}
              >
                <span className="assistant-attachment__label">{attachment.title}</span>
                {note && <span className="assistant-attachment__note">{note}</span>}
              </Link>
            ) : (
              <span className="assistant-attachment assistant-attachment--gone">
                Dokument nicht mehr vorhanden
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const DRAFT_STATE_LABEL: Record<DraftAttachment["state"], string> = {
  uploading: "wird hochgeladen …",
  done: "hochgeladen",
  failed: "fehlgeschlagen",
};

/** Anhaenge im Entwurf der Eingabe: Stand des Uploads und Entfernen. */
export function AssistantDraftAttachments({
  items,
  onRemove,
}: {
  items: DraftAttachment[];
  onRemove: (key: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <ul className="assistant-attachments assistant-attachments--draft" aria-label="Anhänge">
      {items.map((item) => (
        <li
          key={item.key}
          className={`assistant-attachments__item assistant-attachment--${item.state}`}
          aria-busy={item.state === "uploading"}
        >
          <span className="assistant-attachment">
            <span className="assistant-attachment__label">{item.title ?? item.name}</span>
            <span className="assistant-attachment__note">{DRAFT_STATE_LABEL[item.state]}</span>
            <button
              type="button"
              className="assistant-attachment__remove"
              aria-label={`Anhang ${item.name} entfernen`}
              title="Aus der Frage nehmen – ein hochgeladenes Dokument bleibt unter Dokumente."
              onClick={() => onRemove(item.key)}
            >
              ×
            </button>
          </span>
          {item.error && (
            <span className="assistant-attachment__error" role="alert">
              {item.error}
            </span>
          )}
          {item.duplicate && (
            <span className="assistant-attachment__hint">
              Gleicher Inhalt liegt schon unter Dokumente.
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
