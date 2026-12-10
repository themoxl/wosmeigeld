import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import {
  listPaperlessDocuments,
  paperlessDocumentsKey,
  type PaperlessDocumentItem,
} from "../../lib/paperlessApi";
import { VERDICT_LABELS, errorText } from "./openPaymentText";
import type { OpenPaymentActions } from "./useOpenPaymentActions";

const PAGE_SIZE = 25;

const PAYMENT_STATUS: Record<NonNullable<PaperlessDocumentItem["open_payment_status"]>, string> = {
  open: "Zahlung offen",
  paid: "Zahlung bezahlt",
  dismissed: "Zahlung erledigt",
};

interface PaperlessDocumentsTabProps {
  canEdit: boolean;
  connected: boolean;
  /** Kurz nach "Jetzt abrufen" öfter nachsehen - der Abruf läuft im Hintergrund. */
  following: boolean;
  actions: OpenPaymentActions;
  formatDate: (value: string) => string;
  formatDateTime: (value: string) => string;
}

/**
 * Alle von der KI geprüften Paperless-Dokumente mit ihrem Urteil - auch die
 * ohne Zahlung, damit sichtbar bleibt, was aussortiert wurde. "Doch bezahlen"
 * macht aus einem aussortierten Dokument eine offene Zahlung.
 */
export function PaperlessDocumentsTab({
  canEdit,
  connected,
  following,
  actions,
  formatDate,
  formatDateTime,
}: PaperlessDocumentsTabProps) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const [offset, setOffset] = useState(0);
  const [withoutPayment, setWithoutPayment] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);

  const query = useQuery({
    queryKey: [...paperlessDocumentsKey(selectedHouseholdId), { offset, withoutPayment }],
    queryFn: () =>
      listPaperlessDocuments(accessToken as string, selectedHouseholdId as string, {
        limit: PAGE_SIZE,
        offset,
        withoutPayment,
      }),
    enabled: Boolean(accessToken && selectedHouseholdId),
    placeholderData: keepPreviousData,
    refetchInterval: following ? 3000 : false,
  });

  const run = (document: PaperlessDocumentItem, action: () => Promise<unknown>, done: string) => {
    setBusyId(document.id);
    setMessage(null);
    action()
      .then(() => setMessage({ text: done, ok: true }))
      .catch((failure: unknown) =>
        setMessage({ text: errorText(failure, "Das hat nicht geklappt."), ok: false }),
      )
      .finally(() => setBusyId(null));
  };

  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;

  return (
    <div className="open-payments-documents">
      <div className="open-payments-documents__toolbar">
        <label className="open-payments-toggle">
          <input
            type="checkbox"
            checked={withoutPayment}
            onChange={(event) => {
              setWithoutPayment(event.target.checked);
              setOffset(0);
            }}
          />
          Nur Dokumente ohne Zahlung
        </label>
        {total > 0 && (
          <span className="open-payments-panel__muted" aria-live="polite">
            {offset + 1}–{Math.min(offset + PAGE_SIZE, total)} von {total}
          </span>
        )}
      </div>

      {message && (
        <p
          className={message.ok ? "status-success" : "status-error"}
          role={message.ok ? "status" : "alert"}
        >
          {message.text}
        </p>
      )}

      {query.isPending ? (
        <p className="card-body" role="status">
          Dokumente werden geladen …
        </p>
      ) : query.isError ? (
        <p className="status-error" role="alert">
          {errorText(query.error, "Die geprüften Dokumente konnten nicht geladen werden.")}
        </p>
      ) : items.length === 0 ? (
        <div className="open-payments-empty">
          <p>
            <strong>Noch keine geprüften Dokumente.</strong>
          </p>
          <p>
            {connected
              ? "Neue Dokumente aus Paperless werden alle fünf Minuten abgerufen und geprüft."
              : "Sobald Paperless verbunden ist, stehen hier alle geprüften Dokumente mit dem Urteil der KI."}
          </p>
        </div>
      ) : (
        <div className="open-payments-scroll">
          <table className="open-payments-table" aria-label="Geprüfte Dokumente">
            <thead>
              <tr>
                <th scope="col">Dokument</th>
                <th scope="col">Urteil</th>
                <th scope="col">Prüfung</th>
                <th scope="col" className="is-actions">
                  <span className="open-payments-visually-hidden">Aktionen</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((document) => (
                <tr key={document.id} className="open-payments-document-row">
                  <td className="open-payments-cell">
                    <strong>{document.title}</strong>
                    <span className="open-payments-cell__title">
                      {[
                        document.correspondent,
                        document.document_type,
                        document.added_at ? `hinzugefügt ${formatDate(document.added_at)}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </td>
                  <td className="open-payments-cell">
                    {document.verdict ? (
                      <span
                        className={`open-payments-chip open-payments-chip--verdict-${document.verdict}`}
                      >
                        {VERDICT_LABELS[document.verdict]}
                      </span>
                    ) : (
                      <span className="open-payments-panel__muted">–</span>
                    )}
                    {document.verdict_reason && (
                      <span className="open-payments-cell__title">{document.verdict_reason}</span>
                    )}
                    {document.open_payment_status && (
                      <span className="open-payments-cell__title">
                        {PAYMENT_STATUS[document.open_payment_status]}
                      </span>
                    )}
                  </td>
                  <td className="open-payments-cell">
                    <CheckState document={document} formatDateTime={formatDateTime} />
                  </td>
                  <td className="is-actions">
                    <div className="open-payments-actions">
                      {canEdit && (
                        <button
                          type="button"
                          className="btn-secondary btn-inline"
                          disabled={busyId === document.id}
                          onClick={() =>
                            run(
                              document,
                              () => actions.recheckDocument(document.id),
                              `„${document.title}“ wird neu geprüft.`,
                            )
                          }
                        >
                          Neu prüfen
                        </button>
                      )}
                      {canEdit && !document.open_payment_id && (
                        <button
                          type="button"
                          className="btn-secondary btn-inline"
                          disabled={busyId === document.id}
                          onClick={() =>
                            run(
                              document,
                              () => actions.paymentFromDocument(document.id),
                              `„${document.title}“ steht jetzt unter „Offen“.`,
                            )
                          }
                        >
                          Doch bezahlen
                        </button>
                      )}
                      {document.url && (
                        <a
                          className="btn-inline"
                          href={document.url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          In Paperless öffnen
                        </a>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {total > PAGE_SIZE && (
        <div className="open-payments-pager">
          <button
            type="button"
            className="btn-secondary"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          >
            Zurück
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={offset + PAGE_SIZE >= total}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            Weiter
          </button>
        </div>
      )}
    </div>
  );
}

function CheckState({
  document,
  formatDateTime,
}: {
  document: PaperlessDocumentItem;
  formatDateTime: (value: string) => string;
}) {
  switch (document.check_status) {
    case "pending":
      return (
        <>
          <span className="open-payments-chip open-payments-chip--note">wartet auf Prüfung</span>
          {document.check_message && (
            <span className="open-payments-cell__title">{document.check_message}</span>
          )}
        </>
      );
    case "failed":
      return (
        <>
          <span className="open-payments-chip open-payments-chip--warning">
            Prüfung fehlgeschlagen
          </span>
          {document.check_message && (
            <span className="open-payments-cell__title">{document.check_message}</span>
          )}
        </>
      );
    case "skipped":
      return (
        <>
          <span className="open-payments-chip">übersprungen</span>
          {document.check_message && (
            <span className="open-payments-cell__title">{document.check_message}</span>
          )}
        </>
      );
    default:
      return (
        <span className="open-payments-cell__title">
          {document.checked_at ? `geprüft ${formatDateTime(document.checked_at)}` : "geprüft"}
        </span>
      );
  }
}
