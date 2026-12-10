import { describe, expect, it } from "vitest";
import {
  checkProgress,
  closingReviews,
  defaultCheck,
  evidenceTarget,
  pageLabel,
  rowsOf,
  shortStatementNumber,
  sourceState,
  stepOpen,
  type MatrixRow,
} from "../components/reimbursements/matrixModel";
import type {
  CheckKey,
  CheckStatus,
  OverviewCheck,
  OverviewCheckReview,
  OverviewReceipt,
  ReimbursementOverview,
} from "../lib/reimbursementsApi";

function check(
  key: CheckKey,
  status: CheckStatus,
  review: OverviewCheckReview | null = null,
): OverviewCheck {
  return {
    key,
    status,
    expected_minor: null,
    actual_minor: null,
    detail: "",
    signature: `sig-${key}`,
    review,
  };
}

const ok: OverviewCheckReview = {
  verdict: "ok",
  note: null,
  reviewed_at: "2026-12-08T10:00:00Z",
  lapsed: false,
};
const finding: OverviewCheckReview = { ...ok, verdict: "finding", note: "Betrag weicht ab" };

function receipt(overrides: Partial<OverviewReceipt>): OverviewReceipt {
  return {
    document_id: "sub",
    item_index: 0,
    page_number: 2,
    pages: [2],
    case_id: "case",
    label: "Praxis Beispiel",
    receipt_kind: "doctor",
    patient_name: null,
    billed_minor: 10000,
    read_billed_minor: 10000,
    statement_billed_minor: 10000,
    approved_minor: 10000,
    received_minor: 0,
    deductible_minor: 0,
    noncovered_minor: 0,
    status: "reimbursed",
    waiting_days: null,
    automatic: false,
    evidence: null,
    statement_number: "26 12 00001",
    statement_document_id: "stm",
    statement_item_index: 1,
    statement_date: "2026-12-05",
    submitted_on: "2026-12-02",
    submission_reference: "10000042",
    reviewed_at: null,
    review_note: null,
    bookings: [],
    grouping: [],
    checks: [
      check("receipt_statement", "passed"),
      check("covered", "passed"),
      check("bank", "missing"),
    ],
    ...overrides,
  };
}

function row(key: string, statuses: CheckStatus[], reviews: (OverviewCheckReview | null)[] = []) {
  const keys: CheckKey[] = ["receipt_statement", "covered", "bank"];
  return {
    key,
    group: "g",
    groupLabel: "Einreichung",
    submission: null,
    receipt: receipt({
      case_id: key,
      checks: keys.map((name, index) => check(name, statuses[index] ?? "na", reviews[index])),
    }),
  } satisfies MatrixRow;
}

describe("Prüfmatrix-Regeln", () => {
  it("fasst Seiten zu Bereichen zusammen", () => {
    expect(pageLabel([3])).toBe("S. 3");
    expect(pageLabel([2, 3, 4, 5, 6])).toBe("S. 2–6");
    expect(pageLabel([2, 4])).toBe("S. 2, 4");
    expect(pageLabel([5, 2, 3, 3])).toBe("S. 2–3, 5");
    expect(pageLabel([])).toBe("");
  });

  it("kürzt Abrechnungsnummern auf die letzten drei Ziffern", () => {
    expect(shortStatementNumber("260000051")).toBe("Nr. …051");
    expect(shortStatementNumber("26 12 00003")).toBe("Nr. …003");
    expect(shortStatementNumber("17")).toBe("Nr. 17");
  });

  it("findet je Wert den richtigen Evidenzschlüssel", () => {
    const itemized = receipt({ item_index: 2 });
    expect(evidenceTarget(itemized, "billed")).toMatchObject({
      role: "receipt",
      documentId: "sub",
      keys: ["items.2.billed_minor"],
      fallbackPage: 2,
    });
    expect(evidenceTarget(itemized, "approved")?.keys).toEqual(["items.1.approved_minor"]);
    expect(evidenceTarget(itemized, "covered")?.keys).toEqual([
      "items.1.approved_minor",
      "items.1.billed_minor",
    ]);
    expect(evidenceTarget(itemized, "deductible")?.keys).toEqual(["items.1.deductible_minor"]);
    expect(evidenceTarget(itemized, "received")).toBeNull();

    // Flache Abrechnung (-1 oder ohne Position): Felder des ganzen Dokuments.
    for (const index of [-1, null]) {
      const flat = receipt({ statement_item_index: index });
      expect(evidenceTarget(flat, "approved")?.keys).toEqual([
        "approved_minor",
        "reimbursed_minor",
      ]);
      expect(evidenceTarget(flat, "covered")?.keys).toEqual([
        "approved_minor",
        "reimbursed_minor",
        "billed_minor",
      ]);
      expect(evidenceTarget(flat, "deductible")?.keys).toEqual(["deductible_minor"]);
    }

    // Ohne Belegfotos steht der angefragte Betrag nur in der Abrechnung.
    expect(evidenceTarget(receipt({ document_id: null }), "billed")).toMatchObject({
      role: "statement",
      keys: ["items.1.billed_minor"],
    });
  });

  it("unterscheidet fehlende von nicht zutreffenden Nachweisen", () => {
    const waiting = receipt({
      status: "waiting",
      statement_number: null,
      statement_document_id: null,
      approved_minor: 0,
    });
    expect(sourceState(waiting, "statement")).toBe("missing");
    expect(sourceState(waiting, "bank")).toBe("na");
    expect(sourceState(receipt({}), "bank")).toBe("missing");
    expect(sourceState(receipt({ approved_minor: 0, status: "own_share" }), "bank")).toBe("na");
    expect(sourceState(receipt({ document_id: null }), "receipt")).toBe("na");
    expect(
      sourceState(
        receipt({ status: "duplicate", statement_number: null, statement_document_id: null }),
        "statement",
      ),
    ).toBe("na");
  });

  it("schließt mit „Fall ✓“ nur offene Punkte, nie eine Feststellung", () => {
    const mixed = receipt({
      checks: [
        check("receipt_statement", "passed", { ...ok, lapsed: true, note: "alt" }),
        check("covered", "deviation", { ...finding, lapsed: true }),
        check("bank", "open"),
      ],
    });
    expect(closingReviews(mixed)).toEqual([
      {
        key: "receipt_statement",
        verdict: "ok",
        note: "alt",
        rule_status: "passed",
        signature: "sig-receipt_statement",
      },
    ]);
    const fresh = receipt({});
    expect(closingReviews(fresh).map((review) => review.key)).toEqual([
      "receipt_statement",
      "covered",
      "bank",
    ]);
  });

  it("geht offene Prüfpunkte in Matrix-Reihenfolge durch, umlaufend", () => {
    const rows = [
      row("a", ["passed", "open", "missing"], [ok]),
      row("b", ["na", "na", "na"]),
      row("c", ["deviation", "passed", "unreadable"], [null, finding]),
    ];
    const at = (key: string, check: CheckKey) => ({ key, check });
    expect(stepOpen(rows, null, 1)).toEqual(at("a", "bank"));
    expect(stepOpen(rows, at("a", "bank"), 1)).toEqual(at("c", "receipt_statement"));
    expect(stepOpen(rows, at("c", "receipt_statement"), 1)).toEqual(at("c", "bank"));
    expect(stepOpen(rows, at("c", "bank"), 1)).toEqual(at("a", "bank"));
    expect(stepOpen(rows, at("a", "bank"), -1)).toEqual(at("c", "bank"));
    // Den eben beurteilten Punkt überspringen.
    expect(
      stepOpen(rows, at("c", "bank"), 1, (point) => point.key === "a" && point.check === "bank"),
    ).toEqual(at("c", "receipt_statement"));
    expect(stepOpen([rows[1] as MatrixRow], null, 1)).toBeNull();
  });

  it("zählt beurteilte Prüfpunkte und wählt den ersten offenen", () => {
    const rows = [
      row("a", ["passed", "passed", "na"], [ok, { ...ok, lapsed: true }]),
      row("b", ["open", "deviation", "passed"], [null, finding]),
    ];
    expect(checkProgress(rows)).toEqual({ judged: 2, total: 4 });
    expect(defaultCheck((rows[0] as MatrixRow).receipt)).toBe("covered");
    expect(defaultCheck((rows[1] as MatrixRow).receipt)).toBe("bank");
  });

  it("hängt jede Zeile an ihre Einreichung", () => {
    const overview = {
      submissions: [
        {
          document_id: "sub",
          reference: "1",
          submitted_on: "2026-12-02",
          receipts: [receipt({})],
          billed_minor: 0,
          approved_minor: 0,
          received_minor: 0,
          photo_pages: [2],
          regroupable: true,
          grouped_by_hand: false,
        },
      ],
    } as unknown as ReimbursementOverview;
    const [first] = rowsOf(overview, (value) => value);
    expect(first?.submission?.regroupable).toBe(true);
    expect(first?.groupLabel).toBe("Einreichung 1 vom 2026-12-02");
  });
});
