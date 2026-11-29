import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CollectionTheaButton } from "../components/documents/CollectionTheaButton";
import { TheaDraftContext } from "../components/thea/theaDraftContext";

describe("CollectionTheaButton", () => {
  it("opens a scoped editable draft only when clicked", () => {
    const open = vi.fn();
    render(
      <TheaDraftContext.Provider value={open}>
        <CollectionTheaButton collectionId="c1" collectionName="KfW & Bau" />
      </TheaDraftContext.Provider>,
    );

    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Thea fragen" }));
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("collection_id: c1"));
    const draft = open.mock.calls[0]?.[0];
    expect(draft).toContain("KfW & Bau");
    expect(draft).toContain("ausschließlich");
  });

  it("does not show a dead button when there is no draft context", () => {
    const { container } = render(
      <CollectionTheaButton collectionId="c1" collectionName="KfW & Bau" />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
