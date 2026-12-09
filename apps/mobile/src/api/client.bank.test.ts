/// <reference types="jest" />
import { requestBankFetch } from "./client";
import { getApiBaseUrl, setApiBaseUrl } from "./config";

// Der Rumpf entscheidet, was der Server abruft: ohne account_link_ids alle
// eingerichteten Konten, sonst genau die genannten. Eine leere Liste darf
// deshalb nie hinausgehen - sie liesse offen, was gemeint ist.

type FetchMock = jest.Mock<Promise<Response>, [string, RequestInit?]>;

describe("requestBankFetch", () => {
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = getApiBaseUrl();
  let fetchMock: FetchMock;

  beforeEach(() => {
    setApiBaseUrl("http://bank-api.test");
    fetchMock = jest.fn<Promise<Response>, [string, RequestInit?]>(
      async () => ({ ok: true, status: 202, json: async () => ({}) }) as Response,
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterAll(() => {
    setApiBaseUrl(originalBaseUrl);
    globalThis.fetch = originalFetch;
  });

  it.each([
    ["ohne Angabe", undefined],
    ["mit null", null],
    ["mit leerer Liste", [] as string[]],
  ])("schickt %s nur die Art des Laufs", async (_label, accountLinkIds) => {
    await requestBankFetch("token", "household-1", "conn-1", accountLinkIds);

    expect(fetchMock).toHaveBeenCalledWith(
      "http://bank-api.test/v1/bank-connections/conn-1/runs",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ kind: "fetch" }),
        headers: expect.objectContaining({
          Authorization: "Bearer token",
          "X-Household-Id": "household-1",
        }),
      }),
    );
  });

  it("nennt die gewaehlten Bankkonten in der uebergebenen Reihenfolge", async () => {
    await requestBankFetch("token", "household-1", "conn-1", ["link-2", "link-1"]);

    expect(fetchMock).toHaveBeenCalledWith(
      "http://bank-api.test/v1/bank-connections/conn-1/runs",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ kind: "fetch", account_link_ids: ["link-2", "link-1"] }),
      }),
    );
  });
});
