import { useId, useState, type FormEvent } from "react";
import type { OpenPayment, OpenPaymentCreateInput } from "../../lib/openPaymentsApi";
import { Modal } from "../Modal";
import { PaymentFields } from "./PaymentFields";
import { EMPTY_DRAFT, errorText, parseDraft } from "./openPaymentText";

interface CreatePaymentModalProps {
  onCreate: (input: OpenPaymentCreateInput) => Promise<OpenPayment>;
  onClose: () => void;
}

/** "+ Zahlung erfassen": eine Rechnung von Hand anlegen, z. B. eine auf Papier. */
export function CreatePaymentModal({ onCreate, onClose }: CreatePaymentModalProps) {
  const ids = useId();
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const parsed = parseDraft(draft);
    if (parsed.error !== null) {
      setError(parsed.error);
      return;
    }
    setBusy(true);
    setError(null);
    onCreate({ ...parsed.values, review_note: note.trim() || null })
      .then(() => onClose())
      .catch((failure: unknown) => {
        setError(errorText(failure, "Die Zahlung konnte nicht angelegt werden."));
        setBusy(false);
      });
  };

  return (
    <Modal title="Zahlung erfassen" size="wide" onClose={onClose}>
      <form
        className="open-payments-form"
        onSubmit={submit}
        noValidate
        aria-label="Zahlung erfassen"
      >
        <PaymentFields idPrefix={ids} draft={draft} onChange={setDraft} />
        <div className="form-field">
          <label className="form-label" htmlFor={`${ids}-note`}>
            Vermerk (optional)
          </label>
          <textarea
            id={`${ids}-note`}
            className="form-input"
            rows={2}
            maxLength={1000}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
        <p className="card-body">
          Nur der Titel ist Pflicht. Mit Betrag und Rechnungsnummer findet der Abgleich die
          Abbuchung später von selbst.
        </p>
        {error && (
          <p className="status-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Abbrechen
          </button>
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? "Wird angelegt …" : "Zahlung anlegen"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
