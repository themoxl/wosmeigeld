import {
  addDocumentToCollection,
  getDocument,
  getDocumentPageImage,
  getDocumentPageText,
  listDocumentCollections,
  listDocuments,
  pickedDocumentMime,
  uploadDocument,
} from "./documents";

jest.mock("./config", () => ({ getApiBaseUrl: () => "https://instance.example" }));

const context = { accessToken: "session-token", householdId: "household-1" };
const headers = { Authorization: "Bearer session-token", "X-Household-Id": "household-1" };
const originalFetch = globalThis.fetch;

function mockResponse(body: unknown, status = 200) {
  globalThis.fetch = jest.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response);
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("mobile DMS API", () => {
  it("sucht und blättert serverseitig in der gewählten Akte mit Haushalt und Auth", async () => {
    mockResponse({ items: [], total: 0, offset: 50, limit: 50 });
    await listDocuments(context, {
      query: "  KfW & Förderung  ",
      collectionId: "akte-1",
      offset: 50,
    });
    const [url, init] = (globalThis.fetch as jest.Mock).mock.calls[0] as [string, RequestInit];
    expect(url.startsWith("https://instance.example/v1/documents?")).toBe(true);
    const params = new URL(url).searchParams;
    expect(params.get("q")).toBe("KfW & Förderung");
    expect(params.get("collection_id")).toBe("akte-1");
    expect(params.get("offset")).toBe("50");
    expect(init.headers).toEqual(headers);
    expect(url).not.toContain(context.accessToken);
  });

  it("verwendet separate, autorisierte Pfade für Listen, Detail und OCR-Seitentext", async () => {
    mockResponse([]);
    await listDocumentCollections(context);
    await getDocument(context, "document-1");
    await getDocumentPageText(context, "document-1", 2);
    const calls = (globalThis.fetch as jest.Mock).mock.calls;
    expect(calls.map(([url]) => url)).toEqual([
      "https://instance.example/v1/documents/collections",
      "https://instance.example/v1/documents/document-1",
      "https://instance.example/v1/documents/document-1/pages/2/text",
    ]);
    for (const [, init] of calls) expect(init.headers).toEqual(headers);
  });

  it("liest ein authentifiziertes Seitenbild mit Androids generischem Blob-MIME-Typ", async () => {
    const originalFileReader = globalThis.FileReader;
    const close = jest.fn();
    globalThis.FileReader = class {
      result = "data:application/octet-stream;base64,aW1hZ2U=";
      onload?: () => void;
      readAsDataURL() {
        this.onload?.();
      }
    } as unknown as typeof FileReader;
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ "Content-Type": "image/png" }),
      blob: async () => ({ close }),
    });

    try {
      await expect(getDocumentPageImage(context, "document-1", 3)).resolves.toBe(
        "data:image/png;base64,aW1hZ2U=",
      );
      expect(globalThis.fetch).toHaveBeenCalledWith(
        "https://instance.example/v1/documents/document-1/pages/3?max_edge=1400",
        expect.objectContaining({ headers }),
      );
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.FileReader = originalFileReader;
    }
  });

  it("fragt die Dokumente einer Buchung mit deren Entity-Typ und ID ab", async () => {
    mockResponse({ items: [], total: 0, offset: 0, limit: 50 });
    await listDocuments(context, { entity: { type: "transaction", id: "book-1" } });
    const [url] = (globalThis.fetch as jest.Mock).mock.calls[0] as [string];
    const params = new URL(url).searchParams;
    expect(params.get("entity_type")).toBe("transaction");
    expect(params.get("entity_id")).toBe("book-1");
  });

  it("sendet den Upload als authentifizierten Multipart-Request ohne manuelle Boundary", async () => {
    mockResponse({ document: { id: "document-1" }, duplicate: false }, 201);
    await expect(
      uploadDocument(context, {
        name: "beleg.pdf",
        uri: "file:///beleg.pdf",
        mimeType: "application/pdf",
      }),
    ).resolves.toEqual({ document: { id: "document-1" }, duplicate: false });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://instance.example/v1/documents",
      expect.objectContaining({ method: "POST", headers, body: expect.any(FormData) }),
    );
  });

  it("ordnet eine hochgeladene Datei über den idempotenten PUT zu, ohne erneut hochzuladen", async () => {
    mockResponse(undefined, 204);
    await addDocumentToCollection(context, "akte-1", "document-1");
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://instance.example/v1/documents/collections/akte-1/documents/document-1",
      expect.objectContaining({ method: "PUT", headers }),
    );
  });

  it("übersetzt Rollenfehler ohne fremden Antwortinhalt anzuzeigen", async () => {
    mockResponse({ detail: "household_role_readonly" }, 403);
    await expect(
      uploadDocument(context, { name: "beleg.png", uri: "file:///beleg.png" }),
    ).rejects.toMatchObject({
      status: 403,
      detail: "household_role_readonly",
      message: expect.stringContaining("nur lesen"),
    });
  });

  it("erkennt nur unterstützte Formate und lehnt andere vor dem Upload ab", () => {
    expect(
      pickedDocumentMime({
        name: "BILD.JPG",
        uri: "file:///bild",
        mimeType: "application/octet-stream",
      }),
    ).toBe("image/jpeg");
    expect(
      pickedDocumentMime({ name: "Dokument", uri: "file:///doc", mimeType: "application/pdf" }),
    ).toBe("application/pdf");
    expect(
      pickedDocumentMime({ name: "alt.pdf", uri: "file:///alt", mimeType: "text/html" }),
    ).toBeNull();
    expect(() => uploadDocument(context, { name: "bild.heic", uri: "file:///bild" })).toThrow(
      /PDF/,
    );
  });
});
