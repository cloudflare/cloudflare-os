// @vitest-environment node
import { restore } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Gadget, type ChatDelivery, type GadgetEnv } from "../files/server.ts";
import type { GadgetState, GadgetSubscriber } from "../files/lib/protocol.ts";

// The bot's Durable Object over in-memory storage and fake bindings. `cloudflare:workers` is the
// stub vitest.config.ts aliases in, whose base class takes a state that is not a real one.

let data: Map<string, unknown>;
const storage = {
  get: async (keys: string[]) => new Map(keys.filter((key) => data.has(key)).map((key) => [key, structuredClone(data.get(key))])),
  put: async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) data.set(key, structuredClone(value));
  },
};
const hook = { [Symbol.dispose]: vi.fn() };
const restoreStub = vi.fn(async (_params: unknown) => hook);
const ROOM = { id: "spaces/A", name: "Launch room", type: "space" as const, url: "https://chat.google.com/room/A", memberCount: 4, listenAll: true };
const chat = {
  getMetadata: vi.fn(async () => ROOM),
  subscribeNewMessages: vi.fn(async (_hook: unknown) => {}),
};
const run = vi.fn(async (_options: { prompt: string; systemPrompt?: string }) => "Sure!");

/** A gadget over what storage holds, loaded, as the runtime would before its first call. */
async function wake(env: GadgetEnv = { GOOGLE_CHAT_BOT: chat, LLM: { run } }): Promise<Gadget> {
  let loading: Promise<unknown> = Promise.resolve();
  const state = { storage, restore: restoreStub, blockConcurrencyWhile: (load: () => Promise<unknown>) => (loading = load()) };
  const gadget = new Gadget(state as unknown as DurableObjectState, env);
  await loading;
  return gadget;
}

const reply = vi.fn(async (_text: string, _options?: unknown) => {});
const post = vi.fn(async (_text: string, _options?: unknown) => {});
const getThread = vi.fn();

function delivery(info: Partial<ChatDelivery["info"]> = {}): ChatDelivery {
  return {
    info: { id: "m1", spaceId: "spaces/A", threadId: "t1", sender: { name: "Ana", type: "human" }, text: "hello", isReply: false, cards: [], ...info },
    message: { reply },
    conversation: { post, getThread },
  };
}
/** What the last setupHook() had restored for each delivery. */
const registration = () => restoreStub.mock.lastCall![0];
/** Delivers a message the way the hook does: through the target [restore]() makes. */
const receive = async (gadget: Gadget, info: Partial<ChatDelivery["info"]> = {}, params = registration()) =>
  (await gadget[restore](params)).receiveMessage(delivery(info));
/** A gadget whose hook is registered. */
async function setUp(): Promise<Gadget> {
  const gadget = await wake();
  await gadget.setupHook();
  return gadget;
}
/** A gadget set up in the first conversation, which it has answered unprompted. */
async function answering(): Promise<Gadget> {
  const gadget = await setUp();
  await gadget.updateConfig({ listening: { mode: "all", maxRepliesPerWindow: 1 } });
  await receive(gadget);
  expect(data.get("replyTimestamps")).toHaveLength(1);
  return gadget;
}
/** A page's subscriber, as the RPC layer delivers it: a stub that lasts for the call, and can be kept by dup(). */
function subscriber() {
  const kept = { stateChanged: vi.fn(async (_state: GadgetState) => {}), [Symbol.dispose]: vi.fn() };
  return { kept, delivered: { dup: () => kept } as unknown as GadgetSubscriber };
}
/** The thread the model was last given with a message. */
const sentThread = (): unknown => {
  const { thread } = JSON.parse(run.mock.lastCall![0].prompt.split(/<\/?chat_data>/)[1]!) as { thread?: unknown };
  return thread;
};
const outcomes = async (gadget: Gadget) => (await gadget.getActivityPage()).entries.map(({ outcome, reason }) => [outcome, reason]);

beforeEach(() => {
  data = new Map();
  vi.resetAllMocks();
  restoreStub.mockResolvedValue(hook);
  run.mockResolvedValue("Sure!");
  chat.getMetadata.mockResolvedValue(ROOM);
  getThread.mockRejectedValue(new Error("no thread"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("setup", () => {
  it("never registers the hook by waking up, nor asks Google anything", async () => {
    const gadget = await wake();
    await gadget.getState();
    expect(restoreStub).not.toHaveBeenCalled();
    expect(chat.subscribeNewMessages).not.toHaveBeenCalled();
    expect(chat.getMetadata).not.toHaveBeenCalled();
  });

  it("registers a persistent hook, and remembers that and the conversation", async () => {
    await setUp();
    expect(restoreStub).toHaveBeenCalledExactlyOnceWith({ type: "chat-hook", registrationId: expect.any(String) });
    expect(chat.subscribeNewMessages).toHaveBeenCalledExactlyOnceWith(hook);
    expect((await (await wake()).getState()).setup).toMatchObject({ hookRegisteredAt: expect.any(Number), lastDeliveryAt: null, space: { name: "Launch room", type: "space", listenAll: true } });
  });

  it("registers one hook for two clicks at once", async () => {
    const gadget = await wake();
    await Promise.all([gadget.setupHook(), gadget.setupHook()]);
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(1);
  });

  it.each(["setupHook", "ensureHook"] as const)("registers nothing through %s while Google cannot say where, and can be tried again", async (method) => {
    chat.getMetadata.mockRejectedValueOnce(new Error("Google is down"));
    const gadget = await wake();
    await expect(gadget[method]()).rejects.toThrow("Google is down");
    expect(chat.getMetadata).toHaveBeenCalledTimes(1);
    expect(chat.subscribeNewMessages).not.toHaveBeenCalled();
    expect((await gadget.getState()).setup.hookRegisteredAt).toBeNull();
    await gadget[method]();
    expect((await gadget.getState()).setup).toMatchObject({ hookRegisteredAt: expect.any(Number), space: { name: "Launch room" } });
  });

  it("fails without a connection, or if Google Chat refuses the hook, and can be tried again", async () => {
    await expect((await wake({})).setupHook()).rejects.toThrow("Connect a Google Chat Bot");
    chat.subscribeNewMessages.mockRejectedValueOnce(new Error("Refused"));
    const gadget = await wake();
    await expect(gadget.setupHook()).rejects.toThrow("Refused");
    expect((await gadget.getState()).setup.hookRegisteredAt).toBeNull();
    await gadget.setupHook();
    expect((await gadget.getState()).setup.hookRegisteredAt).not.toBeNull();
  });

  it("restores nothing but its hook", async () => {
    const gadget = await wake();
    await expect(gadget[restore]({ type: "other" })).rejects.toThrow(TypeError);
    await expect(gadget[restore](undefined)).rejects.toThrow(TypeError);
  });
});

describe("ensureHook", () => {
  it("registers one hook for all the pages that open at once, along with a click", async () => {
    const gadget = await wake();
    await Promise.all([gadget.ensureHook(), gadget.setupHook(), gadget.ensureHook()]);
    await gadget.ensureHook();
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(1);
    expect(chat.getMetadata).toHaveBeenCalledTimes(1);
  });

  it("leaves a hook that is there alone, where setupHook() adds another", async () => {
    await setUp();
    const gadget = await wake();
    const { setup } = await gadget.getState();
    await gadget.ensureHook();
    expect((await gadget.getState()).setup).toEqual(setup);
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(1);
    await gadget.setupHook();
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(2);
  });

  it("does not swallow a click that asks for another hook while it is still looking", async () => {
    await setUp();
    const gadget = await wake();
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise);
    const both = [gadget.ensureHook(), gadget.setupHook()];
    look.resolve(ROOM);
    await Promise.all(both);
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(2);
  });

  it("registers in another conversation connected since, once", async () => {
    await setUp();
    const old = registration();
    chat.getMetadata.mockResolvedValue({ ...ROOM, id: "spaces/B" });
    const gadget = await wake();
    await Promise.all([gadget.ensureHook(), gadget.ensureHook()]);
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(2);
    expect(registration()).not.toEqual(old);
    expect((await gadget.getState()).setup).toMatchObject({ hookRegisteredAt: expect.any(Number), space: { id: "spaces/B" } });
  });

  it("says why Google Chat refused, and can be tried again", async () => {
    chat.subscribeNewMessages.mockRejectedValueOnce(new Error("Refused"));
    const gadget = await wake();
    await expect(gadget.ensureHook()).rejects.toThrow("Refused");
    expect((await gadget.getState()).setup.hookRegisteredAt).toBeNull();
    await gadget.ensureHook();
    expect((await gadget.getState()).setup.hookRegisteredAt).not.toBeNull();
  });
});

describe("another conversation connected in place of the first", () => {
  const other = { ...ROOM, id: "spaces/B", name: "Support room" };
  const UNREGISTERED = { hookRegisteredAt: null, lastDeliveryAt: null };

  it("is noticed by the first delivery after the restart, which nobody answers", async () => {
    await answering();
    run.mockClear();
    // Connecting another conversation restarts the gadget. Nobody opens its page.
    chat.getMetadata.mockResolvedValue(other);
    const gadget = await wake();
    await receive(gadget, { id: "m2", prompt: "still there?" });
    expect((await gadget.getState()).setup).toMatchObject({ ...UNREGISTERED, space: { name: "Support room" } });
    expect(data.get("replyTimestamps")).toEqual([]);
    expect(data.get("seenIds")).toEqual(["m1"]);
    expect(run).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);

    await receive(gadget, { id: "m3", prompt: "hello?" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("is noticed when the page is opened, with no message and no click", async () => {
    await answering();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = await wake();
    const { kept, delivered } = subscriber();
    await gadget.subscribe(delivered);
    await vi.waitFor(() => expect(kept.stateChanged.mock.lastCall![0].setup).toMatchObject({ ...UNREGISTERED, space: { name: "Support room" } }));
    expect(data.get("replyTimestamps")).toEqual([]);
  });

  it("has to be set up anew once its details are read, and then works", async () => {
    await answering();
    const old = registration();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = await wake();
    await gadget.refreshSpaceMetadata();
    expect((await gadget.getState()).setup).toMatchObject({ ...UNREGISTERED, space: { name: "Support room" } });

    await gadget.setupHook();
    await receive(gadget, { id: "m2", prompt: "still there?" }, old);
    expect((await gadget.getState()).setup).toMatchObject({ hookRegisteredAt: expect.any(Number), lastDeliveryAt: null });
    await receive(gadget, { id: "m3", spaceId: "spaces/B", prompt: "hello?" });
    expect(reply).toHaveBeenCalledTimes(2);
  });

  it("does not get the team notes written for the first, which those written before any keep", async () => {
    const gadget = await wake();
    await gadget.updateConfig({ knowledge: "The launch is on Friday.", heading: "Answer" });
    await gadget.setupHook();
    expect((await gadget.getState()).config.knowledge).toBe("The launch is on Friday.");

    chat.getMetadata.mockResolvedValue(other);
    const moved = await wake();
    await moved.ensureHook();
    expect((await moved.getState()).config).toMatchObject({ knowledge: "", heading: "Answer" });
    await moved.updateConfig({ knowledge: "Refunds take a week." });
    await moved.refreshSpaceMetadata();
    expect((await moved.getState()).config.knowledge).toBe("Refunds take a week.");
  });

  it("refuses notes an open page wrote for the first, once it is found out, and nothing else", async () => {
    await setUp();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = await wake();
    await gadget.ensureHook();
    await expect(gadget.updateConfig({ knowledge: "The launch is on Friday.", heading: "Answer" }, "spaces/A")).rejects.toThrow("Connected conversation changed");
    expect((await gadget.getState()).config).toMatchObject({ knowledge: "", heading: "" });
    await gadget.updateConfig({ heading: "Answer" }, "spaces/A");
    await gadget.updateConfig({ knowledge: "Refunds take a week." }, "spaces/B");
    expect((await gadget.getState()).config).toMatchObject({ knowledge: "Refunds take a week.", heading: "Answer" });
  });

  it("clears notes written for the first that were saved just before it is found out", async () => {
    await setUp();
    const gadget = await wake();
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise);
    const ensuring = gadget.ensureHook();
    await gadget.updateConfig({ knowledge: "The launch is on Friday." }, "spaces/A");
    look.resolve(other);
    await ensuring;
    expect((await gadget.getState()).config.knowledge).toBe("");
  });

  it("starts with an empty log, which open pages hear of, and keeps the log through any other look", async () => {
    const gadget = await answering();
    await gadget.refreshSpaceMetadata();
    const { activityRevision, activityCount } = await gadget.getState();
    expect(activityCount).toBe(1);

    chat.getMetadata.mockResolvedValue(other);
    const moved = await wake();
    const { kept, delivered } = subscriber();
    await moved.subscribe(delivered);
    await vi.waitFor(() => expect(kept.stateChanged.mock.lastCall![0]).toMatchObject({ activityCount: 0, activityRevision: activityRevision + 1 }));
    expect((await (await wake()).getActivityPage()).entries).toEqual([]);
  });

  it.each<[string, "ai" | "all", Array<typeof ROOM>, (answer: PromiseWithResolvers<string>) => void]>([
    ["answered", "all", [other], ({ resolve }) => resolve("Sure!")],
    ["checked", "ai", [other], ({ resolve }) => resolve("NO: small talk")],
    ["failed", "all", [other], ({ reject }) => reject(new Error("503"))],
    ["answered, though the first is back,", "all", [other, ROOM], ({ resolve }) => resolve("Sure!")],
    ["failed, though the first is back,", "all", [other, ROOM], ({ reject }) => reject(new Error("503"))],
  ])("logs and counts nothing of a message from the first that is %s only after the change", async (_how, mode, rooms, settle) => {
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode } });
    const answer = Promise.withResolvers<string>();
    run.mockReturnValueOnce(answer.promise);
    const received = receive(gadget, { text: "a secret of the first room" }).catch(() => {});
    await vi.waitFor(() => expect(run).toHaveBeenCalled());

    for (const room of rooms) {
      chat.getMetadata.mockResolvedValue(room);
      await gadget.refreshSpaceMetadata();
    }
    const { activityRevision } = await gadget.getState();
    settle(answer);
    await received;
    expect(await gadget.getState()).toMatchObject({ activityCount: 0, activityRevision });
    expect(data.get("activity")).toEqual([]);
    expect(data.get("replyTimestamps")).toEqual([]);

    // What is said from now on is logged as ever.
    await gadget.setupHook();
    await receive(gadget, { id: "m2", prompt: "hello?" });
    expect(await outcomes(gadget)).toEqual([["replied", "Mentioned the bot"]]);
  });

  it("does not free the first of its reply limit: a message still being checked there is dropped", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "ai", maxRepliesPerWindow: 1 } });
    const checks = [1, 2].map(() => Promise.withResolvers<string>());
    const answer = Promise.withResolvers<string>();
    for (const { promise } of [...checks, answer]) run.mockReturnValueOnce(promise);
    const received = ["m1", "m2"].map((id) => receive(gadget, { id, text: "help" }));
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    checks[0]!.resolve("YES: a question");
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));

    chat.getMetadata.mockResolvedValue(other);
    await gadget.refreshSpaceMetadata();
    checks[1]!.resolve("YES: a question");
    answer.resolve("Sure!");
    await Promise.all(received);
    expect(run).toHaveBeenCalledTimes(3);
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("is not held to a reply still being written in the first", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "all", maxRepliesPerWindow: 1 } });
    const answer = Promise.withResolvers<string>();
    run.mockReturnValueOnce(answer.promise);
    const received = receive(gadget);
    await vi.waitFor(() => expect(run).toHaveBeenCalled());

    chat.getMetadata.mockResolvedValue(other);
    await gadget.refreshSpaceMetadata();
    await gadget.setupHook();
    await receive(gadget, { id: "m2" });
    answer.resolve("Sure!");
    await received;
    await receive(gadget, { id: "m3" });
    expect(await outcomes(gadget)).toEqual([["ignored", "Cooldown active"], ["replied", "Every message is answered"]]);
  });

  it("starts with no replies counted", async () => {
    await answering();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = await wake();
    await gadget.setupHook();
    // An unprompted reply, which the ones in the first conversation would have used up.
    await receive(gadget, { id: "m2", spaceId: "spaces/B" });
    expect(reply).toHaveBeenCalledTimes(2);
  });
});

describe("updateConfig", () => {
  it("changes nothing when the instructions it expects are not those stored", async () => {
    const gadget = await wake();
    await gadget.updateConfig({ instructions: "Newer" });
    const { config } = await gadget.getState();
    expect(await gadget.updateConfig({ instructions: "Older", heading: "Answer" }, undefined, "Template")).toEqual(config);
    expect((await gadget.getState()).config).toEqual(config);
    expect((await gadget.updateConfig({ instructions: "Older" }, undefined, "Newer")).instructions).toBe("Older");
  });
});

describe("the same conversation connected in the other mode", () => {
  it.each([[false, true], [true, false]])("forgets the hook of the old one, and registers one of its own (Always listening: %j, then %j)", async (before, after) => {
    chat.getMetadata.mockResolvedValue({ ...ROOM, listenAll: before });
    await (await setUp()).updateConfig({ knowledge: "The launch is on Friday." });
    const old = registration();
    chat.getMetadata.mockResolvedValue({ ...ROOM, listenAll: after });
    const gadget = await wake();
    await receive(gadget, { prompt: "hi" }, old);
    expect((await gadget.getState()).setup).toMatchObject({ hookRegisteredAt: null, lastDeliveryAt: null, space: { listenAll: after } });

    await gadget.ensureHook();
    expect(registration()).not.toEqual(old);
    await receive(gadget, { prompt: "hi" }, old);
    expect(reply).not.toHaveBeenCalled();
    await receive(gadget, { prompt: "hi" });
    expect(reply).toHaveBeenCalledTimes(1);
    expect((await gadget.getState()).config.knowledge).toBe("The launch is on Friday.");
  });
});

describe("the connected conversation", () => {
  it("is checked once after each start, for all that arrives", async () => {
    await setUp();
    const gadget = await wake();
    chat.getMetadata.mockClear();
    await Promise.all(["a", "b", "c"].map((id) => receive(gadget, { id, prompt: "hi" })));
    await receive(gadget, { id: "d", prompt: "hi" });
    expect(chat.getMetadata).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledTimes(4);
  });

  it("is not assumed while it cannot be checked: the delivery fails, and its retry is answered", async () => {
    await setUp();
    const gadget = await wake();
    chat.getMetadata.mockRejectedValueOnce(new Error("503 secret"));
    await expect(receive(gadget, { prompt: "hi" })).rejects.toThrow("Could not check which conversation is connected");
    expect(run).not.toHaveBeenCalled();
    expect((await gadget.getState()).setup.lastDeliveryAt).toBeNull();
    await receive(gadget, { prompt: "hi" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("is needed for an answer: with none connected, a delivery is dropped", async () => {
    await setUp();
    await receive(await wake({ LLM: { run } }), { prompt: "hi" });
    expect(run).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });
});

describe("a hook registered again in the same conversation", () => {
  it("shares the first one's id, so that the bot answers through either, and once", async () => {
    await answering();
    const old = registration();
    const gadget = await wake();
    await gadget.setupHook();
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(2);
    expect(registration()).toEqual(old);
    expect((await gadget.getState()).setup.lastDeliveryAt).not.toBeNull();
    for (const params of [old, registration()]) await receive(gadget, { id: "m2", prompt: "hi" }, params);
    expect(reply).toHaveBeenCalledTimes(2);
    // The reply limit is as it was.
    await receive(gadget, { id: "m3" });
    expect(reply).toHaveBeenCalledTimes(2);
  });

  it("needs nothing of Google where the conversation is known already", async () => {
    const gadget = await answering();
    const old = registration();
    chat.getMetadata.mockRejectedValue(new Error("Google is down"));
    await gadget.setupHook();
    expect(registration()).toEqual(old);
    expect(data.get("replyTimestamps")).toHaveLength(1);
    expect((await gadget.getState()).setup.space?.name).toBe("Launch room");
  });

  it("goes by a refresh that succeeds while its own look at the conversation fails", async () => {
    await answering();
    const old = registration();
    const gadget = await wake();
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise);
    const registering = gadget.setupHook();
    await gadget.refreshSpaceMetadata();
    look.reject(new Error("Google is down"));
    await registering;
    expect(registration()).toEqual(old);
    expect(data.get("replyTimestamps")).toHaveLength(1);
    expect((await gadget.getState()).setup.space?.name).toBe("Launch room");
  });

  it("changes nothing if Google Chat refuses it", async () => {
    const gadget = await setUp();
    const { setup } = await gadget.getState();
    chat.subscribeNewMessages.mockRejectedValueOnce(new Error("Refused"));
    await expect(gadget.setupHook()).rejects.toThrow("Refused");
    expect((await gadget.getState()).setup).toEqual(setup);
    await receive(gadget, { prompt: "hi" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("is the only way in: a hook registered by other means is not heard", async () => {
    const gadget = await setUp();
    for (const params of [{ type: "chat-hook" }, { type: "chat-hook", registrationId: null }]) await receive(gadget, { prompt: "hi" }, params);
    expect(reply).not.toHaveBeenCalled();
  });
});

describe("an @mention", () => {
  it("is answered in its thread, with the card options, whatever the listening rules say", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ heading: "Answer", listening: { mode: "keywords", keywords: [], maxRepliesPerWindow: 1 } });
    await receive(gadget, { prompt: "what now?", text: "@App what now?", isReply: true });
    await receive(gadget, { id: "m2", prompt: "and then?", isReply: true });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![0].prompt).toContain("what now?");
    expect(reply).toHaveBeenCalledWith("Sure!", { heading: { title: "Answer" } });
    expect(reply).toHaveBeenCalledTimes(2);
    expect(post).not.toHaveBeenCalled();
    expect((await gadget.getState()).setup.lastDeliveryAt).not.toBeNull();
  });

  it("is answered in the conversation where there are no threads", async () => {
    await receive(await setUp(), { prompt: "hi", threadId: undefined });
    expect(post).toHaveBeenCalledExactlyOnceWith("Sure!", {});
    expect(reply).not.toHaveBeenCalled();
  });

  it("is answered knowing its thread, including the bot's own cards, but not itself", async () => {
    const batches = [
      [],
      [{ info: { id: "m1", text: "what now?", cards: [] } }, { info: { id: "m0", text: "", cards: [{ text: "Earlier answer" }], sender: { type: "app" } } }],
      [{ info: { id: "l", text: "First question", cards: [], sender: { name: "Bo", type: "human" } } }],
      null,
    ];
    const dispose = vi.fn();
    getThread.mockResolvedValue({ thread: { listMessages: async () => ({ next: async () => batches.shift(), [Symbol.dispose]: dispose }) }, [Symbol.dispose]: dispose });
    await receive(await setUp(), { prompt: "what now?" });
    const { prompt } = run.mock.calls[0]![0];
    expect(sentThread()).toEqual([{ sender: "Bo", text: "First question" }, { sender: "App", text: "Earlier answer" }]);
    expect(prompt.match(/what now\?/g)).toHaveLength(1);
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it("is answered even if its thread cannot be read", async () => {
    await receive(await setUp(), { prompt: "hi" });
    expect(getThread).toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
  });
});

describe("a delivery that is repeated", () => {
  it("is answered once, by a gadget that slept in between too", async () => {
    await receive(await setUp(), { prompt: "hi" });
    await receive(await wake(), { prompt: "hi" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("is answered once when both arrive together, and both wait for the answer", async () => {
    const answer = Promise.withResolvers<string>();
    run.mockReturnValue(answer.promise);
    const gadget = await setUp();
    const both = [receive(gadget, { prompt: "hi" }), receive(gadget, { prompt: "hi" })];
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    answer.resolve("Hello");
    await Promise.all(both);
    expect(run).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the model fails", "Model request failed", () => run.mockRejectedValueOnce(new Error("503 {\"prompt\":\"secret\"}"))],
    ["the model says nothing", "The AI model returned an empty reply", () => run.mockResolvedValueOnce(" ")],
    ["posting fails", "Could not queue Google Chat reply", () => reply.mockRejectedValueOnce(new Error("Quota for secret"))],
  ])("is retried after %s, and seen only then", async (_what, reason, fail) => {
    fail();
    const gadget = await setUp();
    await expect(receive(gadget, { prompt: "hi" })).rejects.toThrow(reason);
    expect(data.get("seenIds") ?? []).toEqual([]);
    expect(await outcomes(gadget)).toEqual([["error", reason]]);

    await receive(gadget, { prompt: "hi" });
    expect(data.get("seenIds")).toEqual(["m1"]);
    expect(await outcomes(gadget)).toEqual([["replied", "Mentioned the bot"], ["error", reason]]);
    // Nothing about the failure was said in the chat, nor what the provider said anywhere.
    expect(reply.mock.calls.every(([text]) => text === "Sure!")).toBe(true);
    expect(JSON.stringify([[...data], vi.mocked(console.error).mock.calls])).not.toContain("secret");
  });
});

describe("an overheard message", () => {
  it("that no rule lets through is ignored in silence, without a model, and not looked at again", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "keywords", keywords: ["deploy"] } });
    await receive(gadget, { text: "lunch?" });
    await receive(gadget, { text: "lunch?" });
    expect(run).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(data.get("seenIds")).toEqual(["m1"]);
    expect(await outcomes(gadget)).toEqual([["ignored", "No keyword matched"]]);
  });

  it("is answered if the AI check says so, and ignored if not", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "ai" } });
    run.mockResolvedValueOnce("NO: small talk");
    await receive(gadget, { text: "morning!" });
    expect(reply).not.toHaveBeenCalled();

    run.mockResolvedValueOnce("YES: a question");
    await receive(gadget, { id: "m2", text: "how do I deploy?" });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(await outcomes(gadget)).toEqual([["replied", "AI check: a question"], ["ignored", "AI check: small talk"]]);
  });

  it("is held to the reply limit, even when many arrive at once, though @mentions are not", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "ai", maxRepliesPerWindow: 2 } });
    run.mockResolvedValue("YES: relevant");
    await Promise.all(["a", "b", "c", "d"].map((id) => receive(gadget, { id, text: "help" })));
    expect(reply).toHaveBeenCalledTimes(2);
    expect((await outcomes(gadget)).filter(([, reason]) => reason === "Cooldown active")).toHaveLength(2);
    await receive(gadget, { id: "e", prompt: "help" });
    expect(reply).toHaveBeenCalledTimes(3);
  });

  it("whose answer failed leaves its place in the limit to the retry", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "all", maxRepliesPerWindow: 1 } });
    reply.mockRejectedValueOnce(new Error("Quota"));
    await expect(receive(gadget, { text: "help" })).rejects.toThrow();
    await receive(gadget, { text: "help" });
    expect(await outcomes(gadget)).toEqual([["replied", "Every message is answered"], ["error", "Could not queue Google Chat reply"]]);
  });
});

describe("a paused bot", () => {
  it("answers nothing, asks no model, and has seen what arrived once it is resumed", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ paused: true, listening: { mode: "all" } });
    await receive(gadget, { prompt: "hi" });
    await receive(gadget, { id: "m2", text: "help" });
    expect(await outcomes(gadget)).toEqual([["ignored", "Bot is paused"], ["ignored", "Bot is paused"]]);
    expect(data.get("seenIds")).toEqual(["m1", "m2"]);
    expect(data.has("replyTimestamps")).toBe(false);

    await gadget.updateConfig({ paused: false });
    await receive(gadget, { prompt: "hi" });
    for (const call of [run, reply, post]) expect(call).not.toHaveBeenCalled();
    await receive(gadget, { id: "m3", prompt: "hi again" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("leaves what arrived while paused unanswered, though it is resumed before the conversation is checked", async () => {
    await (await setUp()).updateConfig({ paused: true });
    const gadget = await wake();
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise);
    const received = receive(gadget, { prompt: "hi" });
    await vi.waitFor(() => expect(chat.getMetadata).toHaveBeenCalledTimes(2));
    await gadget.updateConfig({ paused: false });
    look.resolve(ROOM);
    await received;
    for (const call of [run, reply, post]) expect(call).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toEqual([["ignored", "Bot is paused"]]);
    expect(data.get("seenIds")).toEqual(["m1"]);
  });

  it("asks for no retry, which could come once it is resumed, when the conversation cannot be checked", async () => {
    await (await setUp()).updateConfig({ paused: true });
    const gadget = await wake();
    chat.getMetadata.mockRejectedValueOnce(new Error("Google is down"));
    await receive(gadget, { prompt: "hi" });
    for (const call of [run, reply, post]) expect(call).not.toHaveBeenCalled();
    expect((await gadget.getState()).setup.lastDeliveryAt).toBeNull();
    expect(await outcomes(gadget)).toEqual([]);
  });

  it("drops a reply that was being written when it was paused, without counting it", async () => {
    const answer = Promise.withResolvers<string>();
    run.mockReturnValueOnce(answer.promise);
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "all", maxRepliesPerWindow: 1 } });
    const received = receive(gadget, { text: "help" });
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    await gadget.updateConfig({ paused: true });
    answer.resolve("Sure!");
    await received;
    expect(reply).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toEqual([["ignored", "Bot is paused"]]);
    expect(data.get("seenIds")).toEqual(["m1"]);

    await gadget.updateConfig({ paused: false });
    await receive(gadget, { id: "m2", text: "help" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("drops a reply that was paused and resumed while still being written", async () => {
    const answer = Promise.withResolvers<string>();
    run.mockReturnValueOnce(answer.promise);
    const gadget = await setUp();
    const received = receive(gadget, { prompt: "hi" });
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    await gadget.updateConfig({ paused: true });
    await gadget.updateConfig({ paused: false });
    answer.resolve("Sure!");
    await received;
    expect(reply).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toEqual([["ignored", "Bot is paused"]]);
  });

  it.each([
    ["the model fails to answer", { prompt: "hi" }],
    ["the AI check fails", { text: "help" }],
  ])("never answers what it was working on when it was paused, though %s and it is resumed before the retry", async (_what, info) => {
    const answer = Promise.withResolvers<string>();
    run.mockReturnValueOnce(answer.promise);
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "ai" } });
    const received = receive(gadget, info);
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    await gadget.updateConfig({ paused: true });
    await gadget.updateConfig({ paused: false });
    answer.reject(new Error("503"));
    await received;
    expect(await outcomes(gadget)).toEqual([["ignored", "Bot is paused"]]);
    expect(data.get("seenIds")).toEqual(["m1"]);

    await receive(gadget, info);
    expect(run).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toHaveLength(1);
  });

  it("never answers it either when dropping it could not be stored, and the bot restarts before the retry", async () => {
    const answer = Promise.withResolvers<string>();
    run.mockReturnValueOnce(answer.promise);
    const gadget = await setUp();
    const received = receive(gadget, { prompt: "hi" });
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    await gadget.updateConfig({ paused: true });
    await gadget.updateConfig({ paused: false });
    vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("Storage is down"));
    answer.resolve("Sure!");
    await expect(received).rejects.toThrow("Storage is down");

    await receive(await wake(), { prompt: "hi" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    expect(data.get("seenIds")).toEqual(["m1"]);
  });

  it("never logs a message as ignored once its reply is queued, though storing that fails", async () => {
    const gadget = await setUp();
    reply.mockImplementationOnce(async () => {
      await gadget.updateConfig({ paused: true });
      vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("Storage is down"));
    });
    await expect(receive(gadget, { prompt: "hi" })).rejects.toThrow("Storage is down");
    expect(reply).toHaveBeenCalledTimes(1);
    expect(await outcomes(gadget)).toEqual([["error", "Storage is down"], ["replied", "Mentioned the bot"]]);
  });

  it("never logs a message as ignored when posting its reply fails while it is paused", async () => {
    const gadget = await setUp();
    reply.mockImplementationOnce(async () => {
      await gadget.updateConfig({ paused: true });
      throw new Error("Quota");
    });
    await expect(receive(gadget, { prompt: "hi" })).rejects.toThrow("Could not queue Google Chat reply");
    expect(await outcomes(gadget)).toEqual([["error", "Could not queue Google Chat reply"]]);
    // Its reply was on its way, so pausing did not drop it.
    expect(data.get("seenIds") ?? []).toEqual([]);
  });

  it("can still be tried in the simulator, which says that it is paused", async () => {
    const gadget = await wake();
    await gadget.updateConfig({ paused: true });
    const notice = { label: "Bot is paused in Google Chat (preview still runs)", passed: "info" };
    expect(await gadget.testMessage({ text: "hi", mode: "mention", inThread: false }))
      .toMatchObject({ outcome: "replied", replyText: "Sure!", decisionSteps: [notice, { label: "Mentioned the bot" }] });
  });
});

describe("the activity log", () => {
  it("keeps the last 100 messages, newest first, in pages, until it is cleared", async () => {
    const gadget = await setUp();
    for (let i = 1; i <= 103; i++) await receive(gadget, { id: `m${i}`, prompt: `question ${i}` });
    const first = await gadget.getActivityPage();
    expect(first).toMatchObject({ page: 1, pageSize: 10, total: 100, totalPages: 10 });
    expect(first.entries[0]).toMatchObject({ outcome: "replied", sender: "Ana", prompt: "question 103", reply: "Sure!" });
    expect((await gadget.getActivityPage(10)).entries.at(-1)!.prompt).toBe("question 4");
    // A message that left the log is still known.
    await receive(gadget, { id: "m1", prompt: "question 1" });
    expect(reply).toHaveBeenCalledTimes(103);

    const { activityRevision } = await gadget.getState();
    await gadget.clearActivity();
    expect(await gadget.getState()).toMatchObject({ activityRevision: activityRevision + 1, activityCount: 0 });
    expect((await (await wake()).getActivityPage()).total).toBe(0);
  });

  it("is filtered by outcome, and tells a reply in a thread from a message that starts one", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "keywords", keywords: [] } });
    await receive(gadget, { prompt: "hi", isReply: true });
    await receive(gadget, { id: "m2", text: "lunch?" });
    const { entries, total, counts } = await gadget.getActivityPage(1, 10, "ignored");
    expect(entries).toMatchObject([{ prompt: "lunch?", inThread: false }]);
    expect({ total, counts }).toEqual({ total: 1, counts: { all: 2, replied: 1, ignored: 1, error: 0 } });
    expect((await gadget.getActivityPage(1, 10, "replied")).entries).toMatchObject([{ prompt: "hi", inThread: true }]);
    expect((await gadget.getActivityPage(1, 10, "nonsense" as never)).total).toBe(2);
  });
});

describe("a logged message", () => {
  it.each([[300, false], [301, true]])("of %i characters says whether it was shortened: %j", async (length, promptClipped) => {
    const gadget = await setUp();
    await receive(gadget, { prompt: "x".repeat(length) });
    const [entry] = (await gadget.getActivityPage()).entries;
    expect(entry).toMatchObject({ promptClipped });
    expect(entry!.prompt).toHaveLength(300);
  });
});

describe("testMessage", () => {
  it("runs the same rules and model, and touches neither Google Chat nor the log", async () => {
    const touched = vi.fn();
    const untouchable = new Proxy({}, { get: touched }) as NonNullable<GadgetEnv["GOOGLE_CHAT_BOT"]>;
    const gadget = await wake({ GOOGLE_CHAT_BOT: untouchable, LLM: { run } });
    await gadget.updateConfig({ notice: "AI", listening: { mode: "ai" } });

    expect(await gadget.testMessage({ text: " hi ", mode: "mention", inThread: true }))
      .toMatchObject({ outcome: "replied", replyText: "Sure!", cardOptions: { notice: "AI" }, decisionSteps: [{ passed: true }] });
    run.mockResolvedValueOnce("NO: chatter");
    const ignored = await gadget.testMessage({ text: "hi", mode: "overheard", inThread: false });
    expect(ignored).toMatchObject({ outcome: "ignored", reason: "AI check: chatter", replyText: "" });
    expect(ignored.decisionSteps.at(-1)).toEqual({ label: "AI check: chatter", passed: false });
    run.mockRejectedValueOnce(new Error("503 {\"prompt\":\"secret\"}"));
    expect(await gadget.testMessage({ text: "hi", mode: "mention", inThread: false })).toMatchObject({ outcome: "error", reason: "Model request failed" });

    expect(touched).not.toHaveBeenCalled();
    expect((await gadget.getActivityPage()).total).toBe(0);
    expect((await gadget.getState()).setup.lastDeliveryAt).toBeNull();
  });
});

describe("testMessage's earlier thread message", () => {
  const input = { text: "What shipped?", mode: "mention" as const, inThread: true, threadContext: " We shipped v2.4. " };

  it("is given to the model as the thread, held to its limit", async () => {
    const gadget = await wake();
    const { decisionSteps } = await gadget.testMessage(input);
    expect(sentThread()).toEqual([{ sender: "Teammate", text: "We shipped v2.4." }]);
    expect(decisionSteps.at(-1)).toEqual({ label: "Included earlier thread message", passed: true });
    await gadget.testMessage({ ...input, threadContext: "x".repeat(1500) });
    expect(sentThread()).toEqual([{ sender: "Teammate", text: "x".repeat(1000) }]);
  });

  it("is left out, and said to be, when the bot does not read threads", async () => {
    const gadget = await wake();
    await gadget.updateConfig({ includeThreadContext: false });
    const { outcome, decisionSteps } = await gadget.testMessage(input);
    expect(outcome).toBe("replied");
    expect(sentThread()).toBeUndefined();
    expect(decisionSteps.at(-1)).toEqual({ label: "Thread context is off in Studio", passed: false });
  });

  it.each([{ inThread: false }, { threadContext: "  " }])("does not count with %j", async (patch) => {
    const { decisionSteps } = await (await wake()).testMessage({ ...input, ...patch });
    expect(sentThread()).toBeUndefined();
    expect(decisionSteps).toEqual([{ label: "Mentioned the bot", passed: true }]);
  });
});

describe("what the page asks for", () => {
  it("opens a page while Google cannot be asked, and asks nothing before there is a hook", async () => {
    await (await wake()).subscribe(subscriber().delivered);
    expect(chat.getMetadata).not.toHaveBeenCalled();
    await setUp();
    chat.getMetadata.mockRejectedValue(new Error("Google is down"));
    const { kept, delivered } = subscriber();
    await (await wake()).subscribe(delivered);
    await vi.waitFor(() => expect(kept.stateChanged).toHaveBeenCalledTimes(1));
    expect(kept.stateChanged.mock.lastCall![0].setup).toMatchObject({ hookRegisteredAt: expect.any(Number), space: { name: "Launch room" } });
  });

  it("tells an open page the state at once and on every change, until its lease is disposed", async () => {
    const gadget = await wake();
    const { kept, delivered } = subscriber();
    const lease = await gadget.subscribe(delivered);
    await vi.waitFor(() => expect(kept.stateChanged).toHaveBeenCalledTimes(1));
    expect(kept.stateChanged).toHaveBeenLastCalledWith(await gadget.getState());
    await gadget.updateConfig({ heading: "One" });
    await vi.waitFor(() => expect(kept.stateChanged.mock.lastCall![0].config.heading).toBe("One"));

    lease[Symbol.dispose]();
    await gadget.updateConfig({ heading: "Two" });
    expect(kept.stateChanged).toHaveBeenCalledTimes(2);
    expect(kept[Symbol.dispose]).toHaveBeenCalledTimes(1);
  });

  it("lets go of a page it can no longer reach, and still tells the others", async () => {
    const gadget = await wake();
    const [gone, open] = [subscriber(), subscriber()];
    gone.kept.stateChanged.mockRejectedValue(new Error("gone"));
    const lease = await gadget.subscribe(gone.delivered);
    await gadget.subscribe(open.delivered);
    await vi.waitFor(() => expect(gone.kept[Symbol.dispose]).toHaveBeenCalledTimes(1));

    await gadget.updateConfig({ heading: "One" });
    await vi.waitFor(() => expect(open.kept.stateChanged.mock.lastCall![0].config.heading).toBe("One"));
    expect(gone.kept.stateChanged).toHaveBeenCalledTimes(1);
    // Its lease ends later, with nothing left to release.
    lease[Symbol.dispose]();
    expect(gone.kept[Symbol.dispose]).toHaveBeenCalledTimes(1);
  });

  it("offers no way to pass off a message as Google Chat's", async () => {
    const methods = Object.getOwnPropertyNames(Gadget.prototype).filter((name) => name !== "constructor");
    expect(methods.toSorted()).toEqual(["clearActivity", "ensureHook", "getActivityPage", "getState", "refreshSpaceMetadata", "setupHook", "subscribe", "testMessage", "updateConfig"]);
  });
});
