import { useState } from "react";
import type { OverviewSubmission } from "../../lib/reimbursementsApi";
import { pageLabel, pagesOf } from "./matrixModel";

/**
 * Handkorrektur: welche Fotos (Seiten) einer Einreichung zu welchem Beleg
 * gehören. Vorbelegt mit der heutigen Zuordnung; gespeichert wird eine Liste
 * von Seitengruppen, jede Seite genau einmal, ohne leere Gruppen.
 */

/** Seite → Beleg (Nummer). Die heutigen Belege nach erster Seite, nicht zugeordnete Fotos je ein eigener. */
function initialAssignment(submission: OverviewSubmission, pages: number[]) {
  const known = new Set(pages);
  const groups = submission.receipts
    .map((receipt) => pagesOf(receipt).filter((page) => known.has(page)))
    .filter((group) => group.length > 0)
    .sort((a, b) => Math.min(...a) - Math.min(...b));
  const assignment: Record<number, number> = {};
  groups.forEach((group, index) => {
    for (const page of group) assignment[page] ??= index + 1;
  });
  let next = groups.length + 1;
  for (const page of pages) assignment[page] ??= next++;
  return assignment;
}

/** Gruppen zum Speichern: nach erster Seite geordnet, Seiten aufsteigend. */
function groupsOf(assignment: Record<number, number>, pages: number[]): number[][] {
  const byGroup = new Map<number, number[]>();
  for (const page of pages) {
    const group = assignment[page];
    if (group === undefined) continue;
    byGroup.set(group, [...(byGroup.get(group) ?? []), page]);
  }
  return [...byGroup.values()].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
}

export function ReceiptRegroupEditor({
  submission,
  onShowPage,
  onSave,
  onCancel,
}: {
  submission: OverviewSubmission;
  onShowPage: (page: number) => void;
  onSave: (groups: number[][]) => Promise<void>;
  onCancel: () => void;
}) {
  const pages = [...new Set(submission.photo_pages)].sort((a, b) => a - b);
  const [initial] = useState(() => initialAssignment(submission, pages));
  const [assignment, setAssignment] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groups = groupsOf(assignment, pages);
  const changed = JSON.stringify(groups) !== JSON.stringify(groupsOf(initial, pages));
  const used = [...new Set(pages.map((page) => assignment[page]))]
    .filter((group): group is number => group !== undefined)
    .sort((a, b) => a - b);
  const pagesIn = (group: number) => pages.filter((page) => assignment[page] === group);

  const assign = (page: number, value: string) => {
    const group = value === "new" ? Math.max(0, ...Object.values(assignment)) + 1 : Number(value);
    setAssignment((current) => ({ ...current, [page]: group }));
  };

  const save = () => {
    setBusy(true);
    setError(null);
    onSave(groups)
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "Das hat nicht geklappt."),
      )
      .finally(() => setBusy(false));
  };

  if (pages.length === 0) {
    return (
      <div className="reimbursement-matrix-regroup" role="group" aria-label="Fotos neu zuordnen">
        <p>Zu dieser Einreichung sind keine einzelnen Fotos bekannt.</p>
        <div>
          <button type="button" className="btn-ghost" onClick={onCancel}>
            Schließen
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="reimbursement-matrix-regroup" role="group" aria-label="Fotos neu zuordnen">
      <p>Je Foto der Einreichung wählen, zu welchem Beleg es gehört.</p>
      <ul>
        {pages.map((page) => (
          <li key={page}>
            <label>
              Seite {page}
              <select
                className="form-input"
                value={String(assignment[page])}
                disabled={busy}
                onChange={(event) => assign(page, event.target.value)}
              >
                {used.map((group) => (
                  <option key={group} value={String(group)}>
                    Beleg {group} ({pageLabel(pagesIn(group))})
                  </option>
                ))}
                <option value="new">Neuer Beleg</option>
              </select>
            </label>
            <button type="button" className="btn-ghost" onClick={() => onShowPage(page)}>
              Seite anzeigen{" "}
              <span className="reimbursement-matrix-visually-hidden">(Seite {page})</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="reimbursement-matrix-why">
        Die Vorgänge der geänderten Belege werden neu angelegt; Prüfurteile dieser Belege verfallen.
      </p>
      <div>
        <button type="button" className="btn-primary" disabled={busy || !changed} onClick={save}>
          Zuordnung speichern
        </button>
        <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>
          Abbrechen
        </button>
      </div>
      {error && (
        <p role="alert" className="reimbursement-matrix-error">
          {error}
        </p>
      )}
    </div>
  );
}
