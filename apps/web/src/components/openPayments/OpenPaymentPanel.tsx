import { useEffect, useId, useState, type FormEvent } from "react";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import type { OpenPayment, OpenPaymentMatch } from "../../lib/openPaymentsApi";
import { DetailPanel } from "../DetailPanel";
import { MarkPaidDialog } from "./MarkPaidDialog";
import { OpenPaymentMatchLine } from "./OpenPaymentMatchLine";
import { PaperlessDocumentPreview } from "./PaperlessDocumentPreview";
import { PaymentFields } from "./PaymentFields";
import {
  KIND_LABELS,
  OPEN_SECTIONS,
  changesOf,
  doneText,
  draftOf,
  dueText,
  errorText,
  groupIban,
  minorToInput,
  parseDraft,
  warningView,
  type PaymentDraft,
} from "./openPaymentText";
import type { OpenPaymentActions } from "./useOpenPaymentActions";
import { GiroCode } from "./GiroCode";

interface OpenPaymentPanelProps {
  payment: OpenPayment;
  /** Alle geladenen Zahlungen - für den Verweis bei "Möglicherweise doppelt". */
  payments: OpenPayment[];
  canEdit: boolean;
  actions: OpenPaymentActions;
  formatDate: (value: string) => string;
  formatDateTime: (value: string) => string;
  onOpen: (paymentId: string) => void;
  /** Nach "Abhaken und weiter": die nächste ungeprüfte Zahlung zeigen. */
  onNext: () => void;
  onClose: () => void;
}

function sameDraft(a: PaymentDraft, b: PaymentDraft): boolean {
  return (Object.keys(a) as (keyof PaymentDraft)[]).every((key) => a[key] === b[key]);
}

function statusLine(payment: OpenPayment, formatDate: (value: string) => string): string {
  if (payment.status !== "open") return doneText(payment, formatDate);
  const section = OPEN_SECTIONS.find((item) => item.state === payment.due_state)?.label;
  return [section, dueText(payment)].filter(Boolean).join(" · ");
}

/**
 * Eine Zahlung in der Seitenleiste: Dokument, Angaben zum Überweisen mit
 * Kopierknöpfen, Prüfvermerk, Korrektur der ausgelesenen Felder und die
 * Aktionen (bezahlt, erledigt, wieder öffnen, löschen). Betrachter sehen
 * alles, ändern nichts.
 */
export function OpenPaymentPanel({
  payment,
  payments,
  canEdit,
  actions,
  formatDate,
  formatDateTime,
  onOpen,
  onNext,
  onClose,
}: OpenPaymentPanelProps) {
  const ids = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = (action: () => Promise<unknown>, then?: () => void, success?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    action()
      .then(() => {
        if (success) setNotice(success);
        then?.();
      })
      .catch((failure: unknown) => setError(errorText(failure, "Das hat nicht geklappt.")))
      .finally(() => setBusy(false));
  };

  const warnings = payment.warnings.map(warningView);
  const name = payment.creditor_name ?? payment.title;

  return (
    <DetailPanel
      title={name}
      subtitle={statusLine(payment, formatDate)}
      size={payment.paperless ? "wide" : "default"}
      className="open-payments-panel"
      onClose={onClose}
    >
      <div className="open-payments-panel__body">
        <OpenPaymentMatchLine
          payment={payment}
          canEdit={canEdit}
          busy={busy}
          formatDate={formatDate}
          onConfirm={(match: OpenPaymentMatch) => run(() => actions.confirmMatch(match.id))}
          onReject={(match: OpenPaymentMatch) => run(() => actions.rejectMatch(match.id))}
        />
        {payment.status === "dismissed" && (
          <p className="open-payments-panel__state">
            Erledigt, muss nicht bezahlt werden
            {payment.dismissed_reason ? `: ${payment.dismissed_reason}` : "."}
          </p>
        )}

        {warnings.length > 0 && (
          <ul className="open-payments-panel__warnings" aria-label="Hinweise">
            {warnings.map((warning) => {
              const other = warning.duplicateOf
                ? payments.find((item) => item.id === warning.duplicateOf)
                : undefined;
              return (
                <li key={warning.code} className={`is-${warning.tone}`}>
                  {warning.text}
                  {other && (
                    <>
                      {" – "}
                      <button
                        type="button"
                        className="open-payments-link-button"
                        onClick={() => onOpen(other.id)}
                      >
                        „{other.creditor_name ?? other.title}“ öffnen
                      </button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <TransferFacts payment={payment} />

        {payment.paperless && (
          <section className="open-payments-panel__section" aria-labelledby={`${ids}-document`}>
            <header className="open-payments-panel__heading">
              <h3 id={`${ids}-document`}>Dokument</h3>
              {payment.paperless.url && (
                <a href={payment.paperless.url} target="_blank" rel="noopener noreferrer">
                  In Paperless öffnen
                </a>
              )}
            </header>
            <p className="open-payments-panel__muted">
              {[
                payment.paperless.title,
                payment.paperless.correspondent,
                payment.paperless.document_type,
                payment.paperless.created_date ? formatDate(payment.paperless.created_date) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            <PaperlessDocumentPreview
              documentId={payment.paperless.id}
              title={payment.paperless.title}
            />
          </section>
        )}

        <ReviewSection
          key={`${payment.id}:${payment.review_note ?? ""}`}
          payment={payment}
          canEdit={canEdit}
          formatDateTime={formatDateTime}
          onSave={(reviewed, note, next) =>
            run(() => actions.review(payment.id, reviewed, note), next ? onNext : undefined)
          }
          busy={busy}
        />

        <EditSection payment={payment} canEdit={canEdit} actions={actions} />

        {canEdit && (
          <ActionSection
            payment={payment}
            busy={busy}
            formatDate={formatDate}
            actions={actions}
            run={run}
            onClose={onClose}
          />
        )}

        {notice && (
          <p className="status-success" role="status">
            {notice}
          </p>
        )}
        {error && (
          <p className="status-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </DetailPanel>
  );
}

// ---------------------------------------------------------------------------
// Zum Überweisen: Werte mit Kopierknopf
// ---------------------------------------------------------------------------

function CopyButton({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [state]);

  const copy = () => {
    void navigator.clipboard.writeText(value).then(
      () => setState("copied"),
      () => setState("failed"),
    );
  };

  return (
    <span className="open-payments-copy">
      <button
        type="button"
        className="btn-secondary btn-inline"
        aria-label={`${label} kopieren`}
        onClick={copy}
      >
        Kopieren
      </button>
      <span className="open-payments-copy__state" role="status">
        {state === "copied" ? "kopiert" : state === "failed" ? "nicht kopiert" : ""}
      </span>
    </span>
  );
}

function TransferFacts({ payment }: { payment: OpenPayment }) {
  // Die Zwischenablage gibt es nur in einem sicheren Kontext (https oder
  // localhost). Ohne sie bleibt der Text markierbar, die Knöpfe entfallen.
  const canCopy = typeof navigator !== "undefined" && Boolean(navigator.clipboard);
  const rows: { label: string; shown: string; copy?: string }[] = [];
  if (payment.creditor_name) rows.push({ label: "Empfänger", shown: payment.creditor_name });
  if (payment.creditor_iban) {
    rows.push({
      label: "IBAN",
      shown: groupIban(payment.creditor_iban),
      copy: payment.creditor_iban,
    });
  }
  if (payment.creditor_bic) rows.push({ label: "BIC", shown: payment.creditor_bic });
  if (payment.amount_minor !== null) {
    rows.push({
      label: "Betrag",
      shown: formatMinorUnitsAsEuro(payment.amount_minor, payment.currency),
      copy: minorToInput(payment.amount_minor),
    });
  }
  if (payment.payment_reference) {
    rows.push({
      label: "Verwendungszweck",
      shown: payment.payment_reference,
      copy: payment.payment_reference,
    });
  }
  if (payment.invoice_number) {
    rows.push({ label: "Rechnungsnummer", shown: payment.invoice_number });
  }
  if (rows.length === 0) return null;

  return (
    <section className="open-payments-panel__section" aria-label="Zum Überweisen">
      <header className="open-payments-panel__heading">
        <h3>{payment.kind === "transfer" ? "Zum Überweisen" : KIND_LABELS[payment.kind]}</h3>
      </header>
      {payment.kind === "direct_debit" && (
        <p className="open-payments-panel__muted">
          Wird per Lastschrift abgebucht – nichts zu überweisen.
        </p>
      )}
      <dl className="open-payments-facts">
        {rows.map((row) => (
          <div key={row.label}>
            <dt>{row.label}</dt>
            <dd>
              <span className={row.label === "IBAN" ? "is-mono" : undefined}>{row.shown}</span>
              {canCopy && row.copy && <CopyButton value={row.copy} label={row.label} />}
            </dd>
          </div>
        ))}
      </dl>
      {payment.kind === "transfer" && payment.status === "open" && (
        <GiroCode
          creditorName={payment.creditor_name}
          iban={payment.creditor_iban}
          bic={payment.creditor_bic}
          amountMinor={payment.amount_minor}
          currency={payment.currency}
          remittance={payment.payment_reference ?? payment.invoice_number}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Prüfung: Haken und Vermerk
// ---------------------------------------------------------------------------

function ReviewSection({
  payment,
  canEdit,
  busy,
  formatDateTime,
  onSave,
}: {
  payment: OpenPayment;
  canEdit: boolean;
  busy: boolean;
  formatDateTime: (value: string) => string;
  onSave: (reviewed: boolean, note: string | null, next: boolean) => void;
}) {
  const ids = useId();
  const [note, setNote] = useState(payment.review_note ?? "");
  const reviewed = Boolean(payment.reviewed_at);
  const trimmed = note.trim() || null;
  const changed = trimmed !== (payment.review_note ?? null);

  return (
    <section className="open-payments-panel__section" aria-labelledby={`${ids}-review`}>
      <header className="open-payments-panel__heading">
        <h3 id={`${ids}-review`}>Prüfung</h3>
        <span
          className={
            reviewed ? "status-badge status-badge--positive" : "status-badge status-badge--neutral"
          }
        >
          {reviewed ? "geprüft" : "nicht geprüft"}
        </span>
      </header>
      {canEdit ? (
        <>
          <label className="form-field" htmlFor={`${ids}-note`}>
            <span className="form-label">Vermerk</span>
            <textarea
              id={`${ids}-note`}
              className="form-input"
              rows={2}
              maxLength={1000}
              value={note}
              placeholder="z. B. Betrag mit dem Original verglichen"
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <div className="open-payments-actions">
            {reviewed ? (
              <>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy || !changed}
                  onClick={() => onSave(true, trimmed, false)}
                >
                  Vermerk speichern
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => onSave(false, trimmed, false)}
                >
                  Haken entfernen
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busy}
                  onClick={() => onSave(true, trimmed, true)}
                >
                  Abhaken und weiter
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy || !changed}
                  onClick={() => onSave(false, trimmed, false)}
                >
                  Nur Vermerk speichern
                </button>
              </>
            )}
          </div>
        </>
      ) : (
        payment.review_note && <p className="open-payments-panel__muted">„{payment.review_note}“</p>
      )}
      {payment.reviewed_at && (
        <p className="open-payments-panel__muted">
          Geprüft am {formatDateTime(payment.reviewed_at)}
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Angaben korrigieren
// ---------------------------------------------------------------------------

function EditSection({
  payment,
  canEdit,
  actions,
}: {
  payment: OpenPayment;
  canEdit: boolean;
  actions: OpenPaymentActions;
}) {
  const ids = useId();
  const [draft, setDraft] = useState(() => draftOf(payment));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const original = draftOf(payment);
  const dirty = !sameDraft(draft, original);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!dirty || saving) return;
    const parsed = parseDraft(draft);
    if (parsed.error !== null) {
      setError(parsed.error);
      return;
    }
    const changes = changesOf(payment, parsed.values);
    if (Object.keys(changes).length === 0) {
      setDraft(original);
      return;
    }
    setSaving(true);
    setError(null);
    setSaved(false);
    actions
      .update(payment.id, changes)
      .then((updated) => {
        setDraft(draftOf(updated));
        setSaved(true);
      })
      .catch((failure: unknown) =>
        setError(errorText(failure, "Die Änderung konnte nicht gespeichert werden.")),
      )
      .finally(() => setSaving(false));
  };

  return (
    <section className="open-payments-panel__section" aria-labelledby={`${ids}-edit`}>
      <header className="open-payments-panel__heading">
        <h3 id={`${ids}-edit`}>Angaben</h3>
      </header>
      <form
        className="open-payments-form"
        onSubmit={submit}
        noValidate
        aria-label="Angaben der Zahlung"
      >
        <PaymentFields
          idPrefix={ids}
          draft={draft}
          onChange={(next) => {
            setDraft(next);
            setSaved(false);
          }}
          readOnly={!canEdit}
          evidence={payment.evidence}
        />
        {canEdit && (
          <p className="open-payments-panel__muted">
            Eine Änderung an Betrag, Frist oder Nummer verwirft einen offenen Buchungsvorschlag; der
            Abgleich sucht danach neu.
          </p>
        )}
        {error && (
          <p className="status-error" role="alert">
            {error}
          </p>
        )}
        {saved && !dirty && (
          <p className="status-success" role="status">
            Gespeichert.
          </p>
        )}
        {canEdit && (
          <div className="open-payments-actions">
            <button type="submit" className="btn-primary" disabled={!dirty || saving}>
              {saving ? "Wird gespeichert …" : "Änderungen speichern"}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={!dirty || saving}
              onClick={() => {
                setDraft(original);
                setError(null);
              }}
            >
              Verwerfen
            </button>
          </div>
        )}
      </form>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Aktionen
// ---------------------------------------------------------------------------

function ActionSection({
  payment,
  busy,
  formatDate,
  actions,
  run,
  onClose,
}: {
  payment: OpenPayment;
  busy: boolean;
  formatDate: (value: string) => string;
  actions: OpenPaymentActions;
  run: (action: () => Promise<unknown>, then?: () => void, success?: string) => void;
  onClose: () => void;
}) {
  const ids = useId();
  const [paying, setPaying] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [reason, setReason] = useState("");
  const [deleting, setDeleting] = useState(false);
  const open = payment.status === "open";

  return (
    <section className="open-payments-panel__section" aria-labelledby={`${ids}-actions`}>
      <header className="open-payments-panel__heading">
        <h3 id={`${ids}-actions`}>Erledigen</h3>
      </header>
      <div className="open-payments-actions">
        {open ? (
          <>
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => setPaying(true)}
            >
              Als bezahlt markieren
            </button>
            {!dismissing && (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => setDismissing(true)}
              >
                Erledigt – muss nicht bezahlt werden
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => run(() => actions.reopen(payment.id), undefined, "Wieder offen.")}
          >
            Wieder öffnen
          </button>
        )}
        {payment.source === "manual" && !deleting && (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => setDeleting(true)}
          >
            Löschen
          </button>
        )}
      </div>

      {open && dismissing && (
        <div className="open-payments-confirm" role="group" aria-label="Als erledigt markieren">
          <label className="form-field" htmlFor={`${ids}-reason`}>
            <span className="form-label">Grund (optional)</span>
            <input
              id={`${ids}-reason`}
              className="form-input"
              value={reason}
              maxLength={500}
              placeholder="z. B. storniert, Gutschrift, doppelt"
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <div className="open-payments-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() =>
                run(
                  () => actions.dismiss(payment.id, reason.trim() || null),
                  () => setDismissing(false),
                  "Als erledigt markiert.",
                )
              }
            >
              Als erledigt markieren
            </button>
            <button type="button" className="btn-secondary" onClick={() => setDismissing(false)}>
              Abbrechen
            </button>
          </div>
        </div>
      )}

      {deleting && (
        <div className="open-payments-confirm" role="group" aria-label="Löschen bestätigen">
          <p>Diese von Hand erfasste Zahlung wirklich löschen?</p>
          <div className="open-payments-actions">
            <button
              type="button"
              className="btn-danger"
              disabled={busy}
              onClick={() => run(() => actions.remove(payment.id), onClose)}
            >
              Ja, löschen
            </button>
            <button type="button" className="btn-secondary" onClick={() => setDeleting(false)}>
              Abbrechen
            </button>
          </div>
        </div>
      )}

      {paying && (
        <MarkPaidDialog
          payment={payment}
          formatDate={formatDate}
          onSubmit={(input) => actions.markPaid(payment.id, input)}
          onClose={() => setPaying(false)}
        />
      )}
    </section>
  );
}
