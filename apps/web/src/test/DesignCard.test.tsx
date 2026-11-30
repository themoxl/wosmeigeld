/// <reference types="node" />
// Liest Dateien des Web-Pakets (index.html, Designkasten-Kopien) - daher Node-Typen.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DesignCard } from "../components/DesignCard";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const run = (rel: string) => new Function(readFileSync(path.join(WEB, rel), "utf8"))();

describe("DesignCard", () => {
  afterEach(() => {
    window.localStorage.clear();
    delete window.Designkasten;
    delete window.Designwahl;
  });

  it("meldet laut, wenn der Designkasten fehlt", () => {
    render(<DesignCard />);
    expect(screen.getByText(/Designwahl ist nicht geladen/)).toBeInTheDocument();
  });

  it("bleibt stehen, wenn der Kasten geladen, aber nicht gestartet ist", () => {
    // So sah es nach einem Update mit einer alten designs.js im Browser aus:
    // start() in index.html warf, weil die alte Datei ein neues Design nicht
    // kannte - jeder Griff ins Designfenster warf danach ebenfalls, und die
    // ganze Seite wurde weiss.
    run("public/designkasten/designs.js");
    run("public/designkasten/designwahl.js");
    render(<DesignCard />);
    expect(screen.getByText(/Designwahl ist nicht geladen/)).toBeInTheDocument();
    expect(screen.queryByTestId("design-list")).not.toBeInTheDocument();
  });

  describe("mit geladenem Designkasten", () => {
    beforeEach(() => {
      run("public/designkasten/designs.js");
      run("public/designkasten/designwahl.js");
      const html = readFileSync(path.join(WEB, "index.html"), "utf8");
      new Function(/<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "")();
    });

    it("zeigt alle Designs, das aktive mit Haken, und schaltet per Klick um", async () => {
      const user = userEvent.setup();
      render(<DesignCard />);
      const items = screen.getAllByRole("menuitemradio");
      expect(items).toHaveLength(window.Designkasten!.designs().length);
      const haushaltsbuch = screen.getByRole("menuitemradio", { name: /Haushaltsbuch/ });
      expect(haushaltsbuch).toHaveAttribute("aria-checked", "true");
      expect(haushaltsbuch).toHaveTextContent("Standard");

      await user.click(screen.getByRole("menuitemradio", { name: /Dämmerung/ }));

      expect(document.documentElement.dataset.design).toBe("daemmerung");
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(screen.getByRole("menuitemradio", { name: /Dämmerung/ })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(window.localStorage.getItem("finanzplaner:web:design")).toBe("daemmerung");
    });

    it("zeigt die Motive bei Hover und mit der Tastatur, bevor die Wahl übernommen wird", async () => {
      const user = userEvent.setup();
      const { container } = render(<DesignCard />);
      const preview = container.querySelector(".dk-vorschau img");
      const astralnebel = screen.getByRole("menuitemradio", { name: /Astralnebel/ });

      await user.hover(astralnebel);
      expect(preview).toHaveAttribute("src", "/designkasten/theme-art/astralnebel.webp");
      expect(astralnebel).toHaveAttribute("aria-checked", "false");

      await user.tab();
      await user.keyboard("{End}");
      const nachtdschungel = screen.getByRole("menuitemradio", { name: /Nachtdschungel/ });
      expect(nachtdschungel).toHaveFocus();
      expect(preview).toHaveAttribute("src", "/designkasten/theme-art/nachtdschungel.webp");
      expect(document.documentElement.dataset.design).toBe("haushaltsbuch");
      expect(window.localStorage.getItem("finanzplaner:web:design")).toBeNull();

      await user.keyboard("{Enter}");
      expect(nachtdschungel).toHaveAttribute("aria-checked", "true");
      expect(window.localStorage.getItem("finanzplaner:web:design")).toBe("nachtdschungel");
    });
  });
});
