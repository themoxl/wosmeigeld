/// <reference types="jest" />
import * as DocumentPicker from "expo-document-picker";
import { Text as MockRNText, Text } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import DokumenteScreen from "../../../app/(tabs)/dokumente";
import LegacyDocumentsRoute from "../../../app/mehr/dokumente";
import DokumentDetailScreen from "../../../app/mehr/dokument/[id]";
import { uploadDocument } from "../../api/documents";
import { useConnectivity } from "../../hooks/useConnectivity";
import {
  useDocumentCollections,
  useDocumentDetail,
  useDocumentExtraction,
  useDocumentList,
  useDocumentPageImage,
  useDocumentPageText,
  useHouseholdDocumentContext,
} from "../../hooks/useHouseholdDocuments";
import { PrimaryButton } from "../PrimaryButton";
import { DataRow } from "../ui";

const mockPush = jest.fn();
const mockInvalidate = jest.fn();
let mockSearchParams: Record<string, string> = { id: "document-1", page: "2" };

jest.mock("expo-router", () => ({
  Redirect: (props: { href: string }) => <MockRNText>{props.href}</MockRNText>,
  Stack: {
    Screen: (props: { options?: { title?: string } }) => (
      <MockRNText>{props.options?.title}</MockRNText>
    ),
  },
  useRouter: () => ({ push: mockPush }),
  useLocalSearchParams: () => mockSearchParams,
}));
jest.mock("@expo/vector-icons", () => ({
  Ionicons: (props: { name: string }) => <MockRNText>{props.name}</MockRNText>,
}));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidate }),
  useMutation: () => ({ mutate: jest.fn(), isPending: false, error: null }),
}));
jest.mock("expo-document-picker", () => ({ getDocumentAsync: jest.fn() }));
jest.mock("../../hooks/useConnectivity", () => ({ useConnectivity: jest.fn() }));
jest.mock("../../hooks/useHouseholdDocuments", () => ({
  documentQueryPrefix: () => ["household-documents", "user", "household"],
  useDocumentCollections: jest.fn(),
  useDocumentDetail: jest.fn(),
  useDocumentExtraction: jest.fn(),
  useDocumentList: jest.fn(),
  useDocumentPageImage: jest.fn(),
  useDocumentPageText: jest.fn(),
  useHouseholdDocumentContext: jest.fn(),
}));
jest.mock("../../api/documents", () => ({
  ...jest.requireActual("../../api/documents"),
  uploadDocument: jest.fn(),
  addDocumentToCollection: jest.fn(),
}));

const doc = {
  id: "document-1",
  title: "Mietvertrag",
  original_filename: "miete.pdf",
  status: "ready",
  doc_type: "contract",
  document_date: "2026-11-01",
  created_at: "2026-11-01T08:00:00Z",
  page_count: 3,
  size_bytes: 1234,
  search_pages: [2],
  links: [
    {
      id: "link-1",
      entity_type: "contract",
      entity_label: "Wohnungsmiete",
      entity_id: "contract-1",
      role: null,
    },
  ],
};
const owner = {
  userId: "user",
  householdId: "household",
  accessToken: "token",
  enabled: true,
  canEdit: true,
};

function query(data: unknown) {
  return { data, isLoading: false, isError: false, isRefetching: false, refetch: jest.fn() };
}
let tree: ReactTestRenderer | undefined;
function render(screen: React.ReactElement) {
  act(() => {
    tree = create(screen);
  });
  return tree!;
}
function findButton(screen: ReactTestRenderer, label: string) {
  return screen.root.findAllByType(PrimaryButton).find((button) => button.props.label === label);
}
function texts(screen: ReactTestRenderer) {
  return screen.root
    .findAllByType(Text)
    .map((node) => node.props.children)
    .flat()
    .join(" ");
}

beforeEach(() => {
  jest.clearAllMocks();
  (useConnectivity as jest.Mock).mockReturnValue(true);
  (useHouseholdDocumentContext as jest.Mock).mockReturnValue(owner);
  (useDocumentCollections as jest.Mock).mockReturnValue(query([]));
  (useDocumentList as jest.Mock).mockReturnValue(query({ pages: [{ items: [doc], total: 1 }] }));
  (useDocumentDetail as jest.Mock).mockReturnValue(query(doc));
  (useDocumentExtraction as jest.Mock).mockReturnValue(query(null));
  (useDocumentPageImage as jest.Mock).mockReturnValue(query(undefined));
  (useDocumentPageText as jest.Mock).mockReturnValue(query({ text: "Text der zweiten Seite" }));
  (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValue({
    canceled: false,
    assets: [{ name: "beleg.pdf", uri: "file:///beleg.pdf", mimeType: "application/pdf" }],
  });
  (uploadDocument as jest.Mock).mockResolvedValue({
    document: { id: "uploaded" },
    duplicate: false,
  });
  mockSearchParams = { id: "document-1", page: "2" };
});
afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

describe("mobile Dokumente", () => {
  it("leitet den bisherigen Dokumentenpfad in den DMS-Tab um", () => {
    expect(texts(render(<LegacyDocumentsRoute />))).toContain("/dokumente");
  });

  it("wählt eine Datei und lädt erst nach ausdrücklichem Antippen hoch", async () => {
    const screen = render(<DokumenteScreen />);
    expect(findButton(screen, "Datei auswählen")).toBeDefined();
    await act(async () => {
      findButton(screen, "Datei auswählen")!.props.onPress();
    });
    expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledWith(
      expect.objectContaining({ copyToCacheDirectory: false, base64: false }),
    );
    expect(uploadDocument).not.toHaveBeenCalled();
    expect(findButton(screen, "Hochladen")).toBeDefined();
    await act(async () => {
      findButton(screen, "Hochladen")!.props.onPress();
    });
    expect(uploadDocument).toHaveBeenCalledWith(
      owner,
      expect.objectContaining({ name: "beleg.pdf" }),
      expect.anything(),
    );
    expect(findButton(screen, "Dokument öffnen")).toBeDefined();
    act(() => {
      findButton(screen, "Dokument öffnen")!.props.onPress();
    });
    expect(mockPush).toHaveBeenCalledWith({
      pathname: "/mehr/dokument/[id]",
      params: { id: "uploaded" },
    });
  });

  it("erlaubt einer lesenden Rolle keinen Upload", () => {
    (useHouseholdDocumentContext as jest.Mock).mockReturnValue({ ...owner, canEdit: false });
    const screen = render(<DokumenteScreen />);
    expect(findButton(screen, "Datei auswählen")).toBeUndefined();
    expect(texts(screen)).toContain("nur das Lesen");
  });

  it("zeigt offline keine Dokumente, selbst wenn im Arbeitsspeicher noch Daten liegen", () => {
    (useConnectivity as jest.Mock).mockReturnValue(false);
    const screen = render(<DokumenteScreen />);
    expect(texts(screen)).toContain("Offline");
    expect(texts(screen)).not.toContain("Mietvertrag");
    expect(findButton(screen, "Datei auswählen")).toBeUndefined();
  });

  it("öffnet die autorisierte OCR-Seite und springt direkt zur verknüpften Vertragsansicht", () => {
    const screen = render(<DokumentDetailScreen />);
    expect(useDocumentPageText).toHaveBeenCalledWith(owner, "document-1", 2, true);
    expect(useDocumentPageImage).toHaveBeenCalledWith(owner, "document-1", 2, false);
    expect(texts(screen)).toContain("Text der zweiten Seite");
    const row = screen.root
      .findAllByType(DataRow)
      .find((item) => item.props.title === "Wohnungsmiete");
    act(() => row?.props.onPress?.());
    expect(mockPush).toHaveBeenCalledWith({
      pathname: "/vertrag/[id]",
      params: { id: "contract-1" },
    });
  });
});
