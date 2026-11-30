import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { PageErrorBoundary } from "../components/PageErrorBoundary";

function Kaputt(): never {
  throw new Error("Designkasten: start() wurde noch nicht aufgerufen");
}

describe("PageErrorBoundary", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("zeigt den Fehler statt einer weissen Seite", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <PageErrorBoundary>
        <Kaputt />
      </PageErrorBoundary>,
    );
    expect(screen.getByTestId("page-error")).toHaveTextContent("Hier ist etwas schiefgegangen");
    expect(screen.getByText(/start\(\) wurde noch nicht aufgerufen/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Neu laden" })).toBeInTheDocument();
  });

  it("versucht es auf einer anderen Seite neu", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(
      <PageErrorBoundary resetKey="/einstellungen">
        <Kaputt />
      </PageErrorBoundary>,
    );
    expect(screen.getByTestId("page-error")).toBeInTheDocument();

    rerender(
      <PageErrorBoundary resetKey="/uebersicht">
        <p>Übersicht</p>
      </PageErrorBoundary>,
    );
    expect(screen.queryByTestId("page-error")).not.toBeInTheDocument();
    expect(screen.getByText("Übersicht")).toBeInTheDocument();
  });
});
