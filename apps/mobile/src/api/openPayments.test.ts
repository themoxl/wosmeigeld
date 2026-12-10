/// <reference types="jest" />
import { getApiBaseUrl } from "./config";
import {
  confirmOpenPaymentMatch,
  dismissOpenPayment,
  getOpenPayment,
  listOpenPaymentCandidates,
  listOpenPayments,
  markOpenPaymentPaid,
  reconcileOpenPayments,
  rejectOpenPaymentMatch,
  reopenOpenPayment,
  requestPaperlessSync,
  reviewOpenPayment,
} from "./openPayments";

// Jede Aktion der offenen Zahlungen muss genau den Endpunkt treffen, den
// services/api/app/api/v1/routes/open_payments.py anbietet - mit Methode,
// Haushalt und Koerper. Ein falscher Pfad faellt sonst erst auf dem Geraet auf.

const originalFetch = globalThis.fetch;
const fetchMock = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function lastCall(): {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
} {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [
    string,
    { method: string; body?: string; headers: Record<string, string> },
  ];
  return {
    url: url.slice(getApiBaseUrl().length),
    method: init.method,
    body: init.body === undefined ? undefined : JSON.parse(init.body),
    headers: init.headers,
  };
}

describe("open payments API", () => {
  it("reads the list with token and household", async () => {
    await listOpenPayments("token", "household-1");
    const call = lastCall();
    expect(call).toMatchObject({ url: "/v1/open-payments", method: "GET" });
    expect(call.headers).toMatchObject({
      Authorization: "Bearer token",
      "X-Household-Id": "household-1",
    });
  });

  it("reads a single payment and its candidates", async () => {
    await getOpenPayment("token", "household-1", "p-1");
    expect(lastCall()).toMatchObject({ url: "/v1/open-payments/p-1", method: "GET" });

    await listOpenPaymentCandidates("token", "household-1", "p-1");
    expect(lastCall()).toMatchObject({ url: "/v1/open-payments/p-1/candidates", method: "GET" });
  });

  it("puts the review tick with its note", async () => {
    await reviewOpenPayment("token", "household-1", "p-1", { reviewed: true, note: "ok" });
    expect(lastCall()).toMatchObject({
      url: "/v1/open-payments/p-1/review",
      method: "PUT",
      body: { reviewed: true, note: "ok" },
    });
  });

  it("marks paid with a booking or with a date", async () => {
    await markOpenPaymentPaid("token", "household-1", "p-1", { transaction_id: "t-1" });
    expect(lastCall()).toMatchObject({
      url: "/v1/open-payments/p-1/paid",
      method: "POST",
      body: { transaction_id: "t-1" },
    });

    await markOpenPaymentPaid("token", "household-1", "p-1", { paid_on: "2026-12-10" });
    expect(lastCall().body).toEqual({ paid_on: "2026-12-10" });
  });

  it("confirms and rejects a suggested match by match id", async () => {
    await confirmOpenPaymentMatch("token", "household-1", "m-1");
    expect(lastCall()).toMatchObject({
      url: "/v1/open-payments/matches/m-1/confirm",
      method: "POST",
    });

    await rejectOpenPaymentMatch("token", "household-1", "m-1");
    expect(lastCall()).toMatchObject({
      url: "/v1/open-payments/matches/m-1/reject",
      method: "POST",
    });
  });

  it("dismisses with a reason and reopens", async () => {
    await dismissOpenPayment("token", "household-1", "p-1", "storniert");
    expect(lastCall()).toMatchObject({
      url: "/v1/open-payments/p-1/dismiss",
      method: "POST",
      body: { reason: "storniert" },
    });

    await reopenOpenPayment("token", "household-1", "p-1");
    expect(lastCall()).toMatchObject({ url: "/v1/open-payments/p-1/reopen", method: "POST" });
  });

  it("starts the Paperless fetch and the reconciliation", async () => {
    await requestPaperlessSync("token", "household-1");
    expect(lastCall()).toMatchObject({ url: "/v1/paperless/sync", method: "POST" });

    await reconcileOpenPayments("token", "household-1");
    expect(lastCall()).toMatchObject({ url: "/v1/open-payments/reconcile", method: "POST" });
  });

  it("encodes ids so they cannot change the path", async () => {
    await getOpenPayment("token", "household-1", "../matches");
    expect(lastCall().url).toBe("/v1/open-payments/..%2Fmatches");
  });

  it("passes the German server message through on errors", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ detail: "Diese Zahlung ist schon als bezahlt markiert." }),
    });
    await expect(
      markOpenPaymentPaid("token", "household-1", "p-1", { paid_on: "2026-12-10" }),
    ).rejects.toThrow("Diese Zahlung ist schon als bezahlt markiert.");
  });
});
