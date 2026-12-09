/// <reference types="jest" />
import { Text } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type {
  Account,
  BankAccountLink,
  BankConnection,
  BankFetchRun,
  BankOverview,
} from "../../api/types";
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

// Die Kontenliste der App liefert nur die Namen zu den abgerufenen Bankkonten.
jest.mock("../../hooks/useAccounts", () => ({
  useAccounts: jest.fn(),
}));

// @expo/vector-icons laedt seine Schrift asynchron nach und ist in der reinen
// Node-Testumgebung nicht sinnvoll simulierbar.
jest.mock("@expo/vector-icons", () => ({
  Ionicons: () => null,
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bankHooks = require("../../hooks/useBank");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const accountHooks = require("../../hooks/useAccounts");

const ACCOUNTS = [
  { id: "account-giro", name: "Girokonto" },
  { id: "account-karte", name: "Kreditkarte" },
  { id: "account-tagesgeld", name: "Tagesgeld" },
] as unknown as Account[];

function makeLink(overrides: Partial<BankAccountLink> = {}): BankAccountLink {
  return {
    id: "link-giro",
    label: "Girokonto",
    iban_masked: "DE•• •••• 1234",
    account_id: "account-giro",
    fetch_enabled: true,
    fetched_until: null,
    last_fetch_at: null,
    open_import_run_id: null,
    source_updated_at: null,
    source_warning: null,
    mapping_profile_id: null,
    ...overrides,
  };
}

// Drei Bankkonten, die ein Abruf mitnimmt ...
const GIRO = makeLink({ fetched_until: "2026-12-05" });
const KARTE = makeLink({
  id: "link-karte",
  label: "Kartenkonto",
  iban_masked: null,
  account_id: "account-karte",
});
const TAGESGELD = makeLink({
  id: "link-tagesgeld",
  label: "Tagesgeld",
  iban_masked: "DE•• •••• 5678",
  account_id: "account-tagesgeld",
});
// ... und zwei, die aussen vor bleiben: keinem Konto zugeordnet bzw. ohne Haken.
const NICHT_ZUGEORDNET = makeLink({
  id: "link-depot",
  label: "Depot",
  iban_masked: null,
  account_id: null,
});
const OHNE_HAKEN = makeLink({
  id: "link-sparbuch",
  label: "Sparbuch",
  iban_masked: null,
  account_id: "account-sparbuch",
  fetch_enabled: false,
});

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

function findCheckboxes(tree: ReactTestRenderer) {
  return tree.root.findAll((node) => node.props?.accessibilityRole === "checkbox");
}

/**
 * Beschriftungen der Haken in Listenreihenfolge. Ueber die Beschriftung statt
 * ueber die Knotenzahl: ein Pressable steht mehrfach im Baum (Komponente und
 * Host-View tragen dieselbe Rolle).
 */
function checkboxLabels(tree: ReactTestRenderer): string[] {
  return [...new Set(findCheckboxes(tree).map((node) => String(node.props.accessibilityLabel)))];
}

function findCheckbox(tree: ReactTestRenderer, label: string) {
  const [checkbox] = findCheckboxes(tree).filter((node) => node.props.accessibilityLabel === label);
  if (!checkbox) throw new Error(`Kein Haken "${label}" gefunden.`);
  return checkbox;
}

function toggle(tree: ReactTestRenderer, label: string): void {
  act(() => {
    findCheckbox(tree, label).props.onPress();
  });
}

function press(tree: ReactTestRenderer, label: string): void {
  act(() => {
    findButton(tree, label).props.onPress();
  });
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

/** Eine Verbindung als Antwort der Uebersicht hinterlegen. */
function showConnection(overrides: Partial<BankConnection> = {}): void {
  bankHooks.useBankOverview.mockReturnValue({
    data: overview({ connections: [makeConnection(overrides)] }),
    isError: false,
  });
}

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
    accountHooks.useAccounts.mockReturnValue({ data: ACCOUNTS });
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

    press(tree, "Jetzt abrufen");
    expect(mutate.mock.calls).toStrictEqual([[{ connectionId: "conn-1" }]]);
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
            accounts: [makeLink({ open_import_run_id: "import-9" })],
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

  it("bietet nach einem Abruf einzelner Konten weiter die Pruefung der uebrigen an", () => {
    // Der letzte Abruf holte nur das Girokonto und fand nichts; die offenen
    // Importe der beiden anderen Konten haengen nicht an diesem Abruf.
    const onReview = jest.fn();
    showConnection({
      accounts: [
        GIRO,
        { ...KARTE, open_import_run_id: "import-karte" },
        { ...TAGESGELD, open_import_run_id: "import-tagesgeld" },
      ],
      latest_run: makeRun({
        status_message: "Keine neuen Buchungen.",
        account_link_ids: [GIRO.id],
      }),
    });

    const tree = renderCard({ onReview });
    expect(textsOf(tree)).toContain("Abgerufen wurde nur: Girokonto");
    expect(findButtons(tree, "Prüfen")).toHaveLength(0);
    press(tree, "Tagesgeld prüfen");
    expect(onReview).toHaveBeenCalledWith("import-tagesgeld");
    expect(findButton(tree, "Kreditkarte prüfen")).toBeTruthy();
  });

  it("nennt nach einem gescheiterten Abruf einzelner Konten keine abgerufenen Konten", () => {
    showConnection({
      accounts: [GIRO, KARTE, TAGESGELD],
      latest_run: makeRun({
        status: "failed",
        status_message: "Die Freigabe kam nicht rechtzeitig.",
        account_link_ids: [GIRO.id],
      }),
    });

    const texts = textsOf(renderCard());
    expect(texts).toContain("Die Freigabe kam nicht rechtzeitig.");
    expect(texts.some((t) => t.startsWith("Abgerufen wurde nur"))).toBe(false);
  });

  it("bietet waehrend eines Abrufs keine Pruefung an", () => {
    showConnection({
      accounts: [makeLink({ open_import_run_id: "import-9" })],
      latest_run: makeRun({ status: "running", is_active: true, finished_at: null }),
    });

    expect(findButtons(renderCard({ onReview: jest.fn() }), "Prüfen")).toHaveLength(0);
  });

  it("zeigt die Meldung des Servers, wenn der Abruf abgelehnt wird", () => {
    bankHooks.useRequestBankFetch.mockReturnValue({
      mutate,
      isPending: false,
      isError: true,
      error: new Error("Für diese Verbindung läuft bereits ein Abruf."),
      variables: { connectionId: "conn-1", accountLinkIds: ["link-giro"] },
    });
    bankHooks.useBankOverview.mockReturnValue({
      data: overview({
        connections: [makeConnection(), makeConnection({ id: "conn-2", label: "Zweitbank" })],
      }),
      isError: false,
    });

    // Genau einmal: die Meldung gehoert zur angefragten Verbindung, nicht zu jeder.
    const meldungen = textsOf(renderCard()).filter(
      (t) => t === "Für diese Verbindung läuft bereits ein Abruf.",
    );
    expect(meldungen).toHaveLength(1);
  });

  describe("Konten eines Abrufs", () => {
    it("nennt die Konten, die abgerufen werden, und zaehlt die uebrigen", () => {
      showConnection({ accounts: [GIRO, KARTE, NICHT_ZUGEORDNET, TAGESGELD, OHNE_HAKEN] });

      const tree = renderCard();
      const texte = textsOf(tree);
      expect(texte).toContain("Konten für diesen Abruf");
      expect(checkboxLabels(tree)).toEqual(["Girokonto", "Kreditkarte", "Tagesgeld"]);
      // Die Bezeichnung der Bank steht nur da, wo sie vom Kontonamen abweicht.
      expect(texte).toContain("DE•• •••• 1234 · abgerufen bis 05.12.2026");
      expect(texte).toContain("Kartenkonto");
      expect(texte).toContain("DE•• •••• 5678");
      expect(texte).not.toContain("Depot");
      expect(texte).not.toContain("Sparbuch");
      expect(texte).toContain(
        "2 weitere Konten dieser Verbindung werden nicht abgerufen – zuordnen geht in der " +
          "Web-App unter Einstellungen › Bankverbindungen.",
      );
      expect(texte).toContain("Täglich um 06:00 Uhr werden automatisch alle 3 Konten abgerufen.");
    });

    it("ruft mit allen Haken die ganze Verbindung ab, ohne Konten zu nennen", () => {
      showConnection({ accounts: [GIRO, KARTE, TAGESGELD] });

      const tree = renderCard();
      press(tree, "Alle 3 Konten abrufen");

      // Ohne Liste: "alle" meint, was beim Start des Laufs eingerichtet ist.
      expect(mutate.mock.calls).toStrictEqual([[{ connectionId: "conn-1" }]]);
    });

    it("ruft nach dem Abwaehlen nur die verbliebenen Konten ab", () => {
      showConnection({ accounts: [GIRO, KARTE, TAGESGELD] });

      const tree = renderCard();
      toggle(tree, "Kreditkarte");
      expect(findCheckbox(tree, "Kreditkarte").props.accessibilityState.checked).toBe(false);
      expect(findCheckbox(tree, "Girokonto").props.accessibilityState.checked).toBe(true);

      press(tree, "2 von 3 Konten abrufen");
      expect(mutate.mock.calls).toStrictEqual([
        [{ connectionId: "conn-1", accountLinkIds: ["link-giro", "link-tagesgeld"] }],
      ]);
    });

    it("nennt auch ein einziges verbliebenes Konto als Teil der Verbindung", () => {
      showConnection({ accounts: [GIRO, KARTE, TAGESGELD] });

      const tree = renderCard();
      toggle(tree, "Girokonto");
      toggle(tree, "Kreditkarte");

      press(tree, "1 von 3 Konten abrufen");
      expect(mutate.mock.calls).toStrictEqual([
        [{ connectionId: "conn-1", accountLinkIds: ["link-tagesgeld"] }],
      ]);
    });

    it("sperrt den Abruf, solange kein Konto gewaehlt ist", () => {
      showConnection({ accounts: [GIRO, KARTE, TAGESGELD] });

      const tree = renderCard();
      toggle(tree, "Girokonto");
      toggle(tree, "Kreditkarte");
      toggle(tree, "Tagesgeld");

      expect(findButton(tree, "Kein Konto gewählt").props.accessibilityState.disabled).toBe(true);
      // Eine leere Auswahl darf auch am gesperrten Knopf vorbei nie "alle" heissen.
      press(tree, "Kein Konto gewählt");
      expect(mutate).not.toHaveBeenCalled();

      toggle(tree, "Tagesgeld");
      expect(findButton(tree, "1 von 3 Konten abrufen").props.accessibilityState.disabled).toBe(
        false,
      );
    });

    it("zeigt ein einzelnes Konto ohne Haken und bleibt bei „Jetzt abrufen“", () => {
      showConnection({ accounts: [GIRO, NICHT_ZUGEORDNET] });

      const tree = renderCard();
      const texte = textsOf(tree);
      expect(texte).toContain("Wird abgerufen");
      expect(texte).toContain("Girokonto");
      expect(findCheckboxes(tree)).toHaveLength(0);
      expect(texte).toContain(
        "1 weiteres Konto dieser Verbindung wird nicht abgerufen – zuordnen geht in der " +
          "Web-App unter Einstellungen › Bankverbindungen.",
      );
      expect(texte).toContain("Täglich um 06:00 Uhr wird dieses Konto automatisch abgerufen.");

      press(tree, "Jetzt abrufen");
      expect(mutate.mock.calls).toStrictEqual([[{ connectionId: "conn-1" }]]);
    });

    it("zeigt Lesern die Konten, aber weder Haken noch Knopf", () => {
      bankHooks.useCanRequestBankFetch.mockReturnValue(false);
      showConnection({ accounts: [GIRO, KARTE, TAGESGELD] });

      const tree = renderCard();
      const texte = textsOf(tree);
      expect(texte).toContain("Wird abgerufen");
      expect(texte).toEqual(expect.arrayContaining(["Girokonto", "Kreditkarte", "Tagesgeld"]));
      expect(findCheckboxes(tree)).toHaveLength(0);
      expect(tree.root.findAll((node) => node.props?.accessibilityRole === "button")).toHaveLength(
        0,
      );
    });

    it("behaelt die Auswahl ueber das Nachladen und nimmt ein neues Konto von selbst dazu", () => {
      showConnection({ accounts: [GIRO, KARTE] });

      const tree = renderCard();
      toggle(tree, "Kreditkarte");

      // Naechste Antwort der Uebersicht: neue Objekte und ein Konto mehr.
      showConnection({ accounts: [{ ...GIRO }, { ...KARTE }, TAGESGELD] });
      act(() => {
        tree.update(<BankFetchCard />);
      });

      expect(findCheckbox(tree, "Kreditkarte").props.accessibilityState.checked).toBe(false);
      expect(findCheckbox(tree, "Tagesgeld").props.accessibilityState.checked).toBe(true);
      press(tree, "2 von 3 Konten abrufen");
      expect(mutate.mock.calls).toStrictEqual([
        [{ connectionId: "conn-1", accountLinkIds: ["link-giro", "link-tagesgeld"] }],
      ]);
    });

    it("sperrt die Haken, solange ein Abruf laeuft", () => {
      showConnection({
        accounts: [GIRO, KARTE],
        latest_run: makeRun({ status: "running", is_active: true, finished_at: null }),
      });

      const checkbox = findCheckbox(renderCard(), "Girokonto");
      expect(checkbox.props.disabled).toBe(true);
      expect(checkbox.props.accessibilityState).toEqual({ checked: true, disabled: true });
    });

    it("sperrt die Haken, solange die Anfrage unterwegs ist", () => {
      bankHooks.useRequestBankFetch.mockReturnValue({
        mutate,
        isPending: true,
        isError: false,
        error: null,
        variables: { connectionId: "conn-1" },
      });
      showConnection({ accounts: [GIRO, KARTE] });

      expect(findCheckbox(renderCard(), "Girokonto").props.accessibilityState.disabled).toBe(true);
    });

    it("nimmt die Bezeichnung der Bank, solange die Konten der App fehlen", () => {
      accountHooks.useAccounts.mockReturnValue({ data: undefined });
      showConnection({
        accounts: [
          KARTE,
          makeLink({
            id: "link-namenlos",
            label: "  ",
            iban_masked: null,
            account_id: "account-x",
          }),
        ],
      });

      const tree = renderCard();
      expect(checkboxLabels(tree)).toEqual(["Kartenkonto", "Konto"]);
      // Als Hauptzeile schon genannt - nicht noch einmal in der Nebenzeile.
      expect(textsOf(tree).filter((t) => t.includes("Kartenkonto"))).toEqual(["Kartenkonto"]);
    });

    it("zeigt den Hinweis der Quelle zu einem Konto", () => {
      showConnection({
        accounts: [makeLink({ source_warning: "Der Stand der Quelle ist zwei Tage alt." })],
      });

      expect(textsOf(renderCard())).toContain("Der Stand der Quelle ist zwei Tage alt.");
    });

    it("kuendigt ohne Zeitplan keinen taeglichen Abruf an", () => {
      showConnection({ accounts: [GIRO, KARTE], schedule_enabled: false });

      expect(textsOf(renderCard()).some((t) => t.startsWith("Täglich um"))).toBe(false);
    });

    it("listet keine Konten, solange die Verbindung nicht abrufbereit ist", () => {
      showConnection({ setup_step: "blocked", accounts: [GIRO, KARTE] });

      const tree = renderCard();
      expect(textsOf(tree)).not.toContain("Girokonto");
      expect(findCheckboxes(tree)).toHaveLength(0);
    });
  });
});
