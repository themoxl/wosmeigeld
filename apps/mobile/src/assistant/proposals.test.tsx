/// <reference types="jest" />
import { Text as MockRNText, Text } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { Proposal } from "./api";
import { AssistantAction } from "./AssistantAction";
import { ProposalCard } from "./ProposalCard";
import { proposalOperation, webOnlyProposalLabel } from "./proposals";

jest.mock("expo-router", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@expo/vector-icons", () => ({
  Ionicons: (props: { name: string }) => <MockRNText>{props.name}</MockRNText>,
}));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ getQueryData: () => undefined }),
  useMutation: () => ({ mutate: jest.fn(), isPending: false, isError: false }),
}));

const documentId = "513ab626-e079-4e7c-a092-b284ef80707e";
const collectionId = "7b0f6f43-9a51-4f0e-8d3c-2f1e7f6f9a10";
const scope = { accessToken: "token", householdId: "household-1", userId: "user-1" };

function proposal(kind: string, params: Record<string, unknown>): Proposal {
  return {
    id: "proposal-1",
    seq: 1,
    key: null,
    kind,
    title: "Vorschlag",
    explanation: "",
    params: params as Proposal["params"],
    links: [],
    state: "open",
  };
}

const filing = proposal("start_document_filing", { body: { collection_id: collectionId } });
const move = proposal("move_documents_to_collection", {
  body: { document_ids: [documentId], collection_id: collectionId },
});

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

function renderCard(item: Proposal, canEdit = true) {
  act(() => {
    tree = create(
      <ProposalCard
        proposal={item}
        runId="run-1"
        chatId="chat-1"
        scope={scope}
        canEdit={canEdit}
      />,
    );
  });
  const screen = tree!;
  return {
    text: screen.root
      .findAllByType(Text)
      .map((node) => node.props.children)
      .flat()
      .join(" "),
    actions: screen.root.findAllByType(AssistantAction).map((action) => action.props.label),
  };
}

describe("Thea-Vorschläge für die Akten-Ablage", () => {
  it("benennt die nur in der Web-App bestätigten Arten", () => {
    expect(webOnlyProposalLabel("start_document_filing")).toBe("KI-Ablage starten");
    expect(webOnlyProposalLabel("move_documents_to_collection")).toBe("In Akte verschieben");
    expect(webOnlyProposalLabel("set_category")).toBeNull();
    expect(webOnlyProposalLabel("constructor")).toBeNull();
  });

  it("übernimmt KI-Ablage und Verschieben nicht in der App", () => {
    expect(proposalOperation(filing)).toBeNull();
    expect(proposalOperation(move)).toBeNull();
  });

  it("verweist auf die Web-App und bietet nur Verwerfen an", () => {
    for (const [item, label] of [
      [filing, "KI-Ablage starten"],
      [move, "In Akte verschieben"],
    ] as const) {
      const card = renderCard(item);
      expect(card.text).toContain(`„${label}“ bitte in der Web-App bestätigen.`);
      expect(card.actions).toEqual(["Verwerfen"]);
    }
  });

  it("nennt einer lesenden Rolle weiterhin nur die Rollenbeschränkung", () => {
    expect(renderCard(filing, false).text).toContain("Deine Rolle erlaubt hier nur Lesen.");
  });

  it("legt ein Dokument mit dem Akte-Wortlaut ab", () => {
    const operation = proposalOperation(
      proposal("add_document_to_collection", {
        path: { document_id: documentId, collection_id: collectionId },
      }),
    );
    expect(operation?.label).toBe("Zur Akte hinzufügen");
  });
});
