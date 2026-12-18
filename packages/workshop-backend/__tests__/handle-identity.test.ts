// The identity each workpiece and chat is allocated with (OverseerImpl.identityOf()), and what a
// persistent handle that carries one is refused: a target that has taken its target's id, as
// after a rollback, which puts the id counters back.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { OverseerDurableObject } from "../src/overseer.js";
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const within = (test: (impl: any) => Promise<void> | void) =>
  runInDurableObject(env.TEST_OVERSEER.getByName(`handle-identity-${crypto.randomUUID()}`),
      async (instance: OverseerDurableObject) => { await test((instance as any).impl); });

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
    // A handle that carries none, from before they carried one, is taken on its id.
    expect(impl.madeFor("workpiece", id, undefined)).toBe(true);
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

    reallocate(impl, gadgetId);

    expect(() => impl.restore(kept)).toThrow(`No such gadget: ${gadgetId}`);
    expect(() => impl.restore({ type: "gadget", gadgetId })).not.toThrow();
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
