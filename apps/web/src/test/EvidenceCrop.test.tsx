import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidenceCrop } from "../components/reimbursements/EvidenceCrop";

describe("EvidenceCrop", () => {
  const createObjectURL = vi.fn(() => "blob:crop");
  const revokeObjectURL = vi.fn();

  beforeEach(() => {
    // jsdom kennt keine Object-URLs.
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  });

  afterEach(() => {
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
  });

  it("zeigt nur den Kasten mit Rand, vergrößert, und gibt die Seite wieder frei", async () => {
    const user = userEvent.setup();
    const loadPage = vi.fn(() => Promise.resolve(new Blob(["png"], { type: "image/png" })));
    const onShowPage = vi.fn();
    const { container, unmount } = render(
      <EvidenceCrop
        title="Foto S. 3: 500,00 €"
        page={3}
        box={[0.5, 0.2, 0.7, 0.25]}
        loadPage={loadPage}
        onShowPage={onShowPage}
      />,
    );
    expect(loadPage).toHaveBeenCalledWith(3);
    const image = await waitFor(() => {
      const found = container.querySelector("img");
      if (!found) throw new Error("Ausschnitt fehlt");
      return found;
    });
    expect(image).toHaveAttribute("src", "blob:crop");
    // Kasten 0,47–0,73 × 0,17–0,28 (3 % Rand): Bild 1/0,26 breit, nach links/oben verschoben.
    expect(image.style.width).toBe("384.615%");
    expect(image.style.left).toBe("-180.769%");
    expect(image.style.top).toBe("-154.545%");

    const button = screen.getByRole("button", { name: /Foto S\. 3: 500,00 €/ });
    expect(button).toHaveAccessibleName("Foto S. 3: 500,00 € – ganze Seite anzeigen");
    await user.click(button);
    expect(onShowPage).toHaveBeenCalledWith(3);

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:crop");
  });

  it("sagt ohne Fundstelle, welche Seite es ist, und lädt nichts", async () => {
    const user = userEvent.setup();
    const loadPage = vi.fn(() => Promise.resolve(new Blob()));
    const onShowPage = vi.fn();
    render(
      <EvidenceCrop
        title="Abrechnung S. 1: 500,00 €"
        page={1}
        box={null}
        loadPage={loadPage}
        onShowPage={onShowPage}
      />,
    );
    expect(screen.getByText("Fundstelle unbekannt – Seite 1 anzeigen")).toBeInTheDocument();
    expect(loadPage).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Fundstelle unbekannt/ }));
    expect(onShowPage).toHaveBeenCalledWith(1);
  });

  it("meldet eine Seite, die nicht lädt", async () => {
    render(
      <EvidenceCrop
        title="Foto S. 2: 10,00 €"
        page={2}
        box={[0.1, 0.1, 0.2, 0.2]}
        loadPage={() => Promise.reject(new Error("weg"))}
        onShowPage={vi.fn()}
      />,
    );
    expect(await screen.findByText("Ausschnitt nicht geladen")).toBeInTheDocument();
  });
});
