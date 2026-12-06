/// <reference types="jest" />
import { Text } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { BankConnection, BankFetchRun, BankOverview } from "../../api/types";
import { BankFetchCard } from "../BankFetchCard";

// Bankabruf auf dem Importbildschirm. Eingerichtet wird nur in der
// Weboberflaeche - die App zeigt den Stand und stoesst einen Abruf an. Die
// Karte darf den Dateiimport darunter nie stoeren: ohne Daten rendert sie
// nichts.

jest.mock("../../hooks/useBank", () => ({
  useBankOverview: jest.fn(),
  useRequestBankFetch: jest.fn(),
  useCanRequestBankFetch: jest.fn(),
}));

// @expo/vector-icons laedt seine Schrift asynchron nach und ist in der reinen
// Node-Testumgebung nicht sinnvoll simulierbar.
jest.mock("@expo/vector-icons", () => ({
  Ionicons: () => null,
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bankHooks = require("../../hooks/useBank");

function makeRun(overrides: Partial<BankFetchRun> = {}): BankFetchRun {
  return {
    id: "run-1",
    connection_id: "conn-1",
    kind: "fetch",
    trigger: "manual",
    status: "completed",
    status_message: "Abruf abgeschlossen.",
    tan_challenge: null,
    to_review: 0,
    accounts: [],
    created_at: "2026-12-01T06:00:00Z",
    started_at: "2026-12-01T06:00:01Z",
    finished_at: "2026-12-01T06:00:30Z",
    is_active: false,
    ...overrides,
  };
}

function makeConnection(overrides: Partial<BankConnection> = {}): BankConnection {
  return {
    id: "conn-1",
    provider: "fints",
    label: "Sparkasse Giro",
    bank_code: "12345678",
    server_url: "https://banking.example/fints",
    login_name: "kunde",
    customer_id: null,
    pin_stored: true,
    status: "active",
    status_message: null,
    setup_step: "ready",
    tan_mechanism: "940",
    tan_mechanism_name: "pushTAN",
    tan_medium: null,
    tan_options: [],
    tan_media: [],
    schedule_enabled: true,
    schedule_time: "06:00",
    last_success_at: null,
    created_at: "2026-11-30T10:00:00Z",
    accounts: [],
    latest_run: null,
    ...overrides,
  };
}

function overview(overrides: Partial<BankOverview> = {}): BankOverview {
  return {
    available: true,
    unavailable_reason: null,
    fints_available: true,
    fints_unavailable_reason: null,
    connections: [],
    ...overrides,
  };
}

function textsOf(tree: ReactTestRenderer): string[] {
  return tree.root.findAllByType(Text).map((node) => {
    const children = node.props.children;
    if (typeof children === "string" || typeof children === "number") return String(children);
    if (Array.isArray(children)) {
      return children
        .map((child) =>
          typeof child === "string" || typeof child === "number" ? String(child) : "",
        )
        .join("");
    }
    return "";
  });
}

function findButtons(tree: ReactTestRenderer, label: string) {
  return tree.root
    .findAll((node) => node.props?.accessibilityRole === "button")
    .filter((button) =>
      button.findAllByType(Text).some((node) => String(node.props.children) === label),
    );
}

function findButton(tree: ReactTestRenderer, label: string) {
  const [button] = findButtons(tree, label);
  if (!button) throw new Error(`Keine Schaltflaeche "${label}" gefunden.`);
  return button;
}

let renderedTrees: ReactTestRenderer[] = [];

function renderCard(props: { onReview?: (id: string) => void } = {}): ReactTestRenderer {
  let tree: ReactTestRenderer;
  act(() => {
    tree = create(<BankFetchCard {...props} />);
  });
  renderedTrees.push(tree!);
  return tree!;
}

let mutate: jest.Mock;

describe("BankFetchCard", () => {
  beforeEach(() => {
    mutate = jest.fn();
    bankHooks.useRequestBankFetch.mockReturnValue({
      mutate,
      isPending: false,
      isError: false,
      error: null,
      variables: undefined,
    });
    bankHooks.useCanRequestBankFetch.mockReturnValue(true);
    bankHooks.useBankOverview.mockReturnValue({ data: undefined, isError: false });
  });

  afterEach(() => {
    for (const tree of renderedTrees) {
      act(() => {
        tree.unmount();
      });
    }
    renderedTrees = [];
    jest.resetAllMocks();
  });

  it("rendert nichts, wenn der Server keinen Bankabruf anbietet", () => {
    bankHooks.useBankOverview.mockReturnValue({
      data: overview({ available: false, unavailable_reason: "Keine Produkt-ID" }),
      isError: false,
    });
    expect(renderCard().toJSON()).toBeNull();
  });

  it("rendert nichts beim Laden oder bei einem Fehler", () => {
    expect(renderCard().toJSON()).toBeNull();

    bankHooks.useBankOverview.mockReturnValue({ data: undefined, isError: true });
    expect(renderCard().toJSON()).toBeNull();
  });

  it("verweist ohne Verbindung auf die Einrichtung in der Web-App", () => {
    bankHooks.useBankOverview.mockReturnValue({ data: overview(), isError: false });

    const texte = textsOf(renderCard());
    expect(texte.some((t) => t.includes("Einstellungen › Bankverbindungen einrichten"))).toBe(true);
    expect(texte).not.toContain("Bankabruf");
  });

  it("stoesst mit „Jetzt abrufen“ den Abruf fuer genau diese Verbindung an", () => {
    bankHooks.useBankOverview.mockReturnValue({
      data: overview({ connections: [makeConnection({ latest_run: makeRun() })] }),
      isError: false,
    });

    const tree = renderCard();
    const texte = textsOf(tree);
    expect(texte).toContain("Sparkasse Giro");
    expect(texte).toContain("Abruf abgeschlossen.");

    act(() => {
      findButton(tree, "Jetzt abrufen").props.onPress();
    });
    expect(mutate).toHaveBeenCalledWith("conn-1");
  });

  it("zeigt „Noch kein Abruf“ und keinen Knopf, solange die Einrichtung laeuft", () => {
    bankHooks.useBankOverview.mockReturnValue({
      data: overview({ connections: [makeConnection({ setup_step: "map_accounts" })] }),
      isError: false,
    });

    const tree = renderCard();
    expect(textsOf(tree)).toContain("Noch kein Abruf");
    expect(findButtons(tree, "Jetzt abrufen")).toHaveLength(0);
  });

  it("zeigt Lesern keinen Abrufknopf", () => {
    bankHooks.useCanRequestBankFetch.mockReturnValue(false);
    bankHooks.useBankOverview.mockReturnValue({
      data: overview({ connections: [makeConnection()] }),
      isError: false,
    });

    expect(findButtons(renderCard(), "Jetzt abrufen")).toHaveLength(0);
  });

  it("bittet bei wartender TAN um Freigabe und zeigt die Aufforderung der Bank", () => {
    bankHooks.useBankOverview.mockReturnValue({
      data: overview({
        connections: [
          makeConnection({
            latest_run: makeRun({
              status: "awaiting_tan",
              status_message: "Wartet auf Freigabe.",
              tan_challenge: "Bitte bestätigen Sie den Abruf in Ihrer S-pushTAN-App.",
              is_active: true,
              finished_at: null,
            }),
          }),
        ],
      }),
      isError: false,
    });

    const tree = renderCard();
    const texte = textsOf(tree);
    expect(texte).toContain("Bitte in der Banking-App freigeben");
    expect(texte).toContain("Bitte bestätigen Sie den Abruf in Ihrer S-pushTAN-App.");
    expect(findButton(tree, "Jetzt abrufen").props.accessibilityState.disabled).toBe(true);
  });

  it("nennt nach dem Abruf die zu pruefenden Buchungen und oeffnet den Import", () => {
    const onReview = jest.fn();
    bankHooks.useBankOverview.mockReturnValue({
      data: overview({
        connections: [
          makeConnection({
            latest_run: makeRun({
              to_review: 3,
              accounts: [{ label: "Giro", import_run_id: "import-9", new: 2, transfers: 1 }],
            }),
          }),
        ],
      }),
      isError: false,
    });

    const tree = renderCard({ onReview });
    expect(textsOf(tree).some((t) => t.startsWith("3 Buchungen zum Prüfen"))).toBe(true);

    act(() => {
      findButton(tree, "Prüfen").props.onPress();
    });
    expect(onReview).toHaveBeenCalledWith("import-9");
  });

  it("zeigt die Meldung des Servers, wenn der Abruf abgelehnt wird", () => {
    bankHooks.useRequestBankFetch.mockReturnValue({
      mutate,
      isPending: false,
      isError: true,
      error: new Error("Für diese Verbindung läuft bereits ein Abruf."),
      variables: "conn-1",
    });
    bankHooks.useBankOverview.mockReturnValue({
      data: overview({ connections: [makeConnection()] }),
      isError: false,
    });

    expect(textsOf(renderCard())).toContain("Für diese Verbindung läuft bereits ein Abruf.");
  });
});
