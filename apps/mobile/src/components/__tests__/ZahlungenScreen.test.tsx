/// <reference types="jest" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { Linking, Text as MockRNText, TextInput } from "react-native";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import {
  confirmOpenPaymentMatch,
  dismissOpenPayment,
  getOpenPayment,
  listOpenPaymentCandidates,
  listOpenPayments,
  markOpenPaymentPaid,
  rejectOpenPaymentMatch,
  reopenOpenPayment,
  requestPaperlessSync,
  reviewOpenPayment,
} from "../../api/openPayments";
import type { OpenPayment, OpenPaymentList } from "../../api/types";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import { copyToClipboard } from "../../utils/clipboard";
import { toIsoDate } from "../../utils/dates";
import { isHostElementOfType } from "../testUtils";
// Die Bildschirme liegen als Expo-Router-Routen unter app/; der Test bleibt
// bewusst ausserhalb von app/, damit expo-router ihn nicht als Route einsammelt.
import ZahlungenScreen from "../../../app/mehr/zahlungen";
import ZahlungDetailScreen from "../../../app/zahlung/[id]";

// Component-Tests fuer die offenen Zahlungen auf Mobile. Hooks und
// react-query laufen echt, nur die Datenschicht (../../api/openPayments) ist
// ersetzt - so prueft jeder Test den ganzen Weg vom Knopf bis zum Endpunkt.
//
// Was hier festgehalten wird: die Liste gliedert nach Dringlichkeit, jeder
// Buchungsvorschlag wird einzeln bestaetigt, der Haken geht ueber PUT review,
// Betrachter aendern nichts - und einen Sammelknopf "alle uebernehmen" gibt
// es nirgends (ausdrueckliche Vorgabe).

const mockPush = jest.fn();
let mockSearchParams: Record<string, string> = {};

jest.mock("expo-router", () => ({
  Stack: {
    Screen: (props: { options?: { title?: string } }) => (
      <MockRNText>{props.options?.title ?? ""}</MockRNText>
    ),
  },
  useRouter: () => ({ push: mockPush, back: jest.fn() }),
  useLocalSearchParams: () => mockSearchParams,
}));

// @expo/vector-icons laedt seine Schrift asynchron nach (siehe
// VersicherungenScreen.test.tsx); der Alias beginnt mit "mock", weil die
// Mock-Fabrik nur solche Namen von aussen sehen darf.
jest.mock("@expo/vector-icons", () => ({
  Ionicons: (props: { name: string }) => <MockRNText>{`icon:${props.name}`}</MockRNText>,
}));

jest.mock("../../auth/AuthProvider", () => ({ useAuth: jest.fn() }));
jest.mock("../../household/HouseholdProvider", () => ({ useHousehold: jest.fn() }));
jest.mock("../../utils/clipboard", () => ({ copyToClipboard: jest.fn(() => true) }));
jest.mock("../../api/openPayments", () => ({
  listOpenPayments: jest.fn(),
  getOpenPayment: jest.fn(),
  reviewOpenPayment: jest.fn(),
  markOpenPaymentPaid: jest.fn(),
  listOpenPaymentCandidates: jest.fn(),
  confirmOpenPaymentMatch: jest.fn(),
  rejectOpenPaymentMatch: jest.fn(),
  dismissOpenPayment: jest.fn(),
  reopenOpenPayment: jest.fn(),
  reconcileOpenPayments: jest.fn(),
  requestPaperlessSync: jest.fn(),
}));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockUseHousehold = useHousehold as jest.MockedFunction<typeof useHousehold>;
const mockList = listOpenPayments as jest.MockedFunction<typeof listOpenPayments>;
const mockGet = getOpenPayment as jest.MockedFunction<typeof getOpenPayment>;
const mockReview = reviewOpenPayment as jest.MockedFunction<typeof reviewOpenPayment>;
const mockPaid = markOpenPaymentPaid as jest.MockedFunction<typeof markOpenPaymentPaid>;
const mockCandidates = listOpenPaymentCandidates as jest.MockedFunction<
  typeof listOpenPaymentCandidates
>;
const mockConfirm = confirmOpenPaymentMatch as jest.MockedFunction<typeof confirmOpenPaymentMatch>;
const mockReject = rejectOpenPaymentMatch as jest.MockedFunction<typeof rejectOpenPaymentMatch>;
const mockDismiss = dismissOpenPayment as jest.MockedFunction<typeof dismissOpenPayment>;
const mockReopen = reopenOpenPayment as jest.MockedFunction<typeof reopenOpenPayment>;
const mockSync = requestPaperlessSync as jest.MockedFunction<typeof requestPaperlessSync>;
const mockCopy = copyToClipboard as jest.MockedFunction<typeof copyToClipboard>;

// ---------------------------------------------------------------------------
// Testdaten
// ---------------------------------------------------------------------------

const IBAN = "DE89370400440532013000";
const PAPERLESS_URL = "https://paperless.example/documents/12/details";

function makePayment(overrides: Partial<OpenPayment> = {}): OpenPayment {
  return {
    id: "p-overdue",
    source: "paperless",
    kind: "transfer",
    status: "open",
    due_state: "overdue",
    days_until_due: -5,
    is_reminder: true,
    reminder_of_id: null,
    title: "Jahresabrechnung Strom",
    creditor_name: "Stadtwerke",
    creditor_iban: IBAN,
    creditor_bic: "COBADEFFXXX",
    amount_minor: 8990,
    fee_minor: null,
    currency: "EUR",
    invoice_number: "RE-2026-114",
    invoice_date: "2026-11-20",
    due_date: "2026-12-05",
    payment_reference: "Kd 4711 RE-2026-114",
    evidence: {
      creditor_iban: "IBAN DE89 3704 0044 0532 0130 00",
      amount_minor: "Zu zahlen: 89,90 EUR",
    },
    warnings: ["due_date_computed"],
    reviewed_at: null,
    review_note: null,
    paid_on: null,
    paid_via: null,
    dismissed_reason: null,
    created_at: "2026-11-21T08:00:00Z",
    updated_at: "2026-11-21T08:00:00Z",
    paperless: {
      id: "doc-1",
      paperless_id: 12,
      title: "Stadtwerke Jahresabrechnung",
      correspondent: "Stadtwerke",
      document_type: "Rechnung",
      created_date: "2026-11-20",
      added_at: "2026-11-21T08:00:00Z",
      url: PAPERLESS_URL,
    },
    match: null,
    ...overrides,
  };
}

const OVERDUE = makePayment();
const DUE_SOON = makePayment({
  id: "p-soon",
  due_state: "due_soon",
  days_until_due: 3,
  is_reminder: false,
  title: "Rechnung Bad",
  creditor_name: "Handwerker Müller",
  creditor_iban: null,
  creditor_bic: null,
  amount_minor: 45000,
  due_date: "2026-12-13",
  payment_reference: null,
  invoice_number: null,
  evidence: {},
  warnings: [],
  paperless: null,
  match: {
    id: "m-1",
    transaction_id: "t-1",
    status: "suggested",
    source: "rule",
    score: 0.92,
    evidence: "Betrag und Name stimmen",
    booked_date: "2026-12-08",
    amount_minor: 45000,
    currency: "EUR",
    payee: "Müller GmbH",
    purpose: "Rechnung Bad",
    account_name: "Girokonto",
  },
});
const DEBIT = makePayment({
  id: "p-debit",
  kind: "direct_debit",
  due_state: "expected",
  days_until_due: 6,
  is_reminder: false,
  title: "Mobilfunk Dezember",
  creditor_name: "Telekom",
  amount_minor: 3995,
  warnings: [],
  paperless: null,
});
const NO_DUE = makePayment({
  id: "p-nodue",
  due_state: "no_due_date",
  days_until_due: null,
  due_date: null,
  is_reminder: false,
  title: "Kita-Beitrag",
  creditor_name: "Kita Sonnenschein",
  amount_minor: null,
  warnings: [],
  paperless: null,
});
const DONE = makePayment({
  id: "p-done",
  status: "paid",
  due_state: "done",
  is_reminder: false,
  title: "Kfz-Steuer",
  creditor_name: "Hauptzollamt",
  paid_on: "2026-12-01",
  paid_via: "manual",
  warnings: [],
  paperless: null,
});

function makeList(overrides: Partial<OpenPaymentList> = {}): OpenPaymentList {
  return {
    items: [OVERDUE, DUE_SOON, NO_DUE, DEBIT, DONE],
    summary: {
      open_count: 4,
      open_total_minor: 8990 + 45000 + 3995,
      overdue_count: 1,
      overdue_total_minor: 8990,
      due_soon_count: 1,
      due_soon_total_minor: 45000,
      expected_count: 1,
      expected_total_minor: 3995,
      unreviewed_count: 4,
      suggested_count: 1,
      without_amount_count: 1,
    },
    paperless: {
      connected: true,
      status: "active",
      status_message: null,
      sync_enabled: true,
      last_success_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      pending_count: 2,
      failed_count: 0,
      ai_note: null,
    },
    can_edit: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Helfer
// ---------------------------------------------------------------------------

let client: QueryClient;
let trees: ReactTestRenderer[] = [];

// Ein kleiner Server-Ersatz: die Aktionen aendern den Stand, und das Neuladen
// der Liste nach jeder Aktion liefert ihn - wie die echte API.
let server: OpenPaymentList;

function serve(list: OpenPaymentList): void {
  server = list;
}

function update(paymentId: string, patch: Partial<OpenPayment>): OpenPayment {
  server = {
    ...server,
    items: server.items.map((item) => (item.id === paymentId ? { ...item, ...patch } : item)),
  };
  const found = server.items.find((item) => item.id === paymentId);
  return { ...(found ?? makePayment({ id: paymentId })), ...patch };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(node: ReactElement): Promise<ReactTestRenderer> {
  let tree: ReactTestRenderer | undefined;
  await act(async () => {
    tree = create(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  });
  await flush();
  trees.push(tree!);
  return tree!;
}

function textOf(node: ReactTestInstance | string | number): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node.children.map((child) => textOf(child as ReactTestInstance | string)).join("");
}

/** Alle sichtbaren Texte, je Host-Text-Element einmal zusammengefuegt. */
function texts(tree: ReactTestRenderer): string[] {
  return tree.root.findAll((node) => isHostElementOfType(node, "Text")).map((node) => textOf(node));
}

/** Texte der Abschnittsueberschriften (SectionHeader setzt accessibilityRole="header"). */
function headers(tree: ReactTestRenderer): string[] {
  return tree.root
    .findAll(
      (node) => isHostElementOfType(node, "Text") && node.props.accessibilityRole === "header",
    )
    .map((node) => textOf(node));
}

/** Antippbare Elemente (Pressable) mit genau dieser Vorlesebeschriftung. */
function pressables(tree: ReactTestRenderer, label: string): ReactTestInstance[] {
  return tree.root.findAll(
    (node) => node.props.accessibilityLabel === label && typeof node.props.onPress === "function",
  );
}

async function press(tree: ReactTestRenderer, label: string, index = 0): Promise<void> {
  const node = pressables(tree, label)[index];
  if (!node) throw new Error(`Kein antippbares Element "${label}"`);
  await act(async () => {
    node.props.onPress();
  });
  await flush();
}

async function type(tree: ReactTestRenderer, label: string, value: string): Promise<void> {
  const input = tree.root
    .findAllByType(TextInput)
    .find((node) => node.props.accessibilityLabel === label);
  if (!input) throw new Error(`Kein Eingabefeld "${label}"`);
  await act(async () => {
    input.props.onChangeText(value);
  });
}

beforeEach(() => {
  // gcTime: Infinity plant keinen Aufraeum-Timer - sonst haelt ein
  // fuenfminuetiger Timer jeder Abfrage/Aktion den Jest-Worker am Leben.
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false, gcTime: Infinity },
    },
  });
  mockSearchParams = {};
  mockPush.mockClear();
  mockUseAuth.mockReturnValue({ accessToken: "token" } as ReturnType<typeof useAuth>);
  mockUseHousehold.mockReturnValue({
    selectedHouseholdId: "household-1",
    selectedHousehold: { id: "household-1", role: "editor" },
  } as unknown as ReturnType<typeof useHousehold>);
  serve(makeList());
  mockList.mockImplementation(async () => JSON.parse(JSON.stringify(server)) as OpenPaymentList);
  mockCandidates.mockResolvedValue([]);
  mockReview.mockImplementation(async (_token, _household, paymentId, input) =>
    update(paymentId, {
      reviewed_at: input.reviewed ? "2026-12-10T09:00:00Z" : null,
      review_note: input.note ?? null,
    }),
  );
  mockConfirm.mockImplementation(async () =>
    update("p-soon", {
      status: "paid",
      due_state: "done",
      paid_via: "transaction",
      paid_on: "2026-12-08",
      match: { ...DUE_SOON.match!, status: "confirmed" },
    }),
  );
  mockReject.mockImplementation(async () => update("p-soon", { match: null }));
  mockPaid.mockImplementation(async (_token, _household, paymentId) =>
    update(paymentId, { status: "paid", due_state: "done", paid_via: "manual" }),
  );
  mockDismiss.mockImplementation(async (_token, _household, paymentId, reason) =>
    update(paymentId, { status: "dismissed", due_state: "done", dismissed_reason: reason }),
  );
  mockReopen.mockImplementation(async (_token, _household, paymentId) =>
    update(paymentId, { status: "open", due_state: "later", paid_on: null, paid_via: null }),
  );
  mockSync.mockResolvedValue({ queued: true });
});

afterEach(() => {
  for (const tree of trees) {
    act(() => tree.unmount());
  }
  trees = [];
  client.clear();
  jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Liste
// ---------------------------------------------------------------------------

describe("Offene Zahlungen – Liste", () => {
  it("gliedert nach Dringlichkeit und zeigt Summen und Paperless-Stand", async () => {
    const tree = await render(<ZahlungenScreen />);

    expect(mockList).toHaveBeenCalledWith("token", "household-1", expect.anything());
    expect(headers(tree)).toEqual([
      "Überfällig",
      "Bald fällig (7 Tage)",
      "Ohne Frist",
      "Wird abgebucht",
    ]);

    const all = texts(tree);
    expect(all).toEqual(
      expect.arrayContaining([
        "Offen",
        "Diese Woche fällig",
        "1 Zahlung",
        "1 Lastschrift",
        "Paperless",
        "Verbunden",
        "Zuletzt abgerufen vor 5 Minuten · 2 Dokumente warten auf Prüfung",
        "Stadtwerke",
        "05.12.2026 · seit 5 Tagen überfällig",
        "Mahnung",
        "Frist aus Zahlungsziel berechnet",
        "Betrag offen",
        "Zahlung gefunden: 08.12.2026 450,00 € · Müller GmbH · Girokonto (Betrag und Name stimmen)",
        "0 von 4 geprüft",
      ]),
    );
    // Erledigtes steht zugeklappt darunter.
    expect(all).toContain("Erledigt (1)");
    expect(all).not.toContain("Hauptzollamt");

    await press(tree, "Erledigt, 1 Zahlung");
    expect(texts(tree)).toContain("Hauptzollamt");
    expect(texts(tree)).toContain("bezahlt am 01.12.2026 (ohne Buchung)");
  });

  it("bestätigt einen Buchungsvorschlag über seinen eigenen Endpunkt", async () => {
    const tree = await render(<ZahlungenScreen />);

    // Genau ein Vorschlag, genau ein "Bestätigen".
    expect(pressables(tree, "Bestätigen")).toHaveLength(1);
    await press(tree, "Bestätigen");

    expect(mockConfirm).toHaveBeenCalledWith("token", "household-1", "m-1");
    expect(mockReject).not.toHaveBeenCalled();
    // Danach wird die Liste neu geladen, weil Summen und Gruppen am Server haengen.
    expect(mockList.mock.calls.length).toBeGreaterThan(1);
  });

  it("verwirft einen Vorschlag mit „Nicht diese“", async () => {
    const tree = await render(<ZahlungenScreen />);
    await press(tree, "Nicht diese");
    expect(mockReject).toHaveBeenCalledWith("token", "household-1", "m-1");
  });

  it("setzt den Haken in der Zeile über PUT review", async () => {
    const tree = await render(<ZahlungenScreen />);
    await press(tree, "Stadtwerke geprüft");

    expect(mockReview).toHaveBeenCalledWith("token", "household-1", "p-overdue", {
      reviewed: true,
      note: null,
    });
  });

  it("bietet nirgends einen Sammelknopf zum Übernehmen an", async () => {
    serve(
      makeList({
        items: [
          OVERDUE,
          DUE_SOON,
          { ...DEBIT, match: { ...DUE_SOON.match!, id: "m-2", amount_minor: 3995 } },
        ],
      }),
    );
    const tree = await render(<ZahlungenScreen />);

    const labels = tree.root
      .findAll((node) => typeof node.props.accessibilityLabel === "string")
      .map((node) => node.props.accessibilityLabel as string);
    const everything = [...texts(tree), ...labels];
    expect(everything.filter((text) => /\balle\b|alles|sammel/i.test(text))).toEqual([]);
    // Zwei Vorschlaege ergeben zwei einzelne Knoepfe - keinen gemeinsamen.
    expect(pressables(tree, "Bestätigen")).toHaveLength(2);
  });

  it("öffnet eine Zahlung per Tipp auf die Zeile", async () => {
    const tree = await render(<ZahlungenScreen />);
    await press(tree, "Stadtwerke öffnen");
    expect(mockPush).toHaveBeenCalledWith("/zahlung/p-overdue");
  });

  it("öffnet die Zahlung aus payment_id genau einmal", async () => {
    mockSearchParams = { payment_id: "p-soon" };
    const tree = await render(<ZahlungenScreen />);

    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith("/zahlung/p-soon");

    // Ein Neuladen der Liste oeffnet das Detail nicht noch einmal.
    await act(async () => {
      tree.update(
        <QueryClientProvider client={client}>
          <ZahlungenScreen />
        </QueryClientProvider>,
      );
    });
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it("stößt den Paperless-Abruf mit „Jetzt abrufen“ an", async () => {
    const tree = await render(<ZahlungenScreen />);
    await press(tree, "Jetzt abrufen");

    expect(mockSync).toHaveBeenCalledWith("token", "household-1");
    expect(texts(tree)).toContain("Abruf angestoßen – neue Dokumente erscheinen gleich.");
  });

  it("lässt Betrachter nur lesen", async () => {
    serve(makeList({ can_edit: false }));
    const tree = await render(<ZahlungenScreen />);

    expect(pressables(tree, "Bestätigen")).toHaveLength(0);
    expect(pressables(tree, "Nicht diese")).toHaveLength(0);
    expect(pressables(tree, "Jetzt abrufen")).toHaveLength(0);
    expect(pressables(tree, "Buchungen suchen")).toHaveLength(0);
    const check = pressables(tree, "Stadtwerke geprüft")[0];
    expect(check?.props.disabled).toBe(true);
    expect(texts(tree)).toContain(
      "Du kannst die offenen Zahlungen lesen. Abhaken und erledigen können Editoren und Besitzer.",
    );
  });

  it("zeigt einen Hinweis, wenn Paperless nicht verbunden ist", async () => {
    serve(
      makeList({
        paperless: { ...makeList().paperless, connected: false, status: null },
      }),
    );
    const tree = await render(<ZahlungenScreen />);
    expect(texts(tree)).toContain("Paperless ist nicht verbunden.");
    expect(pressables(tree, "Jetzt abrufen")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

describe("Offene Zahlungen – Detail", () => {
  it("zeigt die Angaben zum Überweisen mit Kopierknopf und Zitat aus dem Dokument", async () => {
    mockSearchParams = { id: "p-overdue" };
    const tree = await render(<ZahlungDetailScreen />);

    const all = texts(tree);
    expect(all).toEqual(
      expect.arrayContaining([
        "Zum Überweisen",
        "DE89 3704 0044 0532 0130 00",
        "COBADEFFXXX",
        "Kd 4711 RE-2026-114",
        "RE-2026-114",
        "05.12.2026",
        "Laut Dokument: „IBAN DE89 3704 0044 0532 0130 00“",
        "Laut Dokument: „Zu zahlen: 89,90 EUR“",
        "Überfällig · seit 5 Tagen überfällig",
      ]),
    );

    // Kopiert wird die IBAN ohne Leerzeichen und der Betrag als Eingabewert.
    await press(tree, "IBAN kopieren");
    expect(mockCopy).toHaveBeenCalledWith(IBAN);
    expect(texts(tree)).toContain("Kopiert");
    await press(tree, "Betrag kopieren");
    expect(mockCopy).toHaveBeenCalledWith("89,90");
    await press(tree, "BIC kopieren");
    await press(tree, "Verwendungszweck kopieren");
    await press(tree, "Rechnungsnummer kopieren");
    expect(mockCopy).toHaveBeenCalledWith("COBADEFFXXX");
    expect(mockCopy).toHaveBeenCalledWith("Kd 4711 RE-2026-114");
    expect(mockCopy).toHaveBeenCalledWith("RE-2026-114");
  });

  it("setzt den Haken über PUT review und speichert den Vermerk", async () => {
    mockSearchParams = { id: "p-overdue" };
    const tree = await render(<ZahlungDetailScreen />);

    await press(tree, "Geprüft");
    expect(mockReview).toHaveBeenLastCalledWith("token", "household-1", "p-overdue", {
      reviewed: true,
      note: null,
    });

    await type(tree, "Vermerk", "  Mit dem Original verglichen ");
    await press(tree, "Vermerk speichern");
    expect(mockReview).toHaveBeenLastCalledWith("token", "household-1", "p-overdue", {
      reviewed: true,
      note: "Mit dem Original verglichen",
    });
  });

  it("öffnet das Dokument in Paperless", async () => {
    const openURL = jest.spyOn(Linking, "openURL").mockResolvedValue(true);
    mockSearchParams = { id: "p-overdue" };
    const tree = await render(<ZahlungDetailScreen />);

    await press(tree, "In Paperless öffnen");
    expect(openURL).toHaveBeenCalledWith(PAPERLESS_URL);
    openURL.mockRestore();
  });

  it("markiert ohne Buchung als bezahlt – mit dem heutigen Datum", async () => {
    mockSearchParams = { id: "p-overdue" };
    const tree = await render(<ZahlungDetailScreen />);

    await press(tree, "Als bezahlt markieren");
    expect(mockCandidates).toHaveBeenCalledWith(
      "token",
      "household-1",
      "p-overdue",
      expect.anything(),
    );
    expect(texts(tree)).toContain("Keine passende Abbuchung gefunden.");

    // Vorgewaehlt ist nichts: ohne Wahl bleibt der Speichern-Knopf aus.
    const submit = () => pressables(tree, "Als bezahlt markieren").at(-1);
    expect(submit()?.props.disabled).toBe(true);

    await press(tree, "Ohne Buchung");
    expect(submit()?.props.disabled).toBe(false);
    await act(async () => {
      submit()?.props.onPress();
    });
    await flush();

    expect(mockPaid).toHaveBeenCalledWith("token", "household-1", "p-overdue", {
      paid_on: toIsoDate(new Date()),
    });
  });

  it("markiert mit einer gewählten Buchung als bezahlt", async () => {
    mockCandidates.mockResolvedValue([
      {
        transaction_id: "t-9",
        booked_date: "2026-12-06",
        amount_minor: 8990,
        currency: "EUR",
        payee: "Stadtwerke",
        purpose: "RE-2026-114",
        account_name: "Girokonto",
        score: 0.81,
        evidence: "Betrag gleich",
      },
    ]);
    mockSearchParams = { id: "p-overdue" };
    const tree = await render(<ZahlungDetailScreen />);

    await press(tree, "Als bezahlt markieren");
    await press(tree, "06.12.2026, 89,90 €, Stadtwerke · Girokonto");
    await act(async () => {
      pressables(tree, "Als bezahlt markieren").at(-1)?.props.onPress();
    });
    await flush();

    expect(mockPaid).toHaveBeenCalledWith("token", "household-1", "p-overdue", {
      transaction_id: "t-9",
    });
  });

  it("erledigt eine Zahlung ohne Zahlung, mit Grund", async () => {
    mockSearchParams = { id: "p-overdue" };
    const tree = await render(<ZahlungDetailScreen />);

    await press(tree, "Erledigt – muss nicht bezahlt werden");
    await type(tree, "Grund (optional)", "storniert");
    await press(tree, "Als erledigt markieren");

    expect(mockDismiss).toHaveBeenCalledWith("token", "household-1", "p-overdue", "storniert");
    expect(texts(tree)).toContain("Als erledigt markiert.");
  });

  it("öffnet eine erledigte Zahlung wieder", async () => {
    mockSearchParams = { id: "p-done" };
    const tree = await render(<ZahlungDetailScreen />);

    expect(pressables(tree, "Als bezahlt markieren")).toHaveLength(0);
    await press(tree, "Wieder öffnen");
    expect(mockReopen).toHaveBeenCalledWith("token", "household-1", "p-done");
  });

  it("bestätigt auch im Detail nur den einen Vorschlag", async () => {
    mockSearchParams = { id: "p-soon" };
    const tree = await render(<ZahlungDetailScreen />);

    expect(pressables(tree, "Bestätigen")).toHaveLength(1);
    await press(tree, "Bestätigen");
    expect(mockConfirm).toHaveBeenCalledWith("token", "household-1", "m-1");
  });

  it("lädt eine Zahlung, die nicht in der Liste steht, einzeln", async () => {
    mockGet.mockResolvedValue(makePayment({ id: "p-old", creditor_name: "Alter Gläubiger" }));
    mockSearchParams = { id: "p-old" };
    const tree = await render(<ZahlungDetailScreen />);
    await flush();

    expect(mockGet).toHaveBeenCalledWith("token", "household-1", "p-old", expect.anything());
    expect(texts(tree)).toContain("Alter Gläubiger");
  });

  it("lässt Betrachter kopieren, aber nichts ändern", async () => {
    serve(makeList({ can_edit: false }));
    mockSearchParams = { id: "p-overdue" };
    const tree = await render(<ZahlungDetailScreen />);

    expect(pressables(tree, "IBAN kopieren")).toHaveLength(1);
    expect(pressables(tree, "Als bezahlt markieren")).toHaveLength(0);
    expect(pressables(tree, "Erledigt – muss nicht bezahlt werden")).toHaveLength(0);
    expect(pressables(tree, "Vermerk speichern")).toHaveLength(0);
    expect(pressables(tree, "Geprüft")[0]?.props.disabled).toBe(true);
  });
});
