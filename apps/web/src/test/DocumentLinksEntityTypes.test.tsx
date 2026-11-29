import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentLinks } from "../components/documents/DocumentLinks";
import type { HouseholdDocumentLink } from "../lib/documentsApi";

vi.mock("../components/documents/useDocumentsContext", () => ({
  useDocumentsContext: () => ({ token: "token", householdId: "household", enabled: true }),
}));
vi.mock("../hooks/useProfile", () => ({ useFormatDate: () => ({ formatDate: String }) }));

afterEach(() => vi.unstubAllGlobals());

function renderLinks(links: HouseholdDocumentLink[] = []) {
  const onAdd = vi.fn();
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost:8000");
    const data =
      url.pathname === "/v1/dishes"
        ? [{ id: "dish-1", name: "Gemüsesuppe" }]
        : [
            {
              id: "program-1",
              title: "KfW Darlehen",
              provider_name: "KfW",
              current_version_id: "version-1",
              source_version: "2026-01",
            },
          ];
    return { ok: true, status: 200, json: async () => data };
  });
  vi.stubGlobal("fetch", fetchMock);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <DocumentLinks
          links={links}
          canEdit
          pending={false}
          error={null}
          onAdd={onAdd}
          onRemove={vi.fn()}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onAdd, fetchMock };
}

describe("DMS-Verknüpfungen zu Rezepten und Förderständen", () => {
  it("lädt geeignete Ziele und verknüpft die konkrete Gericht- oder Versions-ID", async () => {
    const { onAdd } = renderLinks();
    await userEvent.click(screen.getByRole("button", { name: "Verknüpfung anlegen" }));
    await userEvent.selectOptions(screen.getByLabelText("Art"), "dish");
    await screen.findByRole("option", { name: "Gemüsesuppe" });
    await userEvent.selectOptions(screen.getByLabelText("Gericht / Rezept"), "dish-1");
    await userEvent.click(screen.getByRole("button", { name: "Verknüpfen" }));
    expect(onAdd).toHaveBeenCalledWith({ entity_type: "dish", entity_id: "dish-1", role: null });

    await userEvent.click(screen.getByRole("button", { name: "Verknüpfung anlegen" }));
    await userEvent.selectOptions(screen.getByLabelText("Art"), "funding_program_version");
    await screen.findByRole("option", { name: /KfW Darlehen.*2026-01/ });
    await userEvent.selectOptions(screen.getByLabelText("Förderprogramm-Version"), "version-1");
    await userEvent.click(screen.getByRole("button", { name: "Verknüpfen" }));
    expect(onAdd).toHaveBeenLastCalledWith({
      entity_type: "funding_program_version",
      entity_id: "version-1",
      role: null,
    });
  });

  it("verlinkt exakt das Gericht und die gespeicherte Förderprogramm-Version", () => {
    const common = { document_id: "doc", role: null, created_by: null, created_at: "2026-11-29" };
    renderLinks([
      {
        ...common,
        id: "link-1",
        entity_type: "dish",
        entity_id: "dish-1",
        entity_label: "Gemüsesuppe",
      },
      {
        ...common,
        id: "link-2",
        entity_type: "funding_program_version",
        entity_id: "version-1",
        entity_parent_id: "program-1",
        entity_label: "KfW 2026-01",
      },
      { ...common, id: "link-3", entity_type: "asset", entity_id: "asset-1", entity_label: "Haus" },
      {
        ...common,
        id: "link-4",
        entity_type: "debt",
        entity_id: "plan-1",
        entity_label: "Darlehen",
      },
    ]);
    expect(screen.getByRole("link", { name: "Gemüsesuppe" })).toHaveAttribute(
      "href",
      "/lebensmittel?dish_id=dish-1",
    );
    expect(screen.getByRole("link", { name: "KfW 2026-01" })).toHaveAttribute(
      "href",
      "/foerderungen?program_id=program-1&version_id=version-1",
    );
    expect(screen.getByRole("link", { name: "Haus" })).toHaveAttribute(
      "href",
      "/vermoegen?asset_id=asset-1",
    );
    expect(screen.getByRole("link", { name: "Darlehen" })).toHaveAttribute(
      "href",
      "/schulden?debt_plan_id=plan-1",
    );
  });
});
