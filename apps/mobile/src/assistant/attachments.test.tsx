/// <reference types="jest" />
import * as DocumentPicker from "expo-document-picker";
import { Text as MockRNText, Text } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { uploadDocument } from "../api/documents";
import { MessageAttachments } from "./Attachments";
import { MAX_ATTACHMENTS, useAttachments } from "./useAttachments";

const mockInvalidate = jest.fn();

jest.mock("@expo/vector-icons", () => ({
  Ionicons: (props: { name: string }) => <MockRNText>{props.name}</MockRNText>,
}));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidate }),
}));
jest.mock("expo-document-picker", () => ({ getDocumentAsync: jest.fn() }));
jest.mock("../hooks/useHouseholdDocuments", () => ({
  documentQueryPrefix: (scope: { userId: string; householdId: string }) => [
    "household-documents",
    scope.userId,
    scope.householdId,
  ],
}));
jest.mock("../api/documents", () => ({
  ...jest.requireActual("../api/documents"),
  uploadDocument: jest.fn(),
}));

const scope = { accessToken: "token", householdId: "household-1", userId: "user-1" };
const pickMock = DocumentPicker.getDocumentAsync as jest.Mock;
const uploadMock = uploadDocument as jest.Mock;

type Model = ReturnType<typeof useAttachments>;

function pdf(name: string) {
  return { name, uri: `content://files/${name}`, mimeType: "application/pdf", size: 10 };
}

async function renderHook(): Promise<{ current: () => Model; tree: ReactTestRenderer }> {
  let model!: Model;
  function Harness() {
    model = useAttachments(scope);
    return null;
  }
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness />);
  });
  return { current: () => model, tree };
}

beforeEach(() => {
  pickMock.mockReset();
  uploadMock.mockReset();
  mockInvalidate.mockReset();
});

describe("Anhänge an Thea", () => {
  it("lädt gewählte Dateien über den Dokument-Upload hoch und liefert ihre IDs", async () => {
    pickMock.mockResolvedValue({
      canceled: false,
      assets: [
        pdf("Vertrag.pdf"),
        { name: "notiz.txt", uri: "content://notiz", mimeType: "text/plain" },
      ],
    });
    uploadMock.mockResolvedValue({
      document: { id: "doc-1", title: "Vertrag" },
      duplicate: true,
      duplicates: [],
    });
    const hook = await renderHook();
    await act(async () => {
      await hook.current().pick();
    });
    expect(pickMock).toHaveBeenCalledWith(
      expect.objectContaining({ multiple: true, copyToCacheDirectory: false, base64: false }),
    );
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(uploadMock).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ name: "Vertrag.pdf" }),
    );
    expect(hook.current().notice).toBe("Nur PDF, JPEG und PNG lassen sich anhängen.");
    expect(hook.current().items[0]).toMatchObject({
      state: "done",
      documentId: "doc-1",
      title: "Vertrag",
      duplicate: true,
    });
    expect(hook.current().documentIds).toEqual(["doc-1"]);
    expect(hook.current().uploading).toBe(false);
    expect(mockInvalidate).toHaveBeenCalledWith({
      queryKey: ["household-documents", "user-1", "household-1"],
    });
    act(() => hook.current().clear());
    expect(hook.current().items).toEqual([]);
  });

  it(`hängt höchstens ${MAX_ATTACHMENTS} Dateien an`, async () => {
    pickMock.mockResolvedValue({
      canceled: false,
      assets: Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, index) => pdf(`Brief ${index}.pdf`)),
    });
    uploadMock.mockImplementation((_scope, file: { name: string }) =>
      Promise.resolve({ document: { id: file.name, title: file.name }, duplicate: false }),
    );
    const hook = await renderHook();
    await act(async () => {
      await hook.current().pick();
    });
    expect(uploadMock).toHaveBeenCalledTimes(MAX_ATTACHMENTS);
    expect(hook.current().notice).toBe(`Höchstens ${MAX_ATTACHMENTS} Dateien je Frage.`);
    expect(hook.current().full).toBe(true);
    await act(async () => {
      await hook.current().pick();
    });
    expect(pickMock).toHaveBeenCalledTimes(1);
  });

  it("meldet einen gescheiterten Upload und lässt den Anhang entfernen", async () => {
    pickMock.mockResolvedValue({ canceled: false, assets: [pdf("Leer.pdf")] });
    uploadMock.mockRejectedValue(new Error("Die Datei ist zu groß."));
    const hook = await renderHook();
    await act(async () => {
      await hook.current().pick();
    });
    expect(hook.current().items[0]).toMatchObject({
      state: "failed",
      error: "Die Datei ist zu groß.",
    });
    expect(hook.current().documentIds).toEqual([]);
    act(() => hook.current().remove(hook.current().items[0]!.key));
    expect(hook.current().items).toEqual([]);
  });

  it("tut nichts, wenn die Auswahl abgebrochen wird", async () => {
    pickMock.mockResolvedValue({ canceled: true, assets: null });
    const hook = await renderHook();
    await act(async () => {
      await hook.current().pick();
    });
    expect(uploadMock).not.toHaveBeenCalled();
    expect(hook.current().items).toEqual([]);
    expect(hook.current().picking).toBe(false);
  });

  it("zeigt Anhänge im Verlauf als Chips, die das Dokument öffnen", async () => {
    const onOpen = jest.fn();
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <MessageAttachments
          onOpen={onOpen}
          attachments={[
            {
              document_id: "doc-1",
              available: true,
              title: "Stromvertrag",
              status: "processing",
              page_count: 2,
            },
            {
              document_id: "doc-2",
              available: false,
              title: null,
              status: null,
              page_count: null,
            },
          ]}
        />,
      );
    });
    const texts = tree.root.findAllByType(Text).map((node) => node.props.children);
    expect(texts).toEqual(
      expect.arrayContaining(["Stromvertrag", "wird gelesen", "Dokument nicht mehr vorhanden"]),
    );
    const labels = new Set(
      tree.root
        .findAll((node) => node.props.accessibilityRole === "link")
        .map((node) => node.props.accessibilityLabel),
    );
    // Nur das vorhandene Dokument ist ein Verweis.
    expect([...labels]).toEqual(["Dokument öffnen: Stromvertrag"]);
    const link = tree.root.find(
      (node) => node.props.accessibilityRole === "link" && typeof node.props.onPress === "function",
    );
    act(() => link.props.onPress());
    expect(onOpen).toHaveBeenCalledWith("doc-1");
  });
});
