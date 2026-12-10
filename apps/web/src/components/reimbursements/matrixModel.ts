import type {
  CheckKey,
  CheckReviewInput,
  CheckStatus,
  OverviewBooking,
  OverviewCheck,
  OverviewReceipt,
  OverviewSubmission,
  ReceiptKind,
  ReceiptStatus,
  ReimbursementOverview,
} from "../../lib/reimbursementsApi";
import type { FieldLocation } from "./EvidencePageViewer";

/**
 * Rechenregeln und Begriffe der Prüfmatrix, ohne Darstellung: Werte einer
 * Zeile, Seitenangaben, Fundstellen je Wert und die Prüfpunkte mit ihrer
 * Reihenfolge. Tabelle und Detailansicht teilen sie sich.
 */

export interface MatrixDocument {
  mime_type: string;
  page_count: number | null;
  name: string;
}

export interface StatementRef {
  document_id: string;
  item_index: number;
}

export interface MatrixRow {
  key: string;
  group: string;
  groupLabel: string;
  receipt: OverviewReceipt;
  /** Die Einreichung der Zeile; null bei "Ohne Einreichung". */
  submission: OverviewSubmission | null;
}

export const KIND_LABELS: Record<ReceiptKind, string> = {
  pharmacy: "Apotheke",
  doctor: "Arzt",
  dentist: "Zahnarzt",
  hospital: "Krankenhaus",
  therapy: "Therapie",
  aid: "Hilfsmittel",
  vision: "Sehhilfe",
  other: "Sonstiges",
};

const UNDECIDED: ReadonlySet<ReceiptStatus> = new Set(["waiting", "open_match", "no_case"]);

export function decided(receipt: OverviewReceipt): boolean {
  return !UNDECIDED.has(receipt.status);
}

/** Erstattungsfähig laut Abrechnung: Erstattung plus Selbstbehalt. */
export function covered(receipt: OverviewReceipt): number {
  return receipt.approved_minor + receipt.deductible_minor;
}

/** Abzug gegenüber dem angefragten Betrag (≤ 0); null, solange nichts entschieden ist. */
export function deduction(receipt: OverviewReceipt): number | null {
  if (!decided(receipt) || receipt.billed_minor === null) return null;
  return Math.min(receipt.approved_minor - receipt.billed_minor, 0);
}

/**
 * Wie der Abzug einer Zeile zu lesen ist: "own_share" erklärt der
 * Selbstbehalt laut Tarif ganz (kein Kürzungsgrund), "cut" hat die Kasse
 * gekürzt, "duplicate" zählt nicht (der andere Beleg ist erstattet). null:
 * kein Abzug.
 */
export function deductionKind(receipt: OverviewReceipt): "own_share" | "cut" | "duplicate" | null {
  const minus = deduction(receipt);
  if (!minus) return null;
  if (receipt.status === "duplicate") return "duplicate";
  return receipt.deductible_minor > 0 && -minus <= receipt.deductible_minor ? "own_share" : "cut";
}

/** Der Teil des Abzugs, den der Selbstbehalt erklärt. */
export function ownSharePart(receipt: OverviewReceipt): number {
  if (receipt.status === "duplicate") return 0;
  return Math.min(Math.abs(deduction(receipt) ?? 0), receipt.deductible_minor);
}

/** Farbe (`tone`), Erklärung und Vorlesetext der Abzug-Zelle; null ohne Abzug. */
export function deductionText(
  receipt: OverviewReceipt,
  money: (value: number) => string,
): { label: string; tone: string; hint: string } | null {
  switch (deductionKind(receipt)) {
    case "own_share":
      return {
        label: "Selbstbehalt",
        tone: "own-share",
        hint: "Selbstbehalt laut Tarif – kein Kürzungsgrund",
      };
    case "cut": {
      const own = ownSharePart(receipt);
      const cut = Math.abs(deduction(receipt) ?? 0) - own;
      return {
        label: "gekürzt",
        tone: "negative",
        hint:
          own > 0
            ? `davon ${money(own)} Selbstbehalt, ${money(cut)} von der Kasse gekürzt`
            : "Von der Kasse gekürzt",
      };
    }
    case "duplicate":
      return {
        label: "zählt nicht",
        tone: "muted",
        hint: "Doppelt eingereicht – zählt nicht als Abzug",
      };
    default:
      return null;
  }
}

export function quota(receipt: OverviewReceipt): number | null {
  if (!decided(receipt) || !receipt.billed_minor) return null;
  return Math.round((receipt.approved_minor / receipt.billed_minor) * 100);
}

/** Seiten eines Belegs in der Einreichung; fehlt die Liste, die erste Seite. */
export function pagesOf(receipt: OverviewReceipt): number[] {
  if (receipt.pages.length > 0) return receipt.pages;
  return receipt.page_number ? [receipt.page_number] : [];
}

/** Seiten als Bereiche mit Halbgeviertstrich: [2, 3, 4, 6] → "2–4, 6". */
export function pageRanges(pages: number[]): string {
  const ranges: [number, number][] = [];
  for (const page of [...new Set(pages)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && page === last[1] + 1) last[1] = page;
    else ranges.push([page, page]);
  }
  return ranges.map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`)).join(", ");
}

/** Seitenangabe eines Belegs: [3] → "S. 3", [2, 3, 4, 5, 6] → "S. 2–6", [2, 4] → "S. 2, 4". */
export function pageLabel(pages: number[]): string {
  return pages.length > 0 ? `S. ${pageRanges(pages)}` : "";
}

/** Kurzform einer Abrechnungsnummer: "26 05 13051" → "Nr. …051" (die letzten drei Ziffern). */
export function shortStatementNumber(number: string): string {
  const digits = number.replace(/\D/g, "");
  return digits.length > 3 ? `Nr. …${digits.slice(-3)}` : `Nr. ${number}`;
}

/** Kontoeingänge eines Belegs in der Reihenfolge der Buchung. */
export function bookingsOf(receipt: OverviewReceipt): OverviewBooking[] {
  return [...receipt.bookings].sort((a, b) => a.booked_on.localeCompare(b.booked_on));
}

/** Warum die Fotos ein Beleg sind, als kurzer Satz; null ohne Angabe. */
export function groupingText(receipt: OverviewReceipt): string | null {
  if (receipt.grouping.length === 0) return null;
  const manual = receipt.grouping.find((reason) => reason.includes("von Hand"));
  return manual ?? `Zusammengefasst: ${receipt.grouping.join(", ")}`;
}

export function statusText(receipt: OverviewReceipt): {
  label: string;
  tone: string;
  hint: string;
} {
  const share = quota(receipt);
  switch (receipt.status) {
    case "paid_out":
      return { label: "auf dem Konto", tone: "settled", hint: "Erstattung ist eingegangen." };
    case "reimbursed":
      return share !== null && share < 100
        ? { label: `${share} % erstattet`, tone: "partial", hint: "Teilweise erstattet." }
        : { label: "erstattet", tone: "expected", hint: "Bewilligt, Zahlung noch offen." };
    case "own_share":
      return { label: "Selbstbehalt", tone: "own", hint: "Fällt vollständig in den Selbstbehalt." };
    case "not_covered":
      return { label: "nicht erstattet", tone: "refused", hint: "Die Kasse erstattet nichts." };
    case "duplicate":
      return {
        label: "doppelt eingereicht",
        tone: "duplicate",
        hint: "Nicht abgerechnet, derselbe Betrag ist bei einem anderen Beleg schon erstattet.",
      };
    case "waiting":
      return {
        label: receipt.waiting_days ? `wartet seit ${receipt.waiting_days} Tagen` : "wartet",
        tone: "waiting",
        hint: "Noch keine Leistungsabrechnung dazu.",
      };
    case "open_match":
      return { label: "Zuordnung offen", tone: "open", hint: "Eine Abrechnung passt vielleicht." };
    default:
      return { label: "ohne Vorgang", tone: "waiting", hint: "Noch kein Vorgang angelegt." };
  }
}

export function rowsOf(
  overview: ReimbursementOverview,
  formatDate: (value: string) => string,
): MatrixRow[] {
  const rows: MatrixRow[] = [];
  overview.submissions.forEach((group, groupIndex) => {
    const groupKey = group.document_id ?? `without-${groupIndex}`;
    const groupLabel = group.document_id
      ? [
          "Einreichung",
          group.reference,
          group.submitted_on ? `vom ${formatDate(group.submitted_on)}` : null,
        ]
          .filter(Boolean)
          .join(" ")
      : "Ohne Einreichung";
    group.receipts.forEach((receipt, index) => {
      rows.push({
        key: receipt.case_id ?? `${groupKey}:${receipt.item_index ?? index}`,
        group: groupKey,
        groupLabel,
        receipt,
        submission: group.document_id ? group : null,
      });
    });
  });
  return rows;
}

/** Die Rechnung hinter den Kopfzahlen als Satz, damit sie nachprüfbar ist. */
export function arithmeticText(
  overview: ReimbursementOverview,
  money: (value: number) => string,
): string {
  const parts = [
    `Angefragt ${money(overview.submitted_minor)} = Erstattet ${money(overview.approved_minor)}` +
      ` + Eigenanteil ${money(overview.own_share_minor)}` +
      ` + noch ohne Abrechnung ${money(overview.pending_minor)}.`,
  ];
  const unknown = overview.unknown_amount_count;
  if (unknown === 1) {
    parts.push("1 Beleg mit unbekanntem Betrag ist nicht enthalten.");
  } else if (unknown > 1) {
    parts.push(`${unknown} Belege mit unbekanntem Betrag sind nicht enthalten.`);
  }
  const duplicates = overview.duplicate_count;
  const duplicateSum = money(overview.duplicate_minor);
  if (duplicates === 1) {
    parts.push(`1 doppelt eingereichter Beleg (${duplicateSum}) zählt nicht mit.`);
  } else if (duplicates > 1) {
    parts.push(`${duplicates} doppelt eingereichte Belege (${duplicateSum}) zählen nicht mit.`);
  }
  return parts.join(" ");
}

// --- Nachweise: Beleg, Abrechnung, Konto -------------------------------------

/** Die drei Dokument-Rollen eines Belegs. */
export type SourceRole = "receipt" | "statement" | "bank";

export const ROLE_NAMES: Record<SourceRole, string> = {
  receipt: "Beleg",
  statement: "Abrechnung",
  bank: "Konto",
};

/** Stand eines Nachweises: vorhanden, fehlt (erwartbar) oder trifft nicht zu. */
export type SourceState = "present" | "missing" | "na";

export function sourceState(receipt: OverviewReceipt, role: SourceRole): SourceState {
  if (role === "receipt") return receipt.document_id ? "present" : "na";
  if (role === "statement") {
    if (receipt.statement_document_id || receipt.statement_number) return "present";
    return receipt.status === "duplicate" ? "na" : "missing";
  }
  if (receipt.bookings.length > 0) return "present";
  return decided(receipt) && receipt.approved_minor > 0 ? "missing" : "na";
}

/** Kurztext eines vorhandenen Nachweises: "S. 2–6", "Nr. …051" (oder Datum), "08.12.2026 +1". */
export function sourceLabel(
  receipt: OverviewReceipt,
  role: SourceRole,
  formatDate: (value: string) => string,
): string {
  if (role === "receipt") return pageLabel(pagesOf(receipt)) || "Fotos";
  if (role === "statement") {
    if (receipt.statement_number) return shortStatementNumber(receipt.statement_number);
    return receipt.statement_date ? formatDate(receipt.statement_date) : "ohne Nr.";
  }
  const bookings = bookingsOf(receipt);
  const [first] = bookings;
  if (!first) return "";
  return `${formatDate(first.booked_on)}${bookings.length > 1 ? ` +${bookings.length - 1}` : ""}`;
}

/** Was ein Nachweis ist und welche Werte er belegt, als ein Satz (Titel der Knöpfe). */
export function sourceTitle(
  receipt: OverviewReceipt,
  role: SourceRole,
  money: (value: number) => string,
  formatDate: (value: string) => string,
  documents: ReadonlyMap<string, MatrixDocument>,
): string {
  const fileOf = (id: string | null) => (id ? documents.get(id)?.name : undefined);
  if (role === "receipt") {
    const pages = pagesOf(receipt);
    const where =
      [
        "Einreichung",
        receipt.submission_reference,
        receipt.submitted_on ? `vom ${formatDate(receipt.submitted_on)}` : null,
      ]
        .filter(Boolean)
        .join(" ") + (pages.length > 0 ? `, ${pageLabel(pages)}` : "");
    const billed = receipt.billed_minor === null ? "Betrag offen" : money(receipt.billed_minor);
    return [where, fileOf(receipt.document_id), `Belegt: Angefragt ${billed}`]
      .filter(Boolean)
      .join(" · ");
  }
  if (role === "statement") {
    const head = [
      "Leistungsabrechnung",
      receipt.statement_number ? `Nr. ${receipt.statement_number}` : null,
      receipt.statement_date ? `vom ${formatDate(receipt.statement_date)}` : null,
    ]
      .filter(Boolean)
      .join(" ");
    const proves = decided(receipt)
      ? `Belegt: Übernommen ${money(covered(receipt))}, Erstattet ${money(receipt.approved_minor)}` +
        (receipt.deductible_minor > 0 ? `, Selbstbehalt ${money(receipt.deductible_minor)}` : "")
      : null;
    return [head, fileOf(receipt.statement_document_id), proves].filter(Boolean).join(" · ");
  }
  const bookings = bookingsOf(receipt);
  const booked = bookings.reduce((sum, booking) => sum + booking.amount_minor, 0);
  return [
    ...bookings.map((booking) =>
      [formatDate(booking.booked_on), booking.payee, money(booking.amount_minor)]
        .filter(Boolean)
        .join(" · "),
    ),
    `Belegt: Auf Konto ${money(booked)}`,
  ].join("; ");
}

/** Warum ein Nachweis fehlt oder nicht zutrifft, in wenigen Wörtern (Quellen-Leiste). */
export function sourceShort(receipt: OverviewReceipt, role: SourceRole): string {
  if (role === "receipt") return "kein Beleg";
  if (role === "statement")
    return receipt.status === "duplicate" ? "doppelt eingereicht" : "fehlt noch";
  if (receipt.received_minor > 0) return "ohne Buchung vermerkt";
  if (!decided(receipt)) return "erst nach der Abrechnung";
  return receipt.approved_minor > 0 ? "kein Eingang gefunden" : "nichts erstattet";
}

/** Warum ein Nachweis fehlt oder nicht zutrifft, als kurzer Satz. */
export function sourceReason(
  receipt: OverviewReceipt,
  role: SourceRole,
  money: (value: number) => string,
): string {
  if (role === "receipt") return "Kein Beleg: der Vorgang stammt nicht aus einer Einreichung.";
  if (role === "statement") {
    return receipt.status === "duplicate"
      ? "Keine eigene Abrechnung: der Beleg ist doppelt eingereicht."
      : "Noch keine Leistungsabrechnung zu diesem Beleg.";
  }
  if (receipt.received_minor > 0) {
    return `${money(receipt.received_minor)} als eingegangen vermerkt, ohne zugeordnete Buchung.`;
  }
  if (!decided(receipt)) return "Erst nach der Abrechnung.";
  return receipt.approved_minor > 0
    ? "Noch kein Eingang auf dem Konto gefunden."
    : "Nichts erstattet, kein Eingang zu erwarten.";
}

// --- Werte und ihre Fundstellen ----------------------------------------------

/** Ein Wert mit Fundstelle; "statement_billed" ist der Rechnungsbetrag laut Abrechnung. */
export type ValueKey =
  "billed" | "statement_billed" | "covered" | "deductible" | "approved" | "received";

export const VALUE_LABELS: Record<ValueKey, string> = {
  billed: "Angefragt",
  statement_billed: "Angefragt laut Abrechnung",
  covered: "Übernommen",
  deductible: "Selbstbehalt",
  approved: "Erstattet",
  received: "Auf Konto",
};

/** Wo ein Wert im Dokument steht: Dokument und `field_evidence`-Schlüssel in Vorrangfolge. */
export interface EvidenceTarget {
  role: "receipt" | "statement";
  documentId: string | null;
  keys: string[];
  /** Seite ohne gefundene Fundstelle. */
  fallbackPage: number;
}

/** Fundstelle eines Werts; null für "Auf Konto" (der Kontoeingang hat keine Seite). */
export function evidenceTarget(receipt: OverviewReceipt, value: ValueKey): EvidenceTarget | null {
  if (value === "received") return null;
  const index = receipt.statement_item_index;
  // Flache Abrechnung (ein Betrag fürs ganze Dokument): ohne Positionsnummer.
  const itemized = index !== null && index >= 0;
  const statement = (itemKeys: string[], flatKeys: string[]): EvidenceTarget => ({
    role: "statement",
    documentId: receipt.statement_document_id,
    keys: itemized ? itemKeys.map((field) => `items.${index}.${field}`) : flatKeys,
    fallbackPage: 1,
  });
  switch (value) {
    case "billed": {
      // Ohne Belegfotos steht der angefragte Betrag nur in der Abrechnung.
      if (!receipt.document_id) return statement(["billed_minor"], ["billed_minor"]);
      const item = receipt.item_index;
      return {
        role: "receipt",
        documentId: receipt.document_id,
        keys: item !== null && item >= 0 ? [`items.${item}.billed_minor`] : ["billed_minor"],
        fallbackPage: pagesOf(receipt)[0] ?? 1,
      };
    }
    case "statement_billed":
      return statement(["billed_minor"], ["billed_minor"]);
    case "covered":
      return statement(
        ["approved_minor", "billed_minor"],
        ["approved_minor", "reimbursed_minor", "billed_minor"],
      );
    case "deductible":
      return statement(["deductible_minor"], ["deductible_minor"]);
    case "approved":
      return statement(["approved_minor"], ["approved_minor", "reimbursed_minor"]);
  }
}

/** Was der Betrachter der Detailansicht zeigt: eine Fundstelle (ggf. auf fester Seite) oder den Kontoeingang. */
export type ShowTarget =
  { role: "receipt" | "statement"; value: ValueKey; page: number | null } | { role: "bank" };

/** Ein Dokument als Ganzes: der Beleg mit dem angefragten, die Abrechnung mit dem erstatteten Betrag. */
export function showRole(role: SourceRole): ShowTarget {
  if (role === "bank") return { role: "bank" };
  if (role === "receipt") return { role: "receipt", value: "billed", page: null };
  return { role: "statement", value: "approved", page: null };
}

/** Wohin ein Klick auf einen Wert führt: seine Fundstelle oder (Auf Konto) der Kontoeingang. */
export function showValue(receipt: OverviewReceipt, value: ValueKey): ShowTarget {
  const target = evidenceTarget(receipt, value);
  return target ? { role: target.role, value, page: null } : { role: "bank" };
}

/** Fundstelle eines Werts aus `field_evidence` (Worker-Format). */
export function locationOf(
  evidence: Record<string, unknown> | null | undefined,
  keys: string[],
): FieldLocation | null {
  for (const key of keys) {
    const entry = evidence?.[key] as { locations?: FieldLocation[] } | undefined;
    const found = entry?.locations?.[0];
    if (found) return found;
  }
  return null;
}

// --- Prüfpunkte ---------------------------------------------------------------

export const CHECK_KEYS: readonly CheckKey[] = ["receipt_statement", "covered", "bank"];

export const CHECK_LABELS: Record<CheckKey, { label: string; short: string }> = {
  receipt_statement: { label: "Beleg = Abrechnung", short: "Beleg = Abr." },
  covered: { label: "Voll übernommen", short: "Voll übernommen" },
  bank: { label: "Konto = Erstattung", short: "Konto" },
};

/** Regel-Ergebnis als Zeichen und Text; `spoken` ergänzt, was das Zeichen allein nicht sagt. */
export const CHECK_STATUS: Record<CheckStatus, { text: string; spoken: string; tone: string }> = {
  passed: { text: "✓", spoken: "passt", tone: "passed" },
  deviation: { text: "✗ Abweichung", spoken: "", tone: "deviation" },
  open: { text: "offen", spoken: "", tone: "open" },
  missing: { text: "fehlt", spoken: "", tone: "missing" },
  unreadable: { text: "nicht lesbar", spoken: "", tone: "unreadable" },
  na: { text: "–", spoken: "trifft nicht zu", tone: "na" },
};

const JUDGEABLE: ReadonlySet<CheckStatus> = new Set([
  "passed",
  "deviation",
  "missing",
  "unreadable",
]);

/** Beurteilbar: die Regel hat etwas festgestellt (offen und "trifft nicht zu" nicht). */
export function judgeable(check: OverviewCheck | undefined): check is OverviewCheck {
  return Boolean(check && JUDGEABLE.has(check.status));
}

/** Offen: beurteilbar und ohne gültiges Urteil. */
export function isOpen(check: OverviewCheck | undefined): boolean {
  return judgeable(check) && (!check.review || check.review.lapsed);
}

/** Ein gültiges Urteil (nicht verfallen). */
export function verdictOf(check: OverviewCheck | undefined): "ok" | "finding" | null {
  return check?.review && !check.review.lapsed ? check.review.verdict : null;
}

export function checkOf(receipt: OverviewReceipt, key: CheckKey): OverviewCheck | undefined {
  return receipt.checks.find((check) => check.key === key);
}

/** Der Prüfpunkt, mit dem ein Fall aufgeht: der erste offene, sonst der erste beurteilbare. */
export function defaultCheck(receipt: OverviewReceipt): CheckKey {
  return (
    CHECK_KEYS.find((key) => isOpen(checkOf(receipt, key))) ??
    CHECK_KEYS.find((key) => judgeable(checkOf(receipt, key))) ??
    "receipt_statement"
  );
}

/** Eine Seite eines Prüfpunkts: ein Wert mit Fundstelle oder der Kontoeingang. */
export type CheckSide =
  | { kind: "value"; value: ValueKey; caption: string; amount: number | null }
  | { kind: "bank"; caption: string; amount: number | null };

/** Die beiden Seiten, die ein Prüfpunkt vergleicht (links erwartet, rechts tatsächlich). */
export function checkSides(receipt: OverviewReceipt, key: CheckKey): [CheckSide, CheckSide] {
  const check = checkOf(receipt, key);
  const isDecided = decided(receipt);
  if (key === "receipt_statement") {
    return [
      {
        kind: "value",
        value: "billed",
        caption: "Rechnungsbetrag laut Foto",
        amount: receipt.read_billed_minor ?? check?.expected_minor ?? null,
      },
      {
        kind: "value",
        value: "statement_billed",
        caption: "Rechnungsbetrag laut Abrechnung",
        amount: receipt.statement_billed_minor ?? check?.actual_minor ?? null,
      },
    ];
  }
  if (key === "covered") {
    return [
      {
        kind: "value",
        value: "statement_billed",
        caption: "Angefragt",
        amount: check?.expected_minor ?? receipt.statement_billed_minor ?? receipt.billed_minor,
      },
      {
        kind: "value",
        value: "covered",
        caption: "Übernommen",
        amount: check?.actual_minor ?? (isDecided ? covered(receipt) : null),
      },
    ];
  }
  const booked = receipt.bookings.reduce((sum, booking) => sum + booking.amount_minor, 0);
  return [
    {
      kind: "value",
      value: "approved",
      caption: "Erstattet laut Abrechnung",
      amount: check?.expected_minor ?? (isDecided ? receipt.approved_minor : null),
    },
    {
      kind: "bank",
      caption: "Eingang auf dem Konto",
      amount: check?.actual_minor ?? (receipt.bookings.length > 0 ? booked : null),
    },
  ];
}

/**
 * Urteile für „Fall ✓“: alle offenen beurteilbaren Prüfpunkte auf ok. Eine
 * Feststellung bleibt stehen, auch eine verfallene - sie überschreibt nur,
 * wer sie bewusst zurücknimmt.
 */
export function closingReviews(receipt: OverviewReceipt): CheckReviewInput[] {
  return receipt.checks
    .filter((check) => isOpen(check) && check.review?.verdict !== "finding")
    .map((check) => ({
      key: check.key,
      verdict: "ok",
      note: check.review?.note ?? null,
      rule_status: check.status,
      signature: check.signature,
    }));
}

/** Ein Prüfpunkt in der Matrix: Zeile und Spalte. */
export interface CheckPoint {
  key: string;
  check: CheckKey;
}

/**
 * Der nächste (direction 1) oder vorige (-1) offene Prüfpunkt in
 * Matrix-Reihenfolge - Fall für Fall, die Spalten der Reihe nach, am Ende
 * wieder vorn. `skip` nimmt Punkte aus (z. B. den eben beurteilten).
 */
export function stepOpen(
  rows: MatrixRow[],
  from: CheckPoint | null,
  direction: 1 | -1,
  skip: (point: CheckPoint) => boolean = () => false,
): CheckPoint | null {
  const points = rows.flatMap((row) =>
    CHECK_KEYS.map((check) => ({
      point: { key: row.key, check },
      open: isOpen(checkOf(row.receipt, check)),
    })),
  );
  const total = points.length;
  if (total === 0) return null;
  const at = from
    ? points.findIndex(({ point }) => point.key === from.key && point.check === from.check)
    : -1;
  const start = at >= 0 ? at : direction === 1 ? -1 : total;
  for (let step = 1; step <= total; step += 1) {
    const candidate = points[(((start + direction * step) % total) + total) % total];
    if (candidate?.open && !skip(candidate.point)) return candidate.point;
  }
  return null;
}

/** Beurteilte und beurteilbare Prüfpunkte aller Zeilen (für den Fortschritt). */
export function checkProgress(rows: MatrixRow[]): { judged: number; total: number } {
  let judged = 0;
  let total = 0;
  for (const row of rows) {
    for (const check of row.receipt.checks) {
      if (!judgeable(check)) continue;
      total += 1;
      if (verdictOf(check)) judged += 1;
    }
  }
  return { judged, total };
}
