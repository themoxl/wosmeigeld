import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { HealthFolderTheaButton } from "../components/reimbursements/HealthFolderTheaButton";
import { TheaDraftContext } from "../components/thea/theaDraftContext";
import { safeTheaLink } from "../lib/assistantLinks";

describe("HealthFolderTheaButton", () => {
  it("prepares a question scoped to private folder metadata, without auto-sending", () => {
    const open = vi.fn();
    render(
      <TheaDraftContext.Provider value={open}>
        <HealthFolderTheaButton folderId="folder-1" folderName="Barmenia" />
      </TheaDraftContext.Provider>,
    );

    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Thea fragen" }));
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("folder_id: folder-1"));
    const question = open.mock.calls[0]?.[0];
    expect(question).toContain("reimbursement_folder_documents");
    expect(question).toContain("Barmenia");
    expect(question).toContain("Metadaten");
  });

  it("hides the action outside the Thea context", () => {
    const { container } = render(<HealthFolderTheaButton folderId="f1" folderName="Barmenia" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("recognizes private folder citations without treating them as general documents", () => {
    expect(safeTheaLink({ label: "Barmenia", path: "/erstattungen?folder_id=f1" })).toEqual({
      label: "Barmenia",
      path: "/erstattungen?folder_id=f1",
      kind: "Privater Ordner",
    });
  });
});
