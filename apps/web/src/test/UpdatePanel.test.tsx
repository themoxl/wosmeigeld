import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { UpdatePanel } from "../components/UpdatePanel";
import type { UpdateStatus } from "../lib/updateApi";

const getUpdateStatus = vi.fn<(token: string) => Promise<UpdateStatus>>();

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "token" }),
}));

vi.mock("../lib/updateApi", () => ({
  getUpdateStatus: (token: string) => getUpdateStatus(token),
}));

function renderPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <UpdatePanel />
    </QueryClientProvider>,
  );
}

describe("UpdatePanel", () => {
  it("zeigt ohne Update-Dienst nur die Version und den Hinweis", async () => {
    getUpdateStatus.mockResolvedValueOnce({ version: "0.2.0", dienst: false });
    renderPanel();
    expect(await screen.findByTestId("update-version")).toHaveTextContent("0.2.0");
    expect(screen.getByText(/Kein Update-Dienst eingerichtet/)).toBeInTheDocument();
    expect(screen.queryByTestId("update-zustand")).not.toBeInTheDocument();
  });

  it("zeigt ein verfuegbares Update samt Befehl und Verlauf", async () => {
    getUpdateStatus.mockResolvedValueOnce({
      version: "0.2.0",
      dienst: true,
      zustand: "verfuegbar",
      meldung: "Version 0.3.0 ist verfuegbar.",
      modus: "melden",
      geprueft_am: "2026-11-28T20:00:00+00:00",
      neueste: {
        version: "0.3.0",
        url: "https://example.org/releases/v0.3.0",
        veroeffentlicht_am: null,
        notizen: null,
      },
      lauf: null,
      verlauf: [
        {
          von: "0.1.0",
          nach: "0.2.0",
          beginn: "2026-11-20T03:00:00+00:00",
          ende: "2026-11-20T03:05:00+00:00",
          ergebnis: "erfolgreich",
          meldung: null,
        },
      ],
    });
    renderPanel();
    expect(await screen.findByTestId("update-zustand")).toHaveTextContent("Update verfügbar");
    expect(screen.getByRole("link", { name: "0.3.0" })).toHaveAttribute(
      "href",
      "https://example.org/releases/v0.3.0",
    );
    expect(screen.getByText(/wosmeigeld-update jetzt/)).toBeInTheDocument();
    expect(screen.getByText(/0\.1\.0 → 0\.2\.0, erfolgreich/)).toBeInTheDocument();
  });

  it("nennt ein angehaltenes Update", async () => {
    getUpdateStatus.mockResolvedValueOnce({
      version: "0.2.0",
      dienst: true,
      zustand: "wartet_auf_entscheidung",
      meldung: "Version 0.3.0 wuerde bestehende Daten umbauen.",
      modus: "automatisch",
      fenster: "03:00-05:00",
    });
    renderPanel();
    expect(await screen.findByTestId("update-zustand")).toHaveTextContent(
      "Wartet auf deine Entscheidung",
    );
    expect(screen.getByText("automatisch, nachts 03:00-05:00")).toBeInTheDocument();
  });

  it("bietet die Android-App zur laufenden Version an", async () => {
    getUpdateStatus.mockResolvedValueOnce({
      version: "0.3.0",
      dienst: true,
      zustand: "aktuell",
      android_app: {
        version: "0.3.0",
        url: "https://github.com/beispiel/wosmeigeld/releases/download/v0.3.0/finanzplaner-0.3.0.apk",
        groesse: 57_145_179,
        sha256: null,
      },
    });
    renderPanel();
    expect(await screen.findByTestId("update-android-app")).toHaveTextContent("(57 MB)");
    expect(screen.getByRole("link", { name: "Version 0.3.0 laden" })).toHaveAttribute(
      "href",
      "https://github.com/beispiel/wosmeigeld/releases/download/v0.3.0/finanzplaner-0.3.0.apk",
    );
  });

  it("zeigt ohne App am Release keinen Download", async () => {
    getUpdateStatus.mockResolvedValueOnce({
      version: "0.3.0",
      dienst: true,
      zustand: "aktuell",
      android_app: null,
    });
    renderPanel();
    expect(await screen.findByTestId("update-zustand")).toHaveTextContent("Aktuell");
    expect(screen.queryByTestId("update-android-app")).not.toBeInTheDocument();
  });
});
