import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { AssistantComposer } from "../components/assistant/AssistantComposer";
import { TheaPromptButton } from "../components/thea/TheaPromptButton";
import { TheaDraftContext } from "../components/thea/theaDraftContext";

function DraftWorkspace({
  onSend,
}: {
  onSend: (text: string, documentIds: string[]) => Promise<void>;
}) {
  const [question, setQuestion] = useState<string | null>(null);
  return (
    <TheaDraftContext.Provider value={setQuestion}>
      <TheaPromptButton question="Prüfe das Szenario 1.">Plan prüfen</TheaPromptButton>
      <AssistantComposer
        busy={false}
        onSend={onSend}
        suggestedQuestion={question}
        onConsumeSuggestion={() => setQuestion(null)}
      />
    </TheaDraftContext.Provider>
  );
}

describe("Kontextfragen an Thea", () => {
  it("füllt eine Frage vor, sendet aber erst nach ausdrücklichem Klick", async () => {
    const send = vi.fn(async (_text: string, _documentIds: string[]) => {});
    render(<DraftWorkspace onSend={send} />);
    await userEvent.click(screen.getByRole("button", { name: "Plan prüfen" }));
    expect(screen.getByLabelText("Frage an Thea")).toHaveValue("Prüfe das Szenario 1.");
    expect(send).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Senden" }));
    // Ohne Anhangsmodell: keine Bueroklammer, keine Dokumente.
    expect(screen.queryByRole("button", { name: "Datei anhängen" })).not.toBeInTheDocument();
    await waitFor(() => expect(send).toHaveBeenCalledWith("Prüfe das Szenario 1.", []));
    expect(screen.getByLabelText("Frage an Thea")).toHaveValue("");
  });

  it("überschreibt keinen bereits getippten Entwurf", async () => {
    const send = vi.fn(async (_text: string, _documentIds: string[]) => {});
    render(<DraftWorkspace onSend={send} />);
    await userEvent.type(screen.getByLabelText("Frage an Thea"), "Eigener Entwurf");
    await userEvent.click(screen.getByRole("button", { name: "Plan prüfen" }));
    expect(screen.getByLabelText("Frage an Thea")).toHaveValue("Eigener Entwurf");
    await userEvent.click(screen.getByRole("button", { name: "Entwurf ersetzen" }));
    expect(screen.getByLabelText("Frage an Thea")).toHaveValue("Prüfe das Szenario 1.");
    expect(send).not.toHaveBeenCalled();
  });
});
