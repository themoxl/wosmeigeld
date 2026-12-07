import type { components } from "@finanzplaner/contracts";
import { authorizedFetch } from "../api/client";

type Schema = components["schemas"];
export type AssistantContext = { accessToken: string; householdId: string };
export type Chat = Schema["ChatDetail"];
export type ChatListItem = Schema["ChatListItem"];
export type Message = Schema["ChatMessage"];
export type Proposal = Schema["AssistantProposal"];
export type Attachment = Schema["AssistantAttachment"];
export type Availability = Schema["AIAvailability"];
export type Run = Schema["RunLog"];

const chatsPath = "/v1/assistant/chats";
const chatPath = (id: string) => `${chatsPath}/${encodeURIComponent(id)}`;
const runPath = (id: string) => `/v1/assistant/runs/${encodeURIComponent(id)}`;

export function getAvailability(context: AssistantContext, signal?: AbortSignal) {
  return authorizedFetch<Availability>("/v1/ai/availability", { ...context, signal });
}

export function listChats(context: AssistantContext, signal?: AbortSignal) {
  return authorizedFetch<ChatListItem[]>(chatsPath, { ...context, signal });
}

export function getChat(context: AssistantContext, id: string, signal?: AbortSignal) {
  return authorizedFetch<Chat>(chatPath(id), { ...context, signal });
}

export function createChat(context: AssistantContext) {
  return authorizedFetch<Chat>(chatsPath, { ...context, method: "POST", body: {} });
}

export function updateChat(context: AssistantContext, id: string, body: Schema["ChatUpdate"]) {
  return authorizedFetch<Chat>(chatPath(id), { ...context, method: "PATCH", body });
}

export function deleteChat(context: AssistantContext, id: string) {
  return authorizedFetch<void>(chatPath(id), { ...context, method: "DELETE" });
}

export function sendMessage(context: AssistantContext, id: string, body: Schema["SendMessage"]) {
  return authorizedFetch<Schema["SendResponse"]>(`${chatPath(id)}/messages`, {
    ...context,
    method: "POST",
    body,
  });
}

export function compactChat(context: AssistantContext, id: string) {
  return authorizedFetch<Schema["CompactResponse"]>(`${chatPath(id)}/compact`, {
    ...context,
    method: "POST",
    body: {},
  });
}

export function getRun(context: AssistantContext, id: string, signal?: AbortSignal) {
  return authorizedFetch<Run>(runPath(id), { ...context, signal });
}

export function cancelRun(context: AssistantContext, id: string) {
  return authorizedFetch<Schema["CancelResponse"]>(`${runPath(id)}/cancel`, {
    ...context,
    method: "POST",
  });
}

export function retryRun(context: AssistantContext, id: string) {
  return authorizedFetch<Schema["SendResponse"]>(`${runPath(id)}/retry`, {
    ...context,
    method: "POST",
    body: {},
  });
}

export function updateProposal(
  context: AssistantContext,
  runId: string,
  proposalId: string,
  state: Schema["ProposalStateUpdate"]["state"],
) {
  return authorizedFetch<Proposal>(
    `${runPath(runId)}/proposals/${encodeURIComponent(proposalId)}/state`,
    {
      ...context,
      method: "POST",
      body: { state },
    },
  );
}
