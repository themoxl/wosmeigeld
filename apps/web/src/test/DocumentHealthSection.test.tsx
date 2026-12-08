import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DocumentHealthSection,
  type DocumentHealthSectionProps,
} from "../components/documents/DocumentHealthSection";
import { DocumentInspector } from "../components/reimbursements/DocumentInspector";
import type { ReimbursementDocumentView } from "../pages/ReimbursementsPage";

/**
 * Gesundheitsbelege im DMS (docs/DMS.md): zuordnen, aufheben, Vorschlag
 * ablehnen. Gefaelscht wird `fetch`, damit auch geprueft wird, welche
 * Anfrage die Ansicht schickt.
 */

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token" }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { household_id: "household-1", name: "Test", role: "owner" },
    dateFormat: "de",
  }),
}));

const PEOPLE = [
  {
    id: "person-erika",
    display_name: "Erika",
    birth_date: null,
    linked_user_id: null,
    is_active: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    can_manage: true,
  },
  {
    id: "person-jonas",
    display_name: "Jonas",
    birth_date: null,
    linked_user_id: null,
    is_active: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    can_manage: false,
  },
];

let calls: { method: string; path: string; body: unknown }[] = [];

function respond(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  });
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://test.local",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname, body: init?.body });
      if (url.pathname === "/v1/reimbursements/people") return respond(PEOPLE);
      if (url.pathname.endsWith("/health-person") && method === "DELETE")
        return respond({ detail: "household_document_in_reimbursements" }, 409);
      return respond({});
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSection(doc: Partial<DocumentHealthSectionProps["doc"]>, canEdit = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DocumentHealthSection doc={{ id: "doc-1", status: "ready", ...doc }} canEdit={canEdit} />
    </QueryClientProvider>,
  );
}

describe("DocumentHealthSection", () => {
  it("fuehrt einen Beleg in Erstattungen und sperrt das Aufheben", async () => {
    renderSection({
      health_person_id: "person-erika",
      health_person_name: "Erika",
      health_document_type: "benefit_statement",
      reimbursement_document_id: "reimb-1",
    });
    expect(screen.getByText(/Leistungsabrechnung von/)).toHaveTextContent("Erika");
    expect(screen.getByRole("link", { name: "In Erstattungen öffnen" })).toHaveAttribute(
      "href",
      "/erstattungen?document_id=reimb-1",
    );
    expect(screen.getByRole("button", { name: "Zuordnung aufheben" })).toBeDisabled();
  });

  it("bietet einen aus Erstattungen entfernten Beleg wieder an", async () => {
    const user = userEvent.setup();
    renderSection({
      health_person_id: "person-erika",
      health_person_name: "Erika",
      reimbursement_document_id: null,
    });
    await user.click(screen.getByRole("button", { name: "In Erstattungen führen" }));
    await waitFor(() =>
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "PUT",
          path: "/v1/documents/doc-1/health-person",
          body: JSON.stringify({ person_id: "person-erika" }),
        }),
      ),
    );
    expect(screen.getByRole("button", { name: "Zuordnung aufheben" })).toBeEnabled();
  });

  it("ordnet einen Vorschlag nur Personen zu, die man verwalten darf", async () => {
    const user = userEvent.setup();
    renderSection({ health_suggested: true, health_suggested_person_id: "person-erika" });
    const select = await screen.findByRole("combobox");
    expect(
      Array.from((select as HTMLSelectElement).options).map((option) => option.textContent),
    ).toEqual(["Erika"]);
    await user.click(screen.getByRole("button", { name: "Als Gesundheitsbeleg zuordnen" }));
    await waitFor(() =>
      expect(calls).toContainEqual(
        expect.objectContaining({ method: "PUT", path: "/v1/documents/doc-1/health-person" }),
      ),
    );
  });

  it("lehnt einen Vorschlag ab", async () => {
    const user = userEvent.setup();
    renderSection({ health_suggested: true });
    await user.click(await screen.findByRole("button", { name: "Kein Gesundheitsbeleg" }));
    await waitFor(() =>
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "DELETE",
          path: "/v1/documents/doc-1/health-suggestion",
        }),
      ),
    );
  });

  it("zeigt nur lesend, wer die Person nicht verwalten darf", () => {
    renderSection(
      {
        health_person_id: "person-erika",
        health_person_name: "Erika",
        reimbursement_document_id: "reimb-1",
      },
      false,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(calls.some((call) => call.path === "/v1/reimbursements/people")).toBe(false);
  });

  it("bietet allgemeine Dokumente nur mit verwaltbarer Person an", async () => {
    const user = userEvent.setup();
    renderSection({});
    await user.click(await screen.findByRole("button", { name: "Als Gesundheitsbeleg zuordnen" }));
    await user.click(screen.getByRole("button", { name: "Zuordnen" }));
    await waitFor(() =>
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ person_id: "person-erika" }),
        }),
      ),
    );
  });
});

const reimbursementDocument: ReimbursementDocumentView = {
  id: "reimb-1",
  insured_person_id: "person-erika",
  case_id: null,
  document_type: "benefit_statement",
  original_filename: "abrechnung.pdf",
  mime_type: "application/pdf",
  size_bytes: 120_000,
  page_count: 1,
  processing_status: "needs_review",
  extraction_confidence: 0.9,
  error_message: null,
  created_at: "2026-12-08T10:00:00Z",
  household_document_id: "doc-1",
};

function renderInspector(onDelete = vi.fn(), onDeleteOriginal = vi.fn()) {
  // Der Inspektor zeigt die Akten des DMS-Dokuments (Abfrage und Links).
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DocumentInspector
          document={reimbursementDocument}
          personName="Erika"
          extraction={null}
          extractionLoading={false}
          extractionError={null}
          fileUrl={null}
          fileLoading={false}
          fileError={null}
          confirmPending={false}
          confirmError={null}
          reprocessPending={false}
          deletePending={false}
          onConfirm={vi.fn()}
          onReprocess={vi.fn()}
          onDelete={onDelete}
          onDeleteOriginal={onDeleteOriginal}
          caseCandidates={[]}
          caseCandidatesLoading={false}
          linkedCaseLabel={null}
          linkPending={false}
          linkError={null}
          onLinkCase={vi.fn()}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onDelete, onDeleteOriginal };
}

describe("DocumentInspector – Belege aus Dokumente", () => {
  it("entfernt nur aus Erstattungen und verweist auf das Original", async () => {
    const user = userEvent.setup();
    const { onDelete, onDeleteOriginal } = renderInspector();
    expect(screen.getByRole("link", { name: "In Dokumente öffnen" })).toHaveAttribute(
      "href",
      "/dokumente?document_id=doc-1",
    );
    await user.click(screen.getByRole("button", { name: "Aus Erstattungen entfernen" }));
    expect(screen.getByText(/Das Original bleibt in Dokumente/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ja, entfernen" }));
    expect(onDelete).toHaveBeenCalledOnce();
    expect(onDeleteOriginal).not.toHaveBeenCalled();
  });

  it("loescht das Original erst nach eigener Bestaetigung", async () => {
    const user = userEvent.setup();
    const { onDelete, onDeleteOriginal } = renderInspector();
    await user.click(screen.getByRole("button", { name: "Original löschen" }));
    await user.click(screen.getByRole("button", { name: "Ja, endgültig" }));
    expect(onDeleteOriginal).toHaveBeenCalledOnce();
    expect(onDelete).not.toHaveBeenCalled();
  });
});
