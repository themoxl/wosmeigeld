import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CollectionTree } from "../components/documents/CollectionTree";
import type { DocumentCollection } from "../lib/documentsApi";

function akte(
  id: string,
  name: string,
  extra: Partial<DocumentCollection> = {},
): DocumentCollection {
  return {
    id,
    name,
    description: null,
    kind: "manual",
    tag: null,
    doc_type: null,
    query: null,
    document_count: 1,
    total_count: 1,
    created_at: "2026-12-01",
    updated_at: "2026-12-01",
    parent_id: null,
    ...extra,
  };
}

const collections = [
  akte("haus", "Haus", { total_count: 3 }),
  akte("strom", "Strom", { parent_id: "haus", origin: "ai" }),
  akte("arzt", "Zahnarzt", { health_person_id: "p1", health_person_name: "Testperson Beispiel" }),
];

describe("CollectionTree", () => {
  it("navigiert per Tastatur, klappt auf und zu und wählt mit Enter", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <CollectionTree
        mode="navigate"
        label="Akten"
        collections={collections}
        selectedId={null}
        extraItems={[{ id: "alle", label: "Alle Dokumente" }]}
        onSelect={onSelect}
      />,
    );
    const tree = screen.getByRole("tree", { name: "Akten" });
    expect(tree).toBeInTheDocument();
    const items = screen.getAllByRole("treeitem");
    expect(items.map((item) => item.getAttribute("aria-level"))).toEqual(["1", "1", "2", "1"]);
    expect(screen.getByText("privat · Testperson Beispiel")).toBeInTheDocument();
    expect(screen.getByTitle("Von der KI angelegt")).toHaveTextContent("KI");

    items[0]?.focus();
    await user.keyboard("{ArrowDown}");
    const haus = screen.getByRole("treeitem", { name: /Haus/ });
    expect(haus).toHaveFocus();
    expect(haus).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{ArrowLeft}");
    expect(haus).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("treeitem", { name: /Strom/ })).not.toBeInTheDocument();
    await user.keyboard("{ArrowRight}");
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("treeitem", { name: /Strom/ })).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(haus).toHaveFocus();
    await user.keyboard("{End}");
    expect(screen.getByRole("treeitem", { name: /Zahnarzt/ })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenLastCalledWith("arzt");
    await user.keyboard("{Home}");
    expect(items[0]).toHaveFocus();
  });

  it("hakt im Auswahlmodus nur erlaubte Akten an und zählt eigene Werte", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const smart = akte("smart", "Alles KfW", { kind: "smart", query: "KfW" });
    render(
      <CollectionTree
        mode="check"
        label="Quellen"
        collections={[...collections, smart]}
        checkedIds={new Set(["haus"])}
        onToggle={onToggle}
        isCheckable={(collection) => collection.kind === "manual"}
        counts={new Map([["haus", 7]])}
      />,
    );
    const haus = screen.getByRole("treeitem", { name: /Haus/ });
    expect(haus).toHaveAttribute("aria-checked", "true");
    expect(screen.getByLabelText("7 Dokumente")).toBeInTheDocument();
    const kfw = screen.getByRole("treeitem", { name: /Alles KfW/ });
    expect(kfw).toHaveAttribute("aria-disabled", "true");
    await user.click(kfw);
    expect(onToggle).not.toHaveBeenCalled();
    kfw.focus();
    await user.keyboard("{ArrowDown}");
    expect(haus).toHaveFocus();
    await user.keyboard(" ");
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});
