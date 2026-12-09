/// <reference types="jest" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { requestBankFetch } from "../api/client";
import type { BankFetchRun } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { useRequestBankFetch } from "./useBank";

// Die Kontenauswahl ist ein optionaler Parameter: ginge sie auf dem Weg zum
// Client verloren, meldete kein Typfehler das - der Server riefe dann still
// alle Konten ab statt der gewaehlten.

jest.mock("../api/client", () => ({
  getBankOverview: jest.fn(),
  requestBankFetch: jest.fn(),
}));
jest.mock("../auth/AuthProvider", () => ({ useAuth: jest.fn() }));
jest.mock("../household/HouseholdProvider", () => ({ useHousehold: jest.fn() }));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockUseHousehold = useHousehold as jest.MockedFunction<typeof useHousehold>;
const mockRequestBankFetch = requestBankFetch as jest.MockedFunction<typeof requestBankFetch>;

let latestMutation: ReturnType<typeof useRequestBankFetch> | null = null;

function Harness() {
  latestMutation = useRequestBankFetch();
  return null;
}

describe("useRequestBankFetch", () => {
  let tree: ReactTestRenderer;

  beforeEach(() => {
    jest.clearAllMocks();
    latestMutation = null;
    mockUseAuth.mockReturnValue({ accessToken: "token" } as ReturnType<typeof useAuth>);
    mockUseHousehold.mockReturnValue({
      selectedHouseholdId: "household-1",
    } as unknown as ReturnType<typeof useHousehold>);
    mockRequestBankFetch.mockResolvedValue({
      id: "run-1",
      connection_id: "conn-1",
    } as BankFetchRun);

    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    jest.spyOn(client, "invalidateQueries").mockResolvedValue(undefined);
    act(() => {
      tree = create(
        <QueryClientProvider client={client}>
          <Harness />
        </QueryClientProvider>,
      );
    });
  });

  afterEach(() => {
    act(() => tree.unmount());
  });

  it("reicht die gewaehlten Bankkonten an den Abruf weiter", async () => {
    await act(async () => {
      await latestMutation!.mutateAsync({
        connectionId: "conn-1",
        accountLinkIds: ["link-giro", "link-tagesgeld"],
      });
    });

    expect(mockRequestBankFetch).toHaveBeenCalledWith("token", "household-1", "conn-1", [
      "link-giro",
      "link-tagesgeld",
    ]);
  });

  it("nennt ohne Auswahl keine Konten", async () => {
    await act(async () => {
      await latestMutation!.mutateAsync({ connectionId: "conn-1" });
    });

    expect(mockRequestBankFetch).toHaveBeenCalledWith("token", "household-1", "conn-1", undefined);
  });
});
