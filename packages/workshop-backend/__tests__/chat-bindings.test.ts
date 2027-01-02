// What a chat's agent env binds, as Overseer.listChatBindings() lists it and its chat subscription
// sends as it changes: what the chat was handed (its seed binding layer, or the one it would take,
// with the ambient resources) and what its log brought in, read as the agent's replay reads it
// (ChatEnv). Runs against a real Overseer DO.

import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { RpcStub } from "capnweb";
import { expect, it } from "vitest";
import type { AiChatSubscriber, ChatBinding } from "@gadgets/workshop-shared/api";
import { buildCompactionState } from "../src/agent-compaction";
import { ChatEnv } from "../src/chat-env.js";
import { OverseerDurableObject } from "../src/overseer.js";
import type { GatekeeperRecord, StoredChatMessage } from "../src/storage-schema/overseer-storage.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

type Impl = OverseerDurableObject["impl"];
const withInstance = <T>(fn: (instance: OverseerDurableObject) => T) =>
  runInDurableObject(env.TEST_OVERSEER.getByName(crypto.randomUUID()), fn);
const withImpl = <T>(fn: (impl: Impl) => T) => withInstance(instance => fn(instance.impl));

// A gatekeeper class cannot be minted in a test, and listing never instantiates one.
const connection = (id: number, resourceTitle: string, creationSpec: GatekeeperRecord["creationSpec"]) =>
  ({ id, resourceTitle, class: {} as unknown as GatekeeperRecord["class"], creationSpec });

const google = { type: "gatekeeper", vendorId: "google", typeUrlPattern: "https://docs.google.com/*" } as const;

// A chat that is there, as listChatBindings lists nothing for one that is not.
const chat = (impl: Impl, id: number) =>
  impl.storage.chatMeta.put({ id, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(id) });

const message = (chatId: number, sequence: number, fields: object) => ({
  chatId, sequence, timestamp: new Date(sequence), author: { type: "user", id: "owner", name: "Owner" }, ...fields,
}) as unknown as StoredChatMessage;

const workspace = (impl: Impl) => {
  for (let id of [1, 2, 3, 5]) chat(impl, id);
  impl.storage.gatekeepers.put(connection(1, "Budget doc", google));
  impl.storage.gatekeepers.put(connection(2, "Triage agent",
      { type: "agentSpawner", config: { displayName: "Triage", modelId: null } }));
  impl.storage.gatekeepers.put(connection(3, "Skills", { type: "ambient", vendorId: "skills", accountId: 1 }));
  impl.storage.gatekeepers.put(connection(5, "Slides", google));
  impl.storage.gadgets.put({ type: "gadget", id: 10, title: "Tracker", created: new Date(0), bindingName: "TRACKER",
    bindings: { DOC: { target: 1 }, AGENT: { target: 2 } } });
};

it("lists what a new chat would start with: the default bindings, and the ambient resources its first turn names", async () => {
  expect(await withImpl(impl => {
    workspace(impl);
    return impl.listChatBindings();
  })).toEqual([
    { name: "TRACKER", target: 10, inherited: true },
    { name: "DOC", target: 1, inherited: true },
    { name: "AGENT", target: 2, inherited: true },
    { target: 3, inherited: true },
  ]);
});

it("lists a legacy binding named GIT under the name the chat's seed would rename it to, as its scope claims it", async () => {
  let [bindings, names] = await withImpl(impl => {
    workspace(impl);
    impl.storage.gadgets.put({ type: "gadget", id: 11, title: "Repo", created: new Date(0), bindingName: "GIT", bindings: {} });
    return [impl.listChatBindings(1), impl.chatScopeNames(1)] as const;
  });
  let renamed = bindings.find(binding => binding.target === 11)?.name;
  expect(renamed).toMatch(/^GIT.+/);
  expect(names.has(renamed!)).toBe(true);
});

it("lists a started chat's seed, not what the workspace has gained since", async () => {
  expect(await withImpl(impl => {
    workspace(impl);
    impl.storage.chatContext.put({ chatId: 1, bindings: { DOC: 1, SKILLS: 3 }, alwaysAvailableCapsuleIds: [3] });
    // Taken in at the chat's next turn, which sends it then.
    impl.storage.gatekeepers.put(connection(4, "Web Search", { type: "ambient", vendorId: "websearch", accountId: 2 }));
    return impl.listChatBindings(1);
  })).toEqual([
    { name: "DOC", target: 1, inherited: true },
    { name: "SKILLS", target: 3, inherited: true },
  ]);
});

it("lists only a spawned chat's configured env, with the ambient resources only where its seed is still to be made", async () => {
  expect(await withImpl(impl => {
    workspace(impl);
    impl.storage.chatContext.put({ chatId: 2, spawnerConfig: { displayName: "Triage", modelId: null, env: { DOC: 1 } } });
    // As the spawner queue makes it: its seed with it, which nothing folds the ambient resources into.
    impl.storage.chatContext.put({ chatId: 3, spawnerConfig: { displayName: "Triage", modelId: null, env: { DOC: 1 } },
      bindings: { DOC: 1 } });
    return [impl.listChatBindings(2), impl.listChatBindings(3)];
  })).toEqual([
    [{ name: "DOC", target: 1, inherited: true }, { target: 3, inherited: true }],
    [{ name: "DOC", target: 1, inherited: true }],
  ]);
});

it("seeds nothing", async () => {
  expect(await withImpl(impl => {
    workspace(impl);
    impl.listChatBindings(5);
    return impl.storage.chatContext.get(5);
  })).toBeUndefined();
});

it("lists what the chat brought in once its name is stamped, and its scratch worktree as its own", async () => {
  expect(await withImpl(impl => {
    workspace(impl);
    impl.storage.gadgets.put({ type: "worktree", id: 12, title: "Scratch", created: new Date(0), chatId: 1 } as never);
    impl.storage.chatContext.put({ chatId: 1, bindings: { DOC: 1, SCRATCH: 12 }, alwaysAvailableCapsuleIds: [],
      scratch: { worktreeId: 12, bindingName: "SCRATCH" } } as never);
    impl.storage.chats.put(message(1, 1, { type: "message", message: "Look", capsules: [{ gatekeeperId: 5, bindingName: "SLIDES" }] }));
    // Not in the agent's env until its turn names it.
    impl.storage.chats.put(message(1, 2, { type: "message", message: "And", capsules: [{ gatekeeperId: 2 }] }));
    return impl.listChatBindings(1);
  })).toEqual([
    { name: "DOC", target: 1, inherited: true },
    { name: "SCRATCH", target: 12, inherited: false },
    { name: "SLIDES", target: 5, inherited: false },
  ]);
});

it("reads the log from its compaction boundary, with what the checkpoint holds from before", async () => {
  expect(await withImpl(impl => {
    workspace(impl);
    impl.storage.gatekeepers.put(connection(6, "Old sheet", google));
    impl.storage.gadgets.put({ type: "worktree", id: 12, title: "Checkout", created: new Date(0), chatId: 1 } as never);
    impl.storage.chatContext.put({ chatId: 1, bindings: { DOC: 1 }, alwaysAvailableCapsuleIds: [] });
    impl.storage.chats.put(message(1, 1, { type: "message", message: "Old", capsules: [{ gatekeeperId: 6, bindingName: "OLD" }] }));
    impl.storage.chatCompactions.put({
      chatId: 1, compactedTo: 2, summary: "summary",
      ...buildCompactionState([], 2, [], undefined),
      // As a real checkpoint holds it: the seed, then what the log brought in.
      chatBindings: [["DOC", { type: "workpiece", id: 1 }], ["SLIDES", { type: "workpiece", id: 5 }]],
    });
    impl.storage.chatMeta.put({ ...impl.storage.chatMeta.get(1)!, compactedTo: 2 });
    impl.storage.chats.put(message(1, 2, { type: "message", message: "Made", toolCalls: [
      { toolName: "createWorktree", input: { bindingName: "CHECKOUT" }, output: { worktreeId: 12 } },
    ] }));
    return impl.listChatBindings(1);
  })).toEqual([
    { name: "DOC", target: 1, inherited: true },
    { name: "SLIDES", target: 5, inherited: false },
    { name: "CHECKOUT", target: 12, inherited: false },
  ]);
});

it("lists nothing for a chat that is not there", async () => {
  expect(await withImpl(impl => {
    workspace(impl);
    return impl.listChatBindings(9);
  })).toEqual([]);
});

it("sends a chat's bindings to its subscribers as they change, once each", async () => {
  let sent: [number, ChatBinding[]][] = [];
  await withInstance(async instance => {
    let impl = instance.impl;
    let ownerId = impl.users.newUniqueId().toString();
    impl.ownerId = ownerId;
    impl.ensureAmbientCapsules = async () => {};
    impl.markListingDirty = () => {};
    workspace(impl);
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    using client = await instance.open(ownerId, "owner-profile", notifyClosed);
    let subscriber = new NativeRpcStub({
      onRpcBroken: () => {},
      streamGeneration: async () => {},
      metadata: async () => {},
      deleted: async () => {},
      message: async () => {},
      changeApplied: async () => {},
      stream: async () => {},
      bindings: async (chatId: number, bindings: ChatBinding[]) => { sent.push([chatId, bindings]); },
    } as never) as unknown as RpcStub<AiChatSubscriber>;
    using _subscription = await client.subscribeToChat(subscriber);
    let settled = () => new Promise(resolve => setTimeout(resolve, 0));

    // Seeded at its first turn.
    impl.storage.chatContext.put({ chatId: 1, bindings: { DOC: 1 }, alwaysAvailableCapsuleIds: [] });
    await settled();
    // Brought in, then named, at the next turn's start, along with its context: sent once.
    let pasted = message(1, 1, { type: "message", message: "Look", capsules: [{ gatekeeperId: 5 }] });
    impl.storage.chats.put(pasted);
    await settled();
    impl.storage.chats.put({ ...pasted, capsules: [{ gatekeeperId: 5, bindingName: "SLIDES" }] } as never);
    impl.storage.chatContext.put({ chatId: 1, bindings: { DOC: 1 }, alwaysAvailableCapsuleIds: [] });
    await settled();
    // Changes nothing it binds.
    impl.storage.chats.put(message(1, 2, { type: "message", message: "Thanks" }));
    impl.storage.chatContext.put({ chatId: 1, bindings: { DOC: 1 }, alwaysAvailableCapsuleIds: [] });
    await settled();
  });
  expect(sent).toEqual([
    [1, [{ name: "DOC", target: 1, inherited: true }]],
    [1, [{ name: "DOC", target: 1, inherited: true }, { name: "SLIDES", target: 5, inherited: false }]],
  ]);
});

it("reads the log's binding stamps as the agent's replay does", () => {
  let env = new ChatEnv([["OLD", { type: "workpiece", id: 1 }]]);
  for (let msg of [
    message(1, 1, { type: "message", message: "", capsules: [{ gatekeeperId: 2, bindingName: "DOC" }, { gatekeeperId: 3 }],
      focus: { gadgetId: 4, bindingName: "FOCUSED" } }),
    message(1, 2, { type: "message", message: "", toolCalls: [
      { toolName: "createGadget", input: { bindingName: "DOC" }, output: { gadgetId: 5 } },
      { toolName: "createWorktree", input: { bindingName: "FAILED" }, error: "no" },
      { toolName: "createExternalResource", input: { bindingName: "UNDERWAY" } },
    ] }),
    message(1, 3, { type: "changes", createdGadgets: [{ gadgetId: 6, bindingName: "OLD" }, { gadgetId: 7, bindingName: "MINE" }] }),
    message(1, 4, { type: "connectionRequest", state: "pending", bindingName: "WAITING" }),
    message(1, 5, { type: "connectionRequest", state: "denied", bindingName: "REFUSED" }),
    message(1, 6, { type: "connectionRequest", state: "accepted", bindingName: "SHEET", gatekeeperId: 8 }),
    message(1, 7, { type: "agentCallback", bindingName: "ARGS" }),
  ]) env.take(msg);
  expect([...env.bindings]).toEqual([
    // Never rebound, but for the name a creation call recorded.
    ["OLD", { type: "workpiece", id: 1 }],
    ["DOC", { type: "workpiece", id: 5 }],
    ["FOCUSED", { type: "workpiece", id: 4 }],
    ["MINE", { type: "workpiece", id: 7 }],
    ["SHEET", { type: "workpiece", id: 8 }],
    ["ARGS", { type: "value", messageSequence: 7 }],
  ]);
  expect([...env.claimed]).toEqual(["WAITING"]);
  expect([...env.reserved]).toEqual(["FAILED", "UNDERWAY"]);
  expect(env.nameOf(5)).toBe("DOC");
});
