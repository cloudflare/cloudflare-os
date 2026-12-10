// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { RpcStub } from "capnweb";
import type { AiChatMessage, AiChatMetadata, GatekeeperClient } from "@gadgets/workshop-shared/api";
import { makeOverseer, makeTestRoot } from "./action-test-harness";
import ChatInterface from "./ChatInterface";
import type GatekeeperModal from "./GatekeeperModal";

// An agent's connection request is set up in the gatekeeper modal, which the chat keeps mounted
// and opens for each request in turn. What the user makes there goes to the request they made it
// for, even when it lands after the modal has moved on to another.

type ModalProps = ComponentProps<typeof GatekeeperModal>;
const mock = vi.hoisted(() => ({ modals: [] as ModalProps[] }));
vi.mock("./GatekeeperModal", () => ({
  default: (props: ModalProps) => { mock.modals.push(props); return null; },
}));
vi.mock("./AuthContext", () => ({
  useAuthenticatedApi: () => ({currentUser: null}),
  useOptionalAuthenticatedApi: () => null,
}));
vi.mock("./features/notifications/UnreadStateBridge", async importOriginal => ({
  ...await importOriginal<typeof import("./features/notifications/UnreadStateBridge")>(),
  useUnreadState: () => null,
}));
vi.mock("@cloudflare/kumo", async importOriginal => ({
  ...await importOriginal<typeof import("@cloudflare/kumo")>(),
  useKumoToastManager: () => ({add: () => {}}),
}));

const testRoot = makeTestRoot();
Element.prototype.scrollTo = () => {};
afterEach(() => {
  testRoot.cleanup();
  mock.modals = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const CHAT = 1;
const agent = {type: "agent" as const, id: "model", name: "Test agent"};
const request = (sequence: number, resourceTypeId: string): AiChatMessage => ({
  type: "connectionRequest", chatId: CHAT, sequence, timestamp: new Date(sequence), author: agent,
  requestId: `${CHAT}:${resourceTypeId}`, vendorId: "ai-model", vendorName: "AI model",
  resourceTitle: resourceTypeId === "decision" ? "Decision model" : "Language model",
  resourceTypeId, reason: `Wants a ${resourceTypeId} model.`, state: "pending",
  bindingName: resourceTypeId.toUpperCase(),
} as AiChatMessage);

const setup = async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const server = makeOverseer();
  const accept = vi.fn<(requestId: string, result: {gatekeeperId: number}) => Promise<void>>(
      async () => {});
  const chat: AiChatMetadata =
      {id: CHAT, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0)};
  Object.assign(server.overseer, {
    listChats: async () => [chat],
    listModels: async () => [],
    getChatHistory: async () => ({messages: [request(0, "language"), request(1, "decision")]}),
    onRpcBroken: () => {},
    viewChat: () => ({[Symbol.dispose]: () => {}}),
    subscribeToChat: () => ({[Symbol.dispose]: () => {}}),
    acceptConnectionRequest: accept,
  });
  await testRoot.render(
    <ChatInterface workspaceId="workspace" overseer={server.overseer}
      selectedChatId={CHAT} onNavigateToChat={() => {}} onOpenFocus={() => {}}
      pendingConsoleLogCount={0} consoleLogPreview="" consoleLogSeverity="info"
      onConsumeConsoleLogs={() => ""} onDiscardConsoleLogs={() => {}}
      onOpenGadget={() => {}} onOpenWorkpieceCode={() => {}} workpieceOf={() => undefined}
      outputOfWorkpiece={() => undefined} />,
  );
  return {accept};
};

// The accept flow's modal, as last rendered; the composer's own always names an account.
const modal = () => mock.modals.findLast(props => !("initialAccountId" in props))!;
const setUp = (index: number) => act(async () => {
  [...document.body.querySelectorAll("button")].filter(b => b.textContent === "Set up")[index]!.click();
});

it("hands what was made to the request it was made for, after the modal moved on", async () => {
  const view = await setup();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Wants a decision model."));

  await setUp(0);
  expect(modal()).toMatchObject({open: true, initialResourceTypeId: "language"});
  // Create was clicked for the language model; it lands only once the modal shows another.
  const madeFor = modal();
  await act(async () => modal().onClose());
  await setUp(1);
  expect(modal()).toMatchObject({open: true, initialResourceTypeId: "decision"});

  const made = {getId: async () => 7, [Symbol.dispose]: () => {}} as
      unknown as RpcStub<GatekeeperClient<any>>;
  await act(async () => {
    await madeFor.onCreated!(made, 7);
    madeFor.onClose();
  });

  expect(view.accept).toHaveBeenCalledExactlyOnceWith(`${CHAT}:language`, {gatekeeperId: 7});
  expect(modal()).toMatchObject({open: true, initialResourceTypeId: "decision"});
});
