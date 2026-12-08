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
  useCollectionsOfDocument,
  useDocumentCollections,
  useDocumentDetail,
  useDocumentExtraction,
  useDocumentList,
  useDocumentPageImage,
  useDocumentPageText,
  useHouseholdDocumentContext,
} from "../../hooks/useHouseholdDocuments";
import { DetailTheaLink } from "../DetailTheaLink";
import { OptionList } from "../OptionList";
import { PrimaryButton } from "../PrimaryButton";
import { Badge, DataRow } from "../ui";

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
  useCollectionsOfDocument: jest.fn(),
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
function badgeLabels(screen: ReactTestRenderer): string[] {
  return screen.root.findAllByType(Badge).map((badge) => badge.props.label);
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
  (useCollectionsOfDocument as jest.Mock).mockReturnValue(query([]));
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

  it("kennzeichnet Gesundheitsbelege und Vorschläge in der Liste", () => {
    (useDocumentList as jest.Mock).mockReturnValue(
      query({
        pages: [
          {
            items: [
              { ...doc, id: "health-1", health_person_id: "person-1", health_person_name: "Alex" },
              { ...doc, id: "health-2", health_suggested: true },
              doc,
            ],
            total: 3,
          },
        ],
      }),
    );
    const labels = badgeLabels(render(<DokumenteScreen />));
    expect(labels).toContain("Gesundheitsbeleg · Alex");
    expect(labels).toContain("Möglicher Gesundheitsbeleg");
    expect(labels.filter((label) => label.includes("Gesundheitsbeleg"))).toHaveLength(2);
  });

  it.each([
    ["allgemein", {}, 1],
    ["Vorschlag", { health_suggested: true }, 0],
    ["Gesundheitsbeleg", { health_person_id: "person-1" }, 0],
  ])("bietet Thea nur bei allgemeinen Dokumenten an (%s)", (_name, extra, count) => {
    (useDocumentDetail as jest.Mock).mockReturnValue(query({ ...doc, ...extra }));
    expect(render(<DokumentDetailScreen />).root.findAllByType(DetailTheaLink)).toHaveLength(count);
  });

  it("zeigt einen nur lesbaren Gesundheitsbeleg ohne Neuverarbeitung", () => {
    (useDocumentDetail as jest.Mock).mockReturnValue(
      query({
        ...doc,
        status: "failed",
        health_person_id: "person-1",
        health_person_name: null,
        reimbursement_document_id: "reimbursement-1",
        can_edit: false,
      }),
    );
    const screen = render(<DokumentDetailScreen />);
    expect(badgeLabels(screen)).toContain("Gesundheitsbeleg");
    expect(texts(screen)).toContain("Liegt in Erstattungen");
    expect(texts(screen)).toContain("Verarbeitung fehlgeschlagen");
    expect(findButton(screen, "Verarbeitung erneut starten")).toBeUndefined();
  });

  it("bietet die Neuverarbeitung an, wenn der Server nichts einschränkt", () => {
    (useDocumentDetail as jest.Mock).mockReturnValue(query({ ...doc, status: "failed" }));
    const screen = render(<DokumentDetailScreen />);
    expect(findButton(screen, "Verarbeitung erneut starten")).toBeDefined();
    expect(texts(screen)).not.toContain("Liegt in Erstattungen");
  });

  it("zeigt Akten als volle Pfade mit Kennzeichen und filtert samt Unterakten", () => {
    (useDocumentCollections as jest.Mock).mockReturnValue(
      query([
        akte("akte-zahn", "Zahnarzt", ["Gesundheit", "Testperson Beispiel"], {
          health_person_id: "person-1",
          health_person_name: "Testperson Beispiel",
          origin: "ai",
          document_count: 2,
          total_count: 2,
        }),
        akte("akte-auto", "Auto", [], { kind: "smart", document_count: 1, total_count: 1 }),
        akte("akte-person", "Testperson Beispiel", ["Gesundheit"], {
          health_person_id: "person-1",
          health_person_name: "Testperson Beispiel",
          document_count: 1,
          total_count: 3,
          child_count: 1,
        }),
        akte("akte-gesundheit", "Gesundheit", [], { document_count: 0, total_count: 3 }),
      ]),
    );
    const screen = render(<DokumenteScreen />);
    act(() => findButton(screen, "Alle Akten")!.props.onPress());
    const picker = screen.root.findByType(OptionList);
    const options = picker.props.options as {
      value: string;
      label: string;
      description?: string;
    }[];
    expect(options.map((option) => option.label)).toEqual([
      "Alle Dokumente",
      "Auto",
      "Gesundheit",
      "Gesundheit / Testperson Beispiel",
      "Gesundheit / Testperson Beispiel / Zahnarzt",
    ]);
    expect(options.map((option) => option.description)).toEqual([
      undefined,
      "1 Dokument · Intelligent",
      "3 Dokumente",
      "3 Dokumente · privat · Testperson Beispiel",
      "2 Dokumente · privat · Testperson Beispiel · KI",
    ]);

    act(() => picker.props.onChange("akte-person"));
    expect(useDocumentList).toHaveBeenLastCalledWith(
      owner,
      { query: "", collectionId: "akte-person" },
      true,
    );
    expect(findButton(screen, "Gesundheit / Testperson Beispiel")).toBeDefined();
  });

  it("zeigt im Dokument Akten-Pfade, Duplikat und KI-Titel", () => {
    (useDocumentDetail as jest.Mock).mockReturnValue(
      query({
        ...doc,
        title_source: "model",
        duplicate_of_id: "document-0",
        duplicate_of_title: "Police Musterkasse",
      }),
    );
    (useCollectionsOfDocument as jest.Mock).mockReturnValue(
      query([
        akte("akte-zahn", "Zahnarzt", ["Gesundheit", "Testperson Beispiel"], {
          health_person_id: "person-1",
          health_person_name: "Testperson Beispiel",
          origin: "ai",
        }),
        akte("akte-auto", "Auto", [], { kind: "smart" }),
      ]),
    );
    const screen = render(<DokumentDetailScreen />);
    expect(useCollectionsOfDocument).toHaveBeenCalledWith(owner, "document-1", true);
    expect(texts(screen)).toContain("Titel von der KI");
    expect(texts(screen)).toContain("Duplikat von „Police Musterkasse“");
    const rows = screen.root
      .findAllByType(DataRow)
      .filter((row) => row.props.avatarIcon === "folder-outline")
      .map((row) => [row.props.title, row.props.subtitle]);
    expect(rows).toEqual([
      ["Auto", "Intelligent"],
      ["Gesundheit / Testperson Beispiel / Zahnarzt", "privat · Testperson Beispiel · KI"],
    ]);
    act(() => findButton(screen, "Original öffnen")!.props.onPress());
    expect(mockPush).toHaveBeenCalledWith({
      pathname: "/mehr/dokument/[id]",
      params: { id: "document-0" },
    });
  });

  it("verlinkt kein unsichtbares Original und nennt keinen Dateinamen-Titel", () => {
    (useDocumentDetail as jest.Mock).mockReturnValue(
      query({
        ...doc,
        title_source: "file",
        duplicate_of_id: "document-0",
        duplicate_of_title: null,
      }),
    );
    const screen = render(<DokumentDetailScreen />);
    expect(texts(screen)).toContain("Duplikat eines Dokuments, das du nicht sehen kannst");
    expect(texts(screen)).not.toContain("Titel von");
    expect(texts(screen)).toContain("Liegt in keiner Akte.");
    expect(findButton(screen, "Original öffnen")).toBeUndefined();
  });
});

function akte(id: string, name: string, path: string[], extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    kind: "manual",
    document_count: 0,
    total_count: 0,
    child_count: 0,
    origin: "user",
    health_person_id: null,
    health_person_name: null,
    path: path.map((segment) => ({ id: `id-${segment}`, name: segment })),
    ...extra,
  };
}
