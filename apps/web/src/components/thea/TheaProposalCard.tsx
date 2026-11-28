import { useId, useMemo, useState } from "react";
import { useProposalDecision } from "../../hooks/useAssistant";
import {
  describeProposalError,
  prepareProposal,
  proposalErrorCode,
} from "../../lib/assistantProposals";
import type { AssistantProposal } from "../../lib/assistantTypes";
import { TheaLinks } from "./TheaLinks";
import "./thea.css";

interface TheaProposalCardProps {
  runId: string;
  proposal: AssistantProposal;
}

const STATE_LABEL = { accepted: "übernommen", dismissed: "verworfen" } as const;

/**
 * Vorschlagskarte von Thea (docs/THEA.md 4.3). Offen: gestrichelter Rahmen in
 * KI-Farbe - noch keine bestaetigten Daten. "Übernehmen" ruft den Endpunkt der
 * Art mit der Sitzung des Nutzers auf und meldet danach den Zustand;
 * "Verwerfen" meldet nur. Fehler stehen verstaendlich auf der Karte, die
 * bedienbar bleibt. Unbekannte Art: nur Hinweis, kein Knopf.
 */
export function TheaProposalCard({ runId, proposal }: TheaProposalCardProps) {
  const { accept, dismiss, wasApplied } = useProposalDecision();
  const titleId = useId();
  const ready = useMemo(
    () => prepareProposal({ kind: proposal.kind, params: proposal.params }),
    [proposal.kind, proposal.params],
  );
  // Die Aenderung ist gespeichert, nur das Melden fehlte: ab dann nie wieder
  // den Endpunkt der Art rufen (eine Erstattung waere sonst doppelt
  // zugeordnet). Gemerkt im Hook, damit es auch einen Neuaufbau uebersteht.
  const [applied, setApplied] = useState(() => wasApplied(runId, proposal.id));
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const state = proposal.state;
  const open = state === "open";
  const busy = accept.isPending || dismiss.isPending;

  const handleAccept = () => {
    setError(null);
    accept.mutate(
      {
        runId,
        proposal,
        onApplied: (text) => {
          setApplied(true);
          setNote(text);
        },
      },
      {
        onError: (failure) => {
          const text = describeProposalError(failure);
          setError(
            wasApplied(runId, proposal.id) &&
              proposalErrorCode(failure) !== "assistant_proposal_settled"
              ? `Die Änderung ist gespeichert – nur das Festhalten auf der Karte ist fehlgeschlagen: ${text}`
              : text,
          );
        },
      },
    );
  };

  const handleDismiss = () => {
    setError(null);
    dismiss.mutate(
      { runId, proposalId: proposal.id },
      { onError: (failure) => setError(describeProposalError(failure)) },
    );
  };

  const status = accept.isPending
    ? "Thea-Vorschlag wird übernommen …"
    : dismiss.isPending
      ? "Thea-Vorschlag wird verworfen …"
      : open
        ? ""
        : `Vorschlag ${STATE_LABEL[state]}`;

  return (
    <article
      className={`thea-proposal thea-proposal--${state}`}
      aria-labelledby={titleId}
      data-testid="thea-proposal"
      data-state={state}
    >
      <div className="thea-proposal__head">
        <span className="thea-proposal__tag">
          {open ? "Vorschlag von Thea" : "Vorschlag"} · {proposal.id}
        </span>
        {!open && (
          <span className={`thea-proposal__state thea-proposal__state--${state}`}>
            {state === "accepted" ? "✓ " : ""}
            {STATE_LABEL[state]}
          </span>
        )}
      </div>
      <h3 className="thea-proposal__title" id={titleId}>
        {proposal.title}
      </h3>
      {proposal.explanation && <p className="thea-proposal__explanation">{proposal.explanation}</p>}
      <TheaLinks links={proposal.links} label={`Verweise zu Vorschlag ${proposal.id}`} />

      {open &&
        (ready.ok ? (
          <div className="thea-proposal__actions">
            <button
              type="button"
              className="btn-primary"
              onClick={handleAccept}
              disabled={busy}
              title={`${ready.label} – ${ready.endpoint}`}
            >
              {accept.isPending
                ? "übernimmt …"
                : applied
                  ? "Als übernommen festhalten"
                  : "Übernehmen"}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={handleDismiss}
              disabled={busy || applied}
            >
              {dismiss.isPending ? "verwirft …" : "Verwerfen"}
            </button>
          </div>
        ) : (
          <p className="thea-proposal__hint">{ready.reason}</p>
        ))}

      {note && <p className="thea-proposal__note">{note}</p>}
      {error && (
        <p className="thea-proposal__error" role="alert">
          {error}
        </p>
      )}
      <p className="thea-sr-only" aria-live="polite">
        {status}
      </p>
    </article>
  );
}

interface TheaProposalsProps {
  runId: string | null;
  proposals: readonly AssistantProposal[] | null | undefined;
}

/** Alle Karten einer Antwort, in der Reihenfolge des Laufs. */
export function TheaProposals({ runId, proposals }: TheaProposalsProps) {
  if (!runId || !Array.isArray(proposals) || proposals.length === 0) return null;
  const cards = [...proposals].sort((left, right) => left.seq - right.seq);
  return (
    <ul className="thea-proposals" aria-label="Vorschläge von Thea">
      {cards.map((proposal) => (
        <li key={proposal.id}>
          <TheaProposalCard runId={runId} proposal={proposal} />
        </li>
      ))}
    </ul>
  );
}
