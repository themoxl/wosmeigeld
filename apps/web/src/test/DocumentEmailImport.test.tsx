import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentEmailImport } from "../components/documents/DocumentEmailImport";
import { apiFetch } from "../lib/api";

vi.mock("../components/documents/useDocumentsContext", () => ({
  useDocumentsContext: () => ({ token: "test", householdId: "hh", enabled: true, canEdit: true }),
}));
vi.mock("../lib/api", async (original) => ({
  ...(await original<typeof import("../lib/api")>()),
  apiFetch: vi.fn(),
}));

const response = {
  message_sha256: "a".repeat(64),
  subject: "November",
  message_date: "2026-11-29",
  attachments: [
    { index: 0, filename: "Beleg.pdf", size_bytes: 2000, supported: true },
    { index: 1, filename: "Foto.png", size_bytes: 500, supported: true },
    { index: 2, filename: "Sonstiges.txt", size_bytes: 10, supported: false },
  ],
};

describe("E-Mail-Anhänge", () => {
  beforeEach(() => vi.mocked(apiFetch).mockReset());

  it("prüft zuerst und importiert nur bestätigte Anhänge in die gewählte Akte", async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({
        attachments: [
          { index: 0, filename: "Beleg.pdf", status: "duplicate", document_id: "doc-1" },
        ],
      });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const open = vi.fn();
    render(
      <QueryClientProvider client={client}>
        <DocumentEmailImport collectionId="akte-1" collectionName="Haus" onOpenDocument={open} />
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "E-Mail-Anhänge" }));
    await user.upload(
      screen.getByLabelText("E-Mail-Datei"),
      new File(["eml"], "message.eml", { type: "message/rfc822" }),
    );
    expect(await screen.findByText("November")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Sonstiges.txt/ })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: /Foto.png/ }));
    expect(apiFetch).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "1 Anhang importieren" }));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
    const [path, init] = vi.mocked(apiFetch).mock.calls[1]!;
    expect(path).toBe("/v1/documents/email-import/import");
    const form = init?.body as FormData;
    expect(form.get("attachment_indices")).toBe("0");
    expect(form.get("message_sha256")).toBe(response.message_sha256);
    expect(form.get("collection_id")).toBe("akte-1");
    expect(await screen.findByText(/Bereits vorhanden/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Öffnen" }));
    expect(open).toHaveBeenCalledWith("doc-1");
  });
});
