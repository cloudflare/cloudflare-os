// The identity each workpiece and chat is allocated with (OverseerImpl.identityOf()), and what a
// persistent handle is refused: a target that has taken its target's id, as after a rollback,
// which puts the id counters back. A handle from before they carried an identity reaches only a
// target from before ids had one.

import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { OverseerDurableObject } from "../src/overseer.js";
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const within = (test: (impl: any, instance: any) => Promise<void> | void) =>
  runInDurableObject(env.TEST_OVERSEER.getByName(`handle-identity-${crypto.randomUUID()}`),
      async (instance: OverseerDurableObject) => { await test((instance as any).impl, instance); });

// Puts the workpiece counter back to `id` and allocates it again, as the first allocation after
// a rollback that discarded what had `id` does.
function reallocate(impl: any, id: number): void {
  impl.storage.nextGatekeeperId.put(id);
  expect(impl.allocateWorkpieceId()).toBe(id);
}

describe("an id's identity", () => {
  it("is given when the id is allocated, to workpieces and chats apart", () => within(impl => {
    let workpiece = impl.allocateWorkpieceId();
    let chat = impl.nextChatId();
    let identities = [impl.identityOf("workpiece", workpiece), impl.identityOf("chat", chat)];

    expect(identities).toStrictEqual([expect.any(String), expect.any(String)]);
    expect(identities[0]).not.toBe(identities[1]);
    // One allocated before ids had an identity has none.
    expect(impl.identityOf("workpiece", workpiece + 1)).toBeUndefined();
    expect(impl.identityOf("chat", chat + 1)).toBeUndefined();
  }));

  it("is another once the id is given out again", () => within(impl => {
    let id = impl.allocateWorkpieceId();
    let first = impl.identityOf("workpiece", id);
    expect(impl.madeFor("workpiece", id, first)).toBe(true);

    reallocate(impl, id);

    expect(impl.identityOf("workpiece", id)).not.toBe(first);
    expect(impl.madeFor("workpiece", id, first)).toBe(false);
  }));

  it("is matched by a handle that carries none only while the id has none", () => within(impl => {
    let id = impl.storage.nextGatekeeperId.get();
    // Allocated before ids had an identity, and named by a handle from before they carried one.
    impl.storage.nextGatekeeperId.put(id + 1);
    expect(impl.madeFor("workpiece", id, undefined)).toBe(true);
    expect(impl.madeFor("workpiece", id, crypto.randomUUID())).toBe(false);

    // A rollback discarded it, and the id is given out again, with an identity now.
    reallocate(impl, id);

    expect(impl.madeFor("workpiece", id, undefined)).toBe(false);
  }));
});

describe("a persistent handle whose target's id was given out again", () => {
  it("does not restore to the gadget that has it now", () => within(impl => {
    let gadgetId = impl.allocateWorkpieceId();
    let gadget = {
      type: "gadget", id: gadgetId, title: "Notes", created: new Date(0), bindingName: "NOTES",
      bindings: {},
    };
    impl.storage.gadgets.put(gadget);
    let kept = { type: "gadget", gadgetId, identity: impl.identityOf("workpiece", gadgetId) };
    expect(() => impl.restore(kept)).not.toThrow();

    // Nor does a handle that carries no identity: this gadget's id was allocated with one.
    let untagged = { type: "gadget", gadgetId };
    expect(() => impl.restore(untagged)).toThrow(`No such gadget: ${gadgetId}`);

    reallocate(impl, gadgetId);

    expect(() => impl.restore(kept)).toThrow(`No such gadget: ${gadgetId}`);
    expect(() => impl.restore(untagged)).toThrow(`No such gadget: ${gadgetId}`);
  }));

  it("restores a gadget from before ids had an identity by a handle from before they carried " +
      "one, until the id is given out again", () => within(impl => {
    let gadgetId = impl.storage.nextGatekeeperId.get();
    impl.storage.nextGatekeeperId.put(gadgetId + 1);
    impl.storage.gadgets.put({
      type: "gadget", id: gadgetId, title: "Notes", created: new Date(0), bindingName: "NOTES",
      bindings: {},
    });
    let untagged = { type: "gadget", gadgetId };
    expect(() => impl.restore(untagged)).not.toThrow();

    reallocate(impl, gadgetId);

    expect(() => impl.restore(untagged)).toThrow(`No such gadget: ${gadgetId}`);
  }));

  it("runs main, as for a deleted chat, when the chat a gadget's stub was minted on has given " +
      "its id to another", () => within(impl => {
    let gadgetId = impl.allocateWorkpieceId();
    impl.storage.gadgets.put({
      type: "gadget", id: gadgetId, title: "Notes", created: new Date(0), bindingName: "NOTES",
      bindings: {},
    });
    let chatId = impl.nextChatId();
    impl.storage.chatMeta.put(
        { id: chatId, title: "Draft", mode: "auto", started: new Date(0), lastActive: new Date(0) });
    // Whatever chat has the id proposes changes to the gadget: only whose id it is decides.
    let branches = vi.spyOn(impl, "branchGadgetIds").mockReturnValue([gadgetId]);
    let kept = {
      type: "gadget", gadgetId, identity: impl.identityOf("workpiece", gadgetId),
      chatId, chatIdentity: impl.identityOf("chat", chatId),
    };
    impl.restore(kept);
    expect(branches).toHaveBeenCalledWith(chatId, expect.objectContaining({ title: "Draft" }));

    // A rollback discarded that chat, and another has been given its id.
    impl.storage.nextChatId.put(chatId);
    expect(impl.nextChatId()).toBe(chatId);
    branches.mockClear();

    expect(() => impl.restore(kept)).not.toThrow();
    expect(branches).not.toHaveBeenCalled();
  }));

  it("does not restore to the connection that has it now", () => within(impl => {
    let gatekeeperId = impl.allocateWorkpieceId();
    let kept =
        { type: "gatekeeper", gatekeeperId, identity: impl.identityOf("workpiece", gatekeeperId) };
    let gone = "This connection has been removed from the workspace.";
    // No connection has the id yet.
    expect(() => impl.restore(kept)).toThrow(gone);

    impl.storage.gatekeepers.put({
      id: gatekeeperId, creationSpec: { type: "ambient", vendorId: "library", accountId: 3 },
    });
    reallocate(impl, gatekeeperId);

    expect(() => impl.restore(kept)).toThrow(gone);
  }));

  it("does not restore to, or call, the agent whose chat has it now", () => within(async impl => {
    impl.ownerId = "owner";
    let chatId = impl.nextChatId();
    impl.storage.chatMeta.put(
        { id: chatId, title: "Run", mode: "auto", started: new Date(0), lastActive: new Date(0) });
    impl.storage.chatContext.put({ chatId, spawnerConfig: {} });
    let agent = { chatId, initiatorUserId: "user", initiatorModelId: null,
        identity: impl.identityOf("chat", chatId) };
    expect(() => impl.restore({ type: "spawnedAgent", ...agent })).not.toThrow();

    // A rollback discarded that chat, and another has been given its id.
    impl.storage.nextChatId.put(chatId);
    expect(impl.nextChatId()).toBe(chatId);

    expect(() => impl.restore({ type: "spawnedAgent", ...agent }))
        .toThrow("This agent's chat has been deleted.");
    await expect(impl.deliverAgentCallback(chatId, "notify", [], "user", null, agent.identity))
        .rejects.toThrow(`No such chatId: ${chatId}`);
  }));
});

// A gadget's bindings are loopbacks its worker holds, which its code can hand on or store.
// A gadget's logs reach the workspace after its worker has run, over a stub that finds whichever
// instance runs by then, and name their chat by its id.
describe("a gadget's logs", () => {
  it("are delivered by the instance that loaded its worker, and dropped by any other",
      () => within(async (impl, instance) => {
    let delivered = vi.spyOn(impl, "deliverGadgetLogs").mockResolvedValue(undefined);
    let logs = [{ timestamp: new Date(), level: "log", message: ["Saved."] }];

    // From a worker an earlier instance loaded, perhaps before a rollback, and from one loaded
    // before tails said which.
    await instance.deliverGadgetLogs(1, logs, impl.streamGeneration - 1);
    await instance.deliverGadgetLogs(1, logs);
    expect(delivered).not.toHaveBeenCalled();

    await instance.deliverGadgetLogs(1, logs, impl.streamGeneration);
    expect(delivered.mock.calls).toStrictEqual([[1, logs]]);
  }));
});

describe("a binding", () => {
  const GONE = "What this binding was made for is no longer in the workspace.";

  it("carries the identities of its target and of its caller's chat and gadget, and opens " +
      "only on what it was made for", () => within(async (impl, instance) => {
    let open = vi.spyOn(impl, "startGatekeeperSession").mockResolvedValue("session");
    let minted = vi.spyOn(impl.ctx.exports, "GatekeeperLoopback").mockReturnValue("loopback");
    let gadgetId = impl.allocateWorkpieceId(), connectionId = impl.allocateWorkpieceId();
    let chatId = impl.nextChatId();
    let target = { type: "gatekeeper", id: connectionId };
    let caller = { from: "gadget", chatId, gadgetId };

    expect(impl.makeBindingLoopback(target, caller)).toBe("loopback");
    let [[{ props }]] = minted.mock.calls as any;
    expect(props.identities).toStrictEqual({
      target: impl.identityOf("workpiece", connectionId), chat: impl.identityOf("chat", chatId),
      gadget: impl.identityOf("workpiece", gadgetId),
    });
    expect(Object.values(props.identities)).toStrictEqual(
        [expect.any(String), expect.any(String), expect.any(String)]);
    let session = (made?: unknown) => instance.startGatekeeperSession(target, caller, made);
    await expect(session(props.identities)).resolves.toBe("session");

    // Another identity for any of the three, or none, as on a binding from before they carried
    // one: what it names by id is not what it was made for.
    for (let name of ["target", "chat", "gadget"]) {
      await expect(session({ ...props.identities, [name]: crypto.randomUUID() }))
          .rejects.toThrow(GONE);
      await expect(session({ ...props.identities, [name]: undefined })).rejects.toThrow(GONE);
    }
    await expect(session()).rejects.toThrow(GONE);
    // A rollback discarded the connection, and another has been given its id.
    reallocate(impl, connectionId);
    await expect(session(props.identities)).rejects.toThrow(GONE);
    expect(open).toHaveBeenCalledTimes(1);
  }));

  it("from before they carried identities opens on what has none", () =>
      within(async (impl, instance) => {
    vi.spyOn(impl, "startGatekeeperSession").mockResolvedValue("session");
    let id = impl.storage.nextGatekeeperId.get();
    impl.storage.nextGatekeeperId.put(id + 1);
    let target = { type: "gatekeeper", id }, caller = { from: "gadget", gadgetId: id };
    expect(impl.bindingIdentities(target, caller)).toStrictEqual(
        { target: undefined, chat: undefined, gadget: undefined });

    await expect(instance.startGatekeeperSession(target, caller)).resolves.toBe("session");
    // What a binding names nothing by is held against nothing.
    await expect(instance.startGatekeeperSession({ type: "git" }, { from: "user" }))
        .resolves.toBe("session");

    reallocate(impl, id);
    await expect(instance.startGatekeeperSession(target, caller)).rejects.toThrow(GONE);
  }));
});
