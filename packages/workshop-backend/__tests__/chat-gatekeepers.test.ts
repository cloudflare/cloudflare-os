// The connections a chat's agent can see (Overseer.listChatGatekeepers()), read from the workspace
// alone, and the whole-connection UI flag (GatekeeperRecord.hasGadgetUi) they carry, which a
// connection's creation records and its describe() backfills.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding). Gatekeeper facets and the
// owner's Durable Object are fakes.

import { describe, expect, it } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type {
  AiChatAuthorInfo, GadgetFocus, GatekeeperCreationSpec, Overseer, WorkpieceId,
} from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { ActionRecord, StoredChatMessage } from "../src/storage-schema/overseer-storage.js";
// Load the whole backend (the pool's `main`) up front, so its slow load does not count against the
// first test's timeout.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const OWNER_USER_ID = "owner-user-do";
const OWNER: AiChatAuthorInfo = { type: "user", id: "owner@example.test", name: "Owner" };
const CHAT_ID = 1;
const OTHER_CHAT_ID = 2;
const SPEC: GatekeeperCreationSpec = {
  type: "gatekeeper", vendorId: "TestVendor", typeUrlPattern: "https://example.com/*",
};
const AMBIENT: GatekeeperCreationSpec = { type: "ambient", vendorId: "context", accountId: 1 };

// A workspace owned by OWNER_USER_ID, whose connections describe themselves with a UI when
// `withUi` holds their id, opened in the owner's session.
async function withClient(
    fn: (impl: any, client: Overseer, withUi: Set<WorkpieceId>) => Promise<void>): Promise<void> {
  let withUi = new Set<WorkpieceId>();
  let stub = env.TEST_OVERSEER.getByName(`chat-gatekeepers-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    impl.ownerId = OWNER_USER_ID;
    impl.users = {
      idFromString: (id: string) => id,
      idFromName: () => OWNER_USER_ID,
      get: () => ({ id: OWNER_USER_ID, whoami: async () => OWNER, recordSharedWorkspaceOpen: async () => {} }),
    };
    impl.wrapUserDo = (user: unknown) => user;
    impl.getGatekeeperFacet = (id: WorkpieceId) => ({
      describe: async () => ({ title: "Test", url: "https://example.com/doc",
                               suggestedBindingName: "RESOURCE",
                               ...(withUi.has(id) ? { hasGadgetUi: true } : {}) }),
      getAgentCatalog: async () => null,
    });
    // A real restart would abort the test's Durable Object.
    impl.scheduleAccessRestart = async () => {};
    impl.ensureAmbientCapsules = async () => {};
    impl.syncDirectory = () => {};
    impl.markListingDirty = () => {};
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    using client = await instance.open(OWNER_USER_ID, OWNER.id, notifyClosed);
    await fn(impl, client, withUi);
  });
}

function putGatekeeper(impl: any, id: WorkpieceId, creationSpec = SPEC, hasGadgetUi?: boolean) {
  impl.storage.gatekeepers.put({
    id, class: {}, creationSpec, resourceTitle: `Resource ${id}`,
    ...(hasGadgetUi !== undefined ? { hasGadgetUi } : {}),
  });
}

let sequence = 0;
function log(impl: any, chatId: number, body: object) {
  impl.storage.chats.put({
    chatId, sequence, timestamp: new Date(sequence++), author: OWNER, ...body,
  } as StoredChatMessage);
}

function putAction(impl: any, id: number, gatekeeperId: WorkpieceId, opts: {
  state?: ActionRecord["state"], location?: GadgetFocus, action?: "create",
} = {}) {
  impl.storage.actions.put({
    id, gatekeeperId, caller: { from: "agent", chatId: CHAT_ID },
    createdAt: new Date(), state: opts.state ?? "approved", type: "action", action: opts.action ?? id,
    description: {
      title: `Action ${id}`, description: "", implementsRevert: false, autoApprovable: true,
      ...(opts.location ? { location: opts.location } : {}),
    },
  } satisfies ActionRecord);
}

function startChat(impl: any, chatId: number, context: object) {
  impl.storage.chatMeta.put({
    id: chatId, title: "Chat", started: new Date(chatId), lastActive: new Date(chatId),
  });
  impl.storage.chatContext.put({ chatId, ...context });
}

const ids = (list: { id: WorkpieceId }[]) => list.map(gatekeeper => gatekeeper.id);
const capsule = (gatekeeperId: WorkpieceId) => ({ gatekeeperId, position: 0, length: 0 });

describe("GatekeeperRecord.hasGadgetUi", () => {
  it("is recorded when a connection is created, with or without a UI", () =>
      withClient(async (impl, _client, withUi) => {
    withUi.add(impl.storage.nextGatekeeperId.get());
    let drawn = await impl.addGatekeeper({}, SPEC, OWNER_USER_ID);
    let plain = await impl.addGatekeeper({}, SPEC, OWNER_USER_ID);

    expect(impl.storage.gatekeepers.get(await drawn.getId()).hasGadgetUi).toBe(true);
    expect(impl.storage.gatekeepers.get(await plain.getId()).hasGadgetUi).toBe(false);
  }));

  it("is backfilled when an older connection describes itself", () =>
      withClient(async (impl, client, withUi) => {
    putGatekeeper(impl, 10);
    putGatekeeper(impl, 11);
    withUi.add(10);
    startChat(impl, CHAT_ID, { bindings: { DRAWN: 10, PLAIN: 11 } });
    expect((await client.listChatGatekeepers(CHAT_ID)).map(g => g.hasGadgetUi))
      .toEqual([undefined, undefined]);

    await (await client.getGatekeeperById(10)).describe();
    await (await client.getGatekeeperById(11)).describe();

    expect((await client.listChatGatekeepers(CHAT_ID)).map(g => g.hasGadgetUi)).toEqual([true, false]);
  }));
});

describe("listChatGatekeepers", () => {
  it("lists what the chat started with, brought in and touched, with the items its actions changed",
      () => withClient(async (impl, client) => {
    putGatekeeper(impl, 1, SPEC, true);  // seed binding
    putGatekeeper(impl, 2, AMBIENT);     // ambient, taken in when the chat started
    putGatekeeper(impl, 3);              // pasted
    putGatekeeper(impl, 4);              // connected on request
    putGatekeeper(impl, 5);              // focused
    putGatekeeper(impl, 6);              // created by the agent, its creation awaiting approval
    putGatekeeper(impl, 7);              // touched by actions
    putGatekeeper(impl, 8, { type: "aiModel", modelId: "m", provider: "anthropic", modelName: "m" });
    putGatekeeper(impl, 9, { type: "agentSpawner", config: { displayName: "Helper", modelId: null } });
    putGatekeeper(impl, 10);             // pasted in another chat
    putGatekeeper(impl, 12);             // read only by its own UI, drawn in the chat
    putGatekeeper(impl, 15);             // read through a workspace gadget
    putGatekeeper(impl, 16);             // read by the agent in the step still running
    // Connection 11, pasted, has since been removed.
    startChat(impl, CHAT_ID, { bindings: { DOC: 1, CONTEXT: 2, MODEL: 8, SPAWNER: 9 } });
    startChat(impl, OTHER_CHAT_ID, { bindings: {} });

    log(impl, CHAT_ID, { type: "message", message: "", capsules: [capsule(3), capsule(11)] });
    log(impl, CHAT_ID, { type: "connectionRequest", requestId: "a", state: "accepted", gatekeeperId: 4 });
    log(impl, CHAT_ID, {
      type: "message", message: "", focus: { gadgetId: 5, gadgetTitle: "Resource 5" },
    });
    putAction(impl, 1, 6, { state: "pending", action: "create" });
    // A later change to an item names it last, though the earlier one still waits.
    putAction(impl, 2, 7, { state: "pending", location: { anchor: "a", label: "Draft" } });
    putAction(impl, 3, 7, { location: { anchor: "b", label: "Budget" } });
    putAction(impl, 4, 7, { location: { anchor: "a", label: "Final" } });
    for (let actionId of [1, 2, 3, 4]) log(impl, CHAT_ID, { type: "action", actionId });
    // Waiting, and not logged until its step is committed.
    putAction(impl, 5, 7, { state: "pending", location: { anchor: "c", label: "Notes" } });
    for (let [id, gatekeeperId, gadgetId] of [[6, 12, 12], [7, 15, 20]]) {
      impl.storage.actions.put({
        id, gatekeeperId, caller: { from: "gadget", chatId: CHAT_ID, gadgetId },
        createdAt: new Date(), state: "approved", type: "observation",
        description: { title: "Read", description: "" },
      } satisfies ActionRecord);
      log(impl, CHAT_ID, { type: "action", actionId: id });
    }
    // Logged only once its tool returns.
    impl.storage.nextActionId.put(8);
    await impl.authorizeObservation(16, { title: "Read", description: "" },
                                    { from: "agent", chatId: CHAT_ID });
    log(impl, OTHER_CHAT_ID, { type: "message", message: "", capsules: [capsule(10)] });

    let listed = await client.listChatGatekeepers(CHAT_ID);
    expect(ids(listed)).toEqual([1, 2, 3, 4, 5, 6, 7, 15, 16]);
    expect(listed[0]).toMatchObject({
      resourceTitle: "Resource 1", creationSpec: SPEC, hasGadgetUi: true,
    });
    expect(listed.find(gatekeeper => gatekeeper.id === 7)?.items).toEqual([
      { anchor: "a", label: "Final" },
      { anchor: "b", label: "Budget" },
      { anchor: "c", label: "Notes" },
    ]);
    expect(listed.find(gatekeeper => gatekeeper.id === 1)?.items).toBeUndefined();
    expect(ids(await client.listChatGatekeepers(OTHER_CHAT_ID))).toEqual([2, 10]);
    expect(await client.listChatGatekeepers(99)).toEqual([]);
  }));

  it("lists the ambient connections a chat's env holds, before and after its turns",
      () => withClient(async (impl, client) => {
    putGatekeeper(impl, 1);
    putGatekeeper(impl, 2, AMBIENT);
    // A run, as its spawner starts it: seeded with the spawner's env alone.
    startChat(impl, CHAT_ID, {
      spawnerConfig: { displayName: "Helper", modelId: null, env: { DOC: 1 } }, bindings: { DOC: 1 },
    });
    // A regular chat, not yet seeded.
    startChat(impl, OTHER_CHAT_ID, {});
    let chats = [CHAT_ID, OTHER_CHAT_ID];
    let listings = () => Promise.all(chats.map(
        async chatId => ids(await client.listChatGatekeepers(chatId))));
    let envs = () => chats.map(chatId =>
        Object.values(impl.getChatAgentContext(chatId).bindings).toSorted());

    expect(await listings()).toEqual([[1], [2]]);
    for (let chatId of chats) await impl.prepareChatBindings(chatId, []);
    expect(envs()).toEqual([[1], [2]]);
    expect(await listings()).toEqual([[1], [2]]);

    // Only the regular chat takes in an ambient connection gained since it started.
    putGatekeeper(impl, 3, AMBIENT);
    expect(await listings()).toEqual([[1], [2, 3]]);
    for (let chatId of chats) await impl.prepareChatBindings(chatId, []);
    expect(envs()).toEqual([[1], [2, 3]]);
  }));

  it("leaves out a connection blocked until the restart its addition scheduled",
      () => withClient(async (impl, client) => {
    let restarts: string[] = [];
    impl.scheduleAccessRestart = async (reason: string) => { restarts.push(reason); };
    startChat(impl, CHAT_ID, {});
    // A connected "build" collaborator was never verified against the new connection.
    impl.joinSession({ kind: "build", profileId: "alice" });

    let added = await impl.addGatekeeper({}, AMBIENT, OWNER_USER_ID);

    expect(restarts).toHaveLength(1);
    expect(impl.storage.gatekeepers.get(await added.getId())).toBeDefined();
    expect(await client.listChatGatekeepers(CHAT_ID)).toEqual([]);
  }));
});
