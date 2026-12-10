import type { OpenPayment } from "../api/types";
import {
  doneText,
  dueText,
  formatRelativeTime,
  groupIban,
  groupOpenPayments,
  sumAmounts,
  warningView,
} from "./openPaymentText";

function payment(overrides: Partial<OpenPayment> = {}): OpenPayment {
  return {
    id: "p-1",
    source: "paperless",
    kind: "transfer",
    status: "open",
    due_state: "due_soon",
    days_until_due: 3,
    is_reminder: false,
    reminder_of_id: null,
    title: "Rechnung",
    creditor_name: "Stadtwerke",
    creditor_iban: null,
    creditor_bic: null,
    amount_minor: 8990,
    fee_minor: null,
    currency: "EUR",
    invoice_number: null,
    invoice_date: null,
    due_date: "2026-12-13",
    payment_reference: null,
    evidence: {},
    warnings: [],
    reviewed_at: null,
    review_note: null,
    paid_on: null,
    paid_via: null,
    dismissed_reason: null,
    created_at: "2026-12-01T08:00:00Z",
    updated_at: "2026-12-01T08:00:00Z",
    paperless: null,
    match: null,
    ...overrides,
  };
}

describe("openPaymentText", () => {
  it("speaks about the deadline relative to today", () => {
    expect(dueText(payment({ days_until_due: 3 }))).toBe("in 3 Tagen");
    expect(dueText(payment({ days_until_due: 1 }))).toBe("morgen fällig");
    expect(dueText(payment({ days_until_due: 0 }))).toBe("heute fällig");
    expect(dueText(payment({ due_state: "overdue", days_until_due: -1 }))).toBe(
      "seit 1 Tag überfällig",
    );
    expect(dueText(payment({ due_state: "no_due_date", days_until_due: null }))).toBe(
      "keine Frist bekannt",
    );
    expect(dueText(payment({ due_state: "expected", days_until_due: 2 }))).toBe(
      "Abbuchung in 2 Tagen",
    );
    expect(dueText(payment({ status: "paid", due_state: "done" }))).toBeNull();
  });

  it("describes how a payment was settled", () => {
    expect(doneText(payment({ status: "paid", paid_on: "2026-12-03", paid_via: "manual" }))).toBe(
      "bezahlt am 03.12.2026 (ohne Buchung)",
    );
    expect(doneText(payment({ status: "dismissed", updated_at: "2026-12-04T10:00:00Z" }))).toBe(
      "erledigt am 04.12.2026",
    );
  });

  it("translates warning codes and keeps unknown ones readable", () => {
    expect(warningView("own_iban").text).toBe("Eigene IBAN erkannt – nicht übernommen");
    expect(warningView("due_date_computed").tone).toBe("note");
    expect(warningView("duplicate_of:p-2")).toMatchObject({
      text: "Möglicherweise doppelt",
      duplicateOf: "p-2",
    });
    expect(warningView("something_new").text).toBe("something_new");
  });

  it("groups by due state in the fixed order and keeps done apart", () => {
    const { sections, done } = groupOpenPayments([
      payment({ id: "a", due_state: "later" }),
      payment({ id: "b", due_state: "overdue" }),
      payment({ id: "c", due_state: "done", status: "paid" }),
      payment({ id: "d", due_state: "expected", kind: "direct_debit" }),
    ]);
    expect(sections.map((section) => section.state)).toEqual(["overdue", "later", "expected"]);
    expect(done.map((item) => item.id)).toEqual(["c"]);
  });

  it("sums only known amounts and groups an IBAN for reading", () => {
    expect(sumAmounts([payment({ amount_minor: 100 }), payment({ amount_minor: null })])).toBe(100);
    expect(groupIban("DE89370400440532013000")).toBe("DE89 3704 0044 0532 0130 00");
  });

  it("formats the last fetch relative to now", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    expect(formatRelativeTime("2026-12-10T11:55:00Z", now)).toBe("vor 5 Minuten");
    expect(formatRelativeTime("2026-12-09T11:00:00Z", now)).toBe("gestern");
  });
});
