// @vitest-environment node
import { restore } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Gadget, type ChatDelivery, type GadgetEnv } from "../files/server.ts";
import { setupPhase } from "../files/lib/bot.ts";
import type { GadgetState, GadgetSubscriber } from "../files/lib/protocol.ts";

// The bot's Durable Object over in-memory storage and fake bindings. `cloudflare:workers` is the
// stub vitest.config.ts aliases in, whose base class takes a state that is not a real one.

let data: Map<string, unknown>;
const kv = {
  get: (key: string) => structuredClone(data.get(key)),
  put: (key: string, value: unknown) => void data.set(key, structuredClone(value)),
};
const storage = {
  kv,
  transactionSync: (run: () => void) => {
    const before = new Map(data);
    try {
      run();
    } catch (error) {
      data = before;
      throw error;
    }
  },
};
const hook = { [Symbol.dispose]: vi.fn() };
const restoreStub = vi.fn(async (_params: unknown) => hook);
const ROOM = {
  id: "spaces/A", name: "Launch room", type: "space" as const, url: "https://chat.google.com/room/A", memberCount: 4,
  bot: { connectionId: "conn1", appName: "cfos-staging", botName: "Release Bot", slug: "release-bot", listenAll: true },
};
/** What storage holds of a conversation. */
type StoredRoom = { knowledge: string; activity: unknown[]; replyTimestamps: number[]; seenIds: string[] };
const room = (id = "spaces/A") => (data.get(`room:${id}`) ?? { knowledge: "", activity: [], replyTimestamps: [], seenIds: [] }) as StoredRoom;
const chat = {
  getMetadata: vi.fn(async () => ROOM),
  subscribeNewMessages: vi.fn(async (_hook: unknown) => {}),
};
const run = vi.fn(async (_options: { prompt: string; systemPrompt?: string }) => "Sure!");

/** A gadget over what storage holds, before it has asked Google which conversation is connected. */
const wake = (env: GadgetEnv = { GOOGLE_CHAT_BOT: chat, LLM: { run } }) => new Gadget({ storage, restore: restoreStub } as unknown as DurableObjectState, env);
/** A gadget that knows which conversation is connected. */
async function settled(): Promise<Gadget> {
  const gadget = wake();
  await gadget.refreshSpaceMetadata();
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
  const gadget = wake();
  await gadget.setupHook();
  return gadget;
}
/** A gadget set up in the first conversation, which it has answered unprompted. */
async function answering(): Promise<Gadget> {
  const gadget = await setUp();
  await gadget.updateConfig({ listening: { mode: "all", maxRepliesPerWindow: 1 } });
  await receive(gadget);
  expect(room().replyTimestamps).toHaveLength(1);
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
afterEach(() => void vi.useRealTimers());

describe("setup", () => {
  it("never registers the hook by waking up, nor asks Google anything", async () => {
    const gadget = wake();
    await gadget.getState();
    expect(restoreStub).not.toHaveBeenCalled();
    expect(chat.subscribeNewMessages).not.toHaveBeenCalled();
    expect(chat.getMetadata).not.toHaveBeenCalled();
  });

  it("registers a persistent hook, and remembers that and the conversation", async () => {
    await setUp();
    expect(restoreStub).toHaveBeenCalledExactlyOnceWith({ type: "chat-hook", registrationId: expect.any(String) });
    expect(chat.subscribeNewMessages).toHaveBeenCalledExactlyOnceWith(hook);
    expect((await (await settled()).getState()).setup).toMatchObject({ hookRegisteredAt: expect.any(Number), lastDeliveryAt: null, space: { connectionId: "conn1", name: "Launch room", type: "space", listenAll: true, appName: "cfos-staging", botName: "Release Bot", slug: "release-bot" } });
  });

  it("registers one hook for two clicks at once", async () => {
    const gadget = wake();
    await Promise.all([gadget.setupHook(), gadget.setupHook()]);
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(1);
  });

  it.each(["setupHook", "ensureHook"] as const)("registers nothing through %s while Google cannot say where, and can be tried again", async (method) => {
    chat.getMetadata.mockRejectedValueOnce(new Error("Google is down"));
    const gadget = wake();
    await expect(gadget[method]()).rejects.toThrow("Google is down");
    expect(chat.getMetadata).toHaveBeenCalledTimes(1);
    expect(chat.subscribeNewMessages).not.toHaveBeenCalled();
    expect((await gadget.getState()).setup.hookRegisteredAt).toBeNull();
    await gadget[method]();
    expect((await gadget.getState()).setup).toMatchObject({ hookRegisteredAt: expect.any(Number), space: { name: "Launch room" } });
  });

  it("fails without a connection, or if Google Chat refuses the hook, and can be tried again", async () => {
    await expect(wake({}).setupHook()).rejects.toThrow("Connect a Google Chat Bot");
    chat.subscribeNewMessages.mockRejectedValueOnce(new Error("Refused"));
    const gadget = wake();
    await expect(gadget.setupHook()).rejects.toThrow("Refused");
    expect((await gadget.getState()).setup.hookRegisteredAt).toBeNull();
    await gadget.setupHook();
    expect((await gadget.getState()).setup.hookRegisteredAt).not.toBeNull();
  });

  it("restores nothing but its hook", async () => {
    const gadget = wake();
    await expect(gadget[restore]({ type: "other" })).rejects.toThrow(TypeError);
    await expect(gadget[restore](undefined)).rejects.toThrow(TypeError);
  });
});

describe("ensureHook", () => {
  it("registers one hook for all the pages that open at once, along with a click", async () => {
    const gadget = wake();
    await Promise.all([gadget.ensureHook(), gadget.setupHook(), gadget.ensureHook()]);
    await gadget.ensureHook();
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(1);
    expect(chat.getMetadata).toHaveBeenCalledTimes(1);
  });

  it("leaves a hook that is there alone, where setupHook() adds another", async () => {
    const { setup } = await (await setUp()).getState();
    const gadget = wake();
    await gadget.ensureHook();
    expect((await gadget.getState()).setup).toEqual(setup);
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(1);
    await gadget.setupHook();
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(2);
  });

  it("does not swallow a click that asks for another hook while it is still looking", async () => {
    await setUp();
    const gadget = wake();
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
    chat.getMetadata.mockResolvedValue({ ...ROOM, id: "spaces/B", bot: { ...ROOM.bot, connectionId: "conn2" } });
    const gadget = wake();
    await Promise.all([gadget.ensureHook(), gadget.ensureHook()]);
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(2);
    expect(registration()).not.toEqual(old);
    expect((await gadget.getState()).setup).toMatchObject({ hookRegisteredAt: expect.any(Number), space: { id: "spaces/B" } });
  });

  it("says why Google Chat refused, and can be tried again", async () => {
    chat.subscribeNewMessages.mockRejectedValueOnce(new Error("Refused"));
    const gadget = wake();
    await expect(gadget.ensureHook()).rejects.toThrow("Refused");
    expect((await gadget.getState()).setup.hookRegisteredAt).toBeNull();
    await gadget.ensureHook();
    expect((await gadget.getState()).setup.hookRegisteredAt).not.toBeNull();
  });
});

/** Registers a hook whose final storage write fails, then returns the restarted gadget. */
async function restartedAfterInterruptedRegistration(): Promise<Gadget> {
  const failing = vi.spyOn(kv, "put");
  chat.subscribeNewMessages.mockImplementationOnce(async () => void failing.mockImplementation(() => { throw new Error("Storage is down"); }));
  await expect(wake().ensureHook()).rejects.toThrow("Storage is down");
  failing.mockRestore();
  const gadget = await settled();
  expect((await gadget.getState()).setup.hookRegisteredAt).toBeNull();
  return gadget;
}

describe("a registration cut short once Google Chat has the hook", () => {
  it("is completed by the first message through that hook, which is answered", async () => {
    const gadget = await restartedAfterInterruptedRegistration();
    await receive(gadget, { prompt: "hi" });
    expect(reply).toHaveBeenCalledTimes(1);
    const { setup } = await (await settled()).getState();
    expect(setup.hookRegisteredAt).not.toBeNull();
    expect(setupPhase(setup)).toBe("active");
    await gadget.ensureHook();
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(1);
  });

  it("is tried again by ensureHook() with the same id, so that either hook works", async () => {
    const gadget = await restartedAfterInterruptedRegistration();
    const first = registration();
    await gadget.ensureHook();
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(2);
    expect(registration()).toEqual(first);
    expect((await gadget.getState()).setup.hookRegisteredAt).not.toBeNull();
  });

  it("stays completed by a message that arrives while it is tried again", async () => {
    const gadget = await restartedAfterInterruptedRegistration();
    const subscribing = Promise.withResolvers<void>();
    chat.subscribeNewMessages.mockReturnValueOnce(subscribing.promise);
    const retry = gadget.ensureHook();
    await vi.waitFor(() => expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(2));
    await receive(gadget, { prompt: "hi" });
    vi.setSystemTime(Date.now() + 1000);
    subscribing.resolve();
    await retry;
    expect(setupPhase((await gadget.getState()).setup)).toBe("active");

    // One that is asked for still waits for a message of its own.
    await gadget.setupHook();
    expect(setupPhase((await gadget.getState()).setup)).toBe("registered");
  });
});

describe("another conversation connected in place of the first", () => {
  const other = { ...ROOM, id: "spaces/B", name: "Support room", bot: { ...ROOM.bot, connectionId: "conn2" } };
  const UNREGISTERED = { hookRegisteredAt: null, lastDeliveryAt: null };

  it("is noticed by the first delivery after the restart, which nobody answers", async () => {
    await answering();
    run.mockClear();
    // Connecting another conversation restarts the gadget. Nobody opens its page.
    chat.getMetadata.mockResolvedValue(other);
    const gadget = wake();
    await receive(gadget, { id: "m2", prompt: "still there?" });
    expect((await gadget.getState()).setup).toMatchObject({ ...UNREGISTERED, space: { name: "Support room" } });
    expect(run).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);

    await receive(gadget, { id: "m3", prompt: "hello?" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("is noticed when the page is opened, with no message and no click", async () => {
    await answering();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = wake();
    const { kept, delivered } = subscriber();
    await gadget.subscribe(delivered);
    await vi.waitFor(() => expect(kept.stateChanged.mock.lastCall![0].setup).toMatchObject({ ...UNREGISTERED, space: { name: "Support room" } }));
  });

  it("gives everything back once the first is back, even to a delivery that is the first to tell", async () => {
    const gadget = await answering();
    await gadget.updateConfig({ knowledge: "The launch is on Friday." });
    const live = registration();
    const before = await gadget.getState();

    // A draft of the gadget is tried in the other room, used there, and discarded.
    chat.getMetadata.mockResolvedValue(other);
    const draft = wake();
    await draft.ensureHook();
    await draft.updateConfig({ knowledge: "Refunds take a week." });
    await receive(draft, { id: "b1", spaceId: "spaces/B", prompt: "hi" });
    await receive(draft, { id: "b2", spaceId: "spaces/B", prompt: "hi" }, live);
    expect(reply).toHaveBeenCalledTimes(2);

    chat.getMetadata.mockResolvedValue(ROOM);
    const back = wake();
    // A repeat, which the first room has seen, and which its reply limit would hold back besides.
    await receive(back, {}, live);
    await receive(back, { id: "m2" }, live);
    expect(reply).toHaveBeenCalledTimes(2);
    await receive(back, { id: "m3", prompt: "still there?" }, live);
    expect(reply).toHaveBeenCalledTimes(3);
    expect(await outcomes(back)).toEqual([["replied", "Mentioned the bot"], ["ignored", "Cooldown active"], ["replied", "Every message is answered"]]);
    expect(await back.getState()).toMatchObject({ config: before.config, setup: { hookRegisteredAt: before.setup.hookRegisteredAt, space: before.setup.space } });

    chat.getMetadata.mockResolvedValue(other);
    const again = await settled();
    expect((await again.getState()).config.knowledge).toBe("Refunds take a week.");
    expect(await outcomes(again)).toEqual([["replied", "Mentioned the bot"]]);
  });

  it("gives an open page everything back once the first is back, when the other was never set up", async () => {
    const gadget = await answering();
    const before = await gadget.getState();
    chat.getMetadata.mockResolvedValue(other);
    await settled();

    chat.getMetadata.mockResolvedValue(ROOM);
    const { kept, delivered } = subscriber();
    await wake().subscribe(delivered);
    await vi.waitFor(() => expect(kept.stateChanged.mock.lastCall![0]).toMatchObject({ setup: before.setup, activityCount: 1 }));
    expect(chat.subscribeNewMessages).toHaveBeenCalledTimes(1);
  });

  it("keeps its log when it was the first's that the user confirmed clearing", async () => {
    await answering();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = wake();
    await gadget.ensureHook();
    await receive(gadget, { id: "b1", spaceId: "spaces/B", prompt: "hi" });
    for (const expected of ["spaces/A", null]) await expect(gadget.clearActivity(expected)).rejects.toThrow("Connected conversation changed");
    expect(await outcomes(gadget)).toEqual([["replied", "Mentioned the bot"]]);

    await gadget.clearActivity("spaces/B");
    expect(await outcomes(gadget)).toEqual([]);
    expect(room("spaces/B").activity).toEqual([]);
    expect(room("spaces/A").activity).toHaveLength(1);
  });

  it("is told and given nothing of the first while Google cannot say which is connected, nor can change it", async () => {
    const mainline = await answering();
    await mainline.updateConfig({ knowledge: "The launch is on Friday." });
    const live = registration();
    const before = await mainline.getState();
    const log = await mainline.getActivityPage();
    const stored = structuredClone(data);

    // A draft connected to the other room starts over the same storage.
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise).mockRejectedValue(new Error("Google is down"));
    const draft = wake();
    const SHELL = { config: { knowledge: "" }, setup: { ...UNREGISTERED, chatConnected: true, space: null }, activityRevision: 0, activityCount: 0 };
    expect(await draft.getState()).toMatchObject(SHELL);
    expect(chat.getMetadata).toHaveBeenCalledTimes(1);
    const { kept, delivered } = subscriber();
    await draft.subscribe(delivered);
    await vi.waitFor(() => expect(kept.stateChanged).toHaveBeenCalledTimes(1));
    expect(kept.stateChanged.mock.lastCall![0]).toMatchObject(SHELL);
    look.reject(new Error("Google is down"));

    run.mockClear();
    await draft.testMessage({ text: "When is the launch?", mode: "mention", inThread: false });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.lastCall![0].systemPrompt).not.toContain("The launch is on Friday.");
    expect((await draft.getActivityPage()).total).toBe(0);
    await expect(draft.clearActivity()).rejects.toThrow("Google is down");
    await expect(draft.updateConfig({ knowledge: "Refunds take a week." })).rejects.toThrow("Google is down");
    await expect(draft.updateConfig({ knowledge: "Refunds take a week." }, "spaces/A")).rejects.toThrow("Google is down");
    expect(data).toEqual(stored);
    // What belongs to no conversation can be changed all the same.
    expect(await draft.updateConfig({ paused: true, heading: "Answer" })).toMatchObject({ paused: true, heading: "Answer", knowledge: "" });
    await draft.updateConfig({ paused: false, heading: "" });
    expect(await draft.getState()).toMatchObject(SHELL);
    expect(data).toEqual(stored);

    chat.getMetadata.mockReset().mockResolvedValue(ROOM);
    const back = await settled();
    expect(await back.getState()).toEqual({ ...before, activityRevision: 1 });
    expect(await back.getActivityPage()).toEqual(log);
    await receive(back, { id: "m2", prompt: "still there?" }, live);
    expect(reply).toHaveBeenCalledTimes(2);
  });

  it("is taken in once by looks that overlap, the last of which undoes nothing done since the first", async () => {
    await answering();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = wake();
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise);
    const refreshing = gadget.refreshSpaceMetadata();
    await gadget.ensureHook();
    await gadget.updateConfig({ knowledge: "Refunds take a week." });
    await receive(gadget, { id: "m2", spaceId: "spaces/B", prompt: "hi" });
    const state = await gadget.getState();
    look.resolve(other);
    await refreshing;
    expect(await gadget.getState()).toEqual(state);
    expect(state).toMatchObject({ config: { knowledge: "Refunds take a week." }, setup: { lastDeliveryAt: expect.any(Number) }, activityCount: 1 });
  });

  it("has to be set up anew once its details are read, and then works", async () => {
    await answering();
    const old = registration();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = wake();
    await gadget.refreshSpaceMetadata();
    expect((await gadget.getState()).setup).toMatchObject({ ...UNREGISTERED, space: { name: "Support room" } });

    await gadget.setupHook();
    await receive(gadget, { id: "m2", prompt: "still there?" }, old);
    expect((await gadget.getState()).setup).toMatchObject({ hookRegisteredAt: expect.any(Number), lastDeliveryAt: null });
    await receive(gadget, { id: "m3", spaceId: "spaces/B", prompt: "hello?" });
    expect(reply).toHaveBeenCalledTimes(2);
  });

  it("does not get the team notes written for the first, which those written before any keep", async () => {
    const gadget = wake();
    await gadget.updateConfig({ knowledge: "The launch is on Friday.", heading: "Answer" });
    await gadget.setupHook();
    expect((await gadget.getState()).config.knowledge).toBe("The launch is on Friday.");

    chat.getMetadata.mockResolvedValue(other);
    const moved = wake();
    await moved.ensureHook();
    expect((await moved.getState()).config).toMatchObject({ knowledge: "", heading: "Answer" });
    await moved.updateConfig({ knowledge: "Refunds take a week." });
    await moved.refreshSpaceMetadata();
    expect((await moved.getState()).config.knowledge).toBe("Refunds take a week.");
    expect((await (await settled()).getState()).config.knowledge).toBe("Refunds take a week.");
    expect(room().knowledge).toBe("The launch is on Friday.");
  });

  it("takes no notes written while none was connected by being tried in a draft that is discarded", async () => {
    const knowledge = "The launch is on Friday.";
    await wake({ LLM: { run } }).updateConfig({ knowledge });
    const draft = wake();
    await draft.subscribe(subscriber().delivered);
    await draft.ensureHook();
    await draft.testMessage({ text: "When is the launch?", mode: "mention", inThread: false });
    expect(run.mock.lastCall![0].systemPrompt).toContain(knowledge);

    expect((await wake({ LLM: { run } }).getState()).config.knowledge).toBe(knowledge);
    chat.getMetadata.mockResolvedValue(other);
    expect((await (await settled()).getState()).config.knowledge).toBe(knowledge);
  });

  it.each<[string, (gadget: Gadget) => Promise<unknown>]>([
    ["its notes are saved, though unchanged", (gadget) => gadget.updateConfig({ knowledge: "The launch is on Friday." }, "spaces/A")],
    ["a message is logged", (gadget) => receive(gadget, { prompt: "hi" })],
  ])("does not get notes written while none was connected once %s in the first, unless storing that fails", async (_what, store) => {
    const knowledge = "The launch is on Friday.";
    await wake({ LLM: { run } }).updateConfig({ knowledge });
    const gadget = await setUp();
    const { put } = kv;
    const failing = vi.spyOn(kv, "put").mockImplementation((key, value) => {
      if (key.startsWith("room:")) throw new Error("Storage is down");
      put(key, value);
    });
    await expect(store(gadget)).rejects.toThrow("Storage is down");
    failing.mockRestore();
    expect(data.get("config")).toMatchObject({ knowledge });
    expect(data.has("room:spaces/A")).toBe(false);

    await store(gadget);
    expect(room().knowledge).toBe(knowledge);
    expect((await gadget.getState()).config.knowledge).toBe(knowledge);
    expect(data.get("config")).toMatchObject({ knowledge: "" });
    chat.getMetadata.mockResolvedValue(other);
    expect((await (await settled()).getState()).config.knowledge).toBe("");
  });

  it.each<[string, (gadget: Gadget) => Promise<unknown>]>([
    ["clearing its empty log", (gadget) => gadget.clearActivity()],
    ["notes that are no text", (gadget) => gadget.updateConfig({ knowledge: null as never })],
  ])("gets notes written while none was connected, which the first does not take by %s", async (_what, change) => {
    const knowledge = "The launch is on Friday.";
    await wake({ LLM: { run } }).updateConfig({ knowledge });
    const gadget = await settled();
    const stored = structuredClone(data);
    await change(gadget);
    expect(data).toEqual(stored);
    chat.getMetadata.mockResolvedValue(other);
    expect((await (await settled()).getState()).config.knowledge).toBe(knowledge);
  });

  it("does not get notes the first was answered with, though nothing could be stored once that reply was queued", async () => {
    const knowledge = "The launch is on Friday.";
    await wake({ LLM: { run } }).updateConfig({ knowledge });
    const gadget = await setUp();
    const failing = vi.spyOn(kv, "put");
    reply.mockImplementationOnce(async () => void failing.mockImplementation(() => { throw new Error("Storage is down"); }));
    await expect(receive(gadget, { prompt: "hi" })).rejects.toThrow("Storage is down");
    failing.mockRestore();
    expect(room()).toMatchObject({ knowledge, seenIds: [] });
    chat.getMetadata.mockResolvedValue(other);
    expect((await (await settled()).getState()).config.knowledge).toBe("");
  });

  it("gets notes written while none was connected, though the first, which has its own, was connected again and used in between", async () => {
    await (await setUp()).updateConfig({ knowledge: "The launch is on Friday." });
    await wake({ LLM: { run } }).updateConfig({ knowledge: "Refunds take a week." });
    const back = await settled();
    await receive(back, { prompt: "hi" });
    await back.updateConfig({ knowledge: "The launch is on Monday." });
    expect(room()).toMatchObject({ knowledge: "The launch is on Monday.", seenIds: ["m1"] });

    chat.getMetadata.mockResolvedValue(other);
    expect((await (await settled()).getState()).config.knowledge).toBe("Refunds take a week.");
  });

  it("leaves notes written while none was connected for the first new one, through other changes made before it is known", async () => {
    await wake({ LLM: { run } }).updateConfig({ knowledge: "The launch is on Friday." });
    await wake().updateConfig({ heading: "Answer" });
    expect(chat.getMetadata).not.toHaveBeenCalled();
    expect((await (await settled()).getState()).config).toMatchObject({ knowledge: "The launch is on Friday.", heading: "Answer" });
  });

  it("refuses notes an open page wrote for the first, once it is found out, and nothing else", async () => {
    await setUp();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = wake();
    await gadget.ensureHook();
    await expect(gadget.updateConfig({ knowledge: "The launch is on Friday.", heading: "Answer" }, "spaces/A")).rejects.toThrow("Connected conversation changed");
    expect((await gadget.getState()).config).toMatchObject({ knowledge: "", heading: "" });
    await gadget.updateConfig({ heading: "Answer" }, "spaces/A");
    await gadget.updateConfig({ knowledge: "Refunds take a week." }, "spaces/B");
    expect((await gadget.getState()).config).toMatchObject({ knowledge: "Refunds take a week.", heading: "Answer" });
  });

  it("refuses notes written for the first that were sent just before it is found out", async () => {
    await setUp();
    const gadget = wake();
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise);
    const ensuring = gadget.ensureHook();
    const saving = expect(gadget.updateConfig({ knowledge: "The launch is on Friday." }, "spaces/A")).rejects.toThrow("Connected conversation changed");
    look.resolve(other);
    await Promise.all([ensuring, saving]);
    for (const id of ["spaces/A", "spaces/B"]) expect(room(id).knowledge).toBe("");
  });

  it("starts with an empty log, and keeps the log through any other look", async () => {
    const gadget = await answering();
    await gadget.refreshSpaceMetadata();
    expect((await gadget.getState()).activityCount).toBe(1);

    chat.getMetadata.mockResolvedValue(other);
    expect((await wake().getActivityPage()).entries).toEqual([]);
  });

  it("starts with no replies counted", async () => {
    await answering();
    chat.getMetadata.mockResolvedValue(other);
    const gadget = wake();
    await gadget.setupHook();
    // An unprompted reply, which the ones in the first conversation would have used up.
    await receive(gadget, { id: "m2", spaceId: "spaces/B" });
    expect(reply).toHaveBeenCalledTimes(2);
  });
});

describe("updateConfig", () => {
  it("changes nothing when the instructions it expects are not those stored", async () => {
    const gadget = wake();
    await gadget.updateConfig({ instructions: "Newer" });
    const { config } = await gadget.getState();
    expect(await gadget.updateConfig({ instructions: "Older", heading: "Answer" }, undefined, "Template")).toEqual(config);
    expect((await gadget.getState()).config).toEqual(config);
    expect((await gadget.updateConfig({ instructions: "Older" }, undefined, "Newer")).instructions).toBe("Older");
  });

  it("stores notes written for no conversation while none is connected", async () => {
    const knowledge = "The launch is on Friday.";
    expect(await wake({ LLM: { run } }).updateConfig({ knowledge }, null)).toMatchObject({ knowledge });
    expect(data.get("config")).toMatchObject({ knowledge });
  });

  it("refuses notes written for no conversation once one is connected, without asking Google which, and leaves its own", async () => {
    await (await settled()).updateConfig({ knowledge: "The launch is on Friday." });
    const stored = structuredClone(data);
    chat.getMetadata.mockClear();
    const gadget = wake();
    await expect(gadget.updateConfig({ knowledge: "Refunds take a week.", heading: "Answer" }, null)).rejects.toThrow("Connected conversation changed");
    expect(chat.getMetadata).not.toHaveBeenCalled();
    expect(data).toEqual(stored);
    expect(room().knowledge).toBe("The launch is on Friday.");
  });
});

describe("the same conversation connected again", () => {
  it.each([[false, true], [true, false], [true, true]])("no longer hears the hook of the old one, and registers one of its own (Always listening: %j, then %j)", async (before, after) => {
    chat.getMetadata.mockResolvedValue({ ...ROOM, bot: { ...ROOM.bot, listenAll: before } });
    const first = await setUp();
    await first.updateConfig({ knowledge: "The launch is on Friday." });
    await receive(first, { id: "m0", prompt: "hi" });
    reply.mockClear();
    const old = registration();
    chat.getMetadata.mockResolvedValue({ ...ROOM, bot: { ...ROOM.bot, connectionId: "conn2", listenAll: after } });
    const gadget = wake();
    await receive(gadget, { prompt: "hi" }, old);
    expect((await gadget.getState()).setup).toMatchObject({ hookRegisteredAt: null, lastDeliveryAt: null, space: { listenAll: after } });

    await gadget.ensureHook();
    expect(registration()).not.toEqual(old);
    await receive(gadget, { prompt: "hi" }, old);
    expect(reply).not.toHaveBeenCalled();
    await receive(gadget, { prompt: "hi" });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(await gadget.getState()).toMatchObject({ config: { knowledge: "The launch is on Friday." }, activityCount: 2 });
  });
});

describe("the connected conversation", () => {
  it("stores nothing when it is only read", async () => {
    await setUp();
    const put = vi.spyOn(kv, "put").mockClear();
    await (await settled()).refreshSpaceMetadata();
    expect(put).not.toHaveBeenCalled();
  });
  it("has to be a bot's: any other connection to Google Chat is not taken for one", async () => {
    const watching = { ...chat, getMetadata: async () => ({ ...ROOM, bot: undefined }) };
    const gadget = wake({ GOOGLE_CHAT_BOT: watching, LLM: { run } });
    await expect(gadget.ensureHook()).rejects.toThrow("Connect a Google Chat Bot to this gadget");
    expect((await gadget.getState()).setup.space).toBeNull();
    expect(chat.subscribeNewMessages).not.toHaveBeenCalled();
  });

  it("is checked once after each start, for all that arrives", async () => {
    await setUp();
    const gadget = wake();
    chat.getMetadata.mockClear();
    await Promise.all(["a", "b", "c"].map((id) => receive(gadget, { id, prompt: "hi" })));
    await receive(gadget, { id: "d", prompt: "hi" });
    expect(chat.getMetadata).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledTimes(4);
  });

  it("is not assumed while it cannot be checked: the delivery fails, and its retry is answered", async () => {
    await setUp();
    const gadget = wake();
    chat.getMetadata.mockRejectedValueOnce(new Error("503 secret"));
    await expect(receive(gadget, { prompt: "hi" })).rejects.toThrow("Could not check which conversation is connected");
    expect(run).not.toHaveBeenCalled();
    await receive(gadget, { prompt: "hi" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (look: PromiseWithResolvers<typeof ROOM>) => void]>([
    ["names another", (look) => look.resolve({ ...ROOM, id: "spaces/B", bot: { ...ROOM.bot, connectionId: "conn2" } })],
    ["fails", (look) => look.reject(new Error("503"))],
  ])("fails a delivery once checking it has stalled for 10 seconds, and is checked anew for the retry, though the first check %s later", async (_how, settleLate) => {
    vi.useFakeTimers();
    await setUp();
    chat.getMetadata.mockClear();
    const stalled = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(stalled.promise);
    const gadget = wake();
    const [handled, failed] = [vi.fn(), vi.fn()];
    void receive(gadget, { prompt: "hi" }).then(handled, failed);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(chat.getMetadata).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledExactlyOnceWith(new Error("Could not check which conversation is connected"));
    expect(handled).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    await receive(gadget, { prompt: "hi" });
    expect(chat.getMetadata).toHaveBeenCalledTimes(2);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Too late to matter. A rejection left unhandled would fail the test run.
    const before = await gadget.getState();
    settleLate(stalled);
    await vi.advanceTimersByTimeAsync(0);
    expect(await gadget.getState()).toEqual(before);
    await receive(gadget, { id: "m2", prompt: "still there?" });
    expect(reply).toHaveBeenCalledTimes(2);
  });

  it("is checked once for a delivery and a page that wait together, which both fail after 10 seconds and can both be tried again", async () => {
    vi.useFakeTimers();
    await setUp();
    chat.getMetadata.mockClear();
    chat.getMetadata.mockReturnValueOnce(new Promise(() => {}));
    const gadget = wake();
    const knowledge = "The launch is on Friday.";
    const both = () => Promise.allSettled([receive(gadget, { prompt: "hi" }), gadget.updateConfig({ knowledge }, "spaces/A")]);
    const waiting = both();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await waiting).toEqual([
      { status: "rejected", reason: new Error("Could not check which conversation is connected") },
      { status: "rejected", reason: new Error("Timed out checking connected conversation") },
    ]);
    expect(chat.getMetadata).toHaveBeenCalledTimes(1);
    expect(room().knowledge).toBe("");

    expect((await both()).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
    expect(chat.getMetadata).toHaveBeenCalledTimes(2);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(room().knowledge).toBe(knowledge);
  });

  it("is needed for an answer: with none connected, a delivery is dropped", async () => {
    await setUp();
    await receive(wake({ LLM: { run } }), { prompt: "hi" });
    expect(run).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });
});

describe("a hook registered again in the same conversation", () => {
  it("shares the first one's id, so that the bot answers through either, and once", async () => {
    await answering();
    const old = registration();
    const gadget = wake();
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
    expect(room().replyTimestamps).toHaveLength(1);
    expect((await gadget.getState()).setup.space?.name).toBe("Launch room");
  });

  it("goes by a refresh that succeeds while its own look at the conversation fails", async () => {
    await answering();
    const old = registration();
    const gadget = wake();
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise);
    const registering = gadget.setupHook();
    await gadget.refreshSpaceMetadata();
    look.reject(new Error("Google is down"));
    await registering;
    expect(registration()).toEqual(old);
    expect(room().replyTimestamps).toHaveLength(1);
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

  it("that starts a thread is answered in it, without looking for earlier messages there", async () => {
    await receive(await setUp(), { prompt: "hi", threadId: "t1", isReply: false });
    expect(getThread).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledExactlyOnceWith("Sure!", {});
    expect(post).not.toHaveBeenCalled();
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
    await receive(await setUp(), { prompt: "what now?", isReply: true });
    const { prompt } = run.mock.calls[0]![0];
    expect(sentThread()).toEqual([{ sender: "Bo", text: "First question" }, { sender: "App", text: "Earlier answer" }]);
    expect(prompt.match(/what now\?/g)).toHaveLength(1);
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it("is answered knowing only what was said in its thread before it", async () => {
    const createdAt = new Date("2026-01-01T12:00:00Z");
    const pages = [[{ info: { id: "m0", text: "Before", cards: [], sender: { name: "Bo", type: "human" } } }], null];
    const listMessages = vi.fn(async () => ({ next: async () => pages.shift() }));
    getThread.mockResolvedValue({ thread: { listMessages } });
    await receive(await setUp(), { prompt: "what now?", isReply: true, createdAt });
    expect(listMessages).toHaveBeenCalledExactlyOnceWith({ order: "newestFirst", before: createdAt });
    expect(sentThread()).toEqual([{ sender: "Bo", text: "Before" }]);
  });

  it("is answered knowing its thread, but not itself, when Google gave it no time", async () => {
    const pages = [[{ info: { id: "m1", text: "what now?", cards: [] } }, { info: { id: "m0", text: "Before", cards: [], sender: { name: "Bo", type: "human" } } }], null];
    const listMessages = vi.fn(async () => ({ next: async () => pages.shift() }));
    getThread.mockResolvedValue({ thread: { listMessages } });
    await receive(await setUp(), { prompt: "what now?", isReply: true, createdAt: new Date(0) });
    expect(listMessages).toHaveBeenCalledExactlyOnceWith({ order: "newestFirst" });
    expect(sentThread()).toEqual([{ sender: "Bo", text: "Before" }]);
  });

  it("is answered without the replies in its thread that wait for approval, which take no other message's place", async () => {
    const sender = { name: "Bo", type: "human" };
    const pages = [
      ["p2", "p1"].map((id) => ({ info: { id, text: "", cards: [{ text: "Not approved" }], pending: true } })),
      [{ info: { id: "m0", text: "Second", cards: [], sender } }, { info: { id: "l", text: "First", cards: [], sender } }],
      null,
    ];
    getThread.mockResolvedValue({ thread: { listMessages: async () => ({ next: async () => pages.shift() }) } });
    const gadget = await setUp();
    await gadget.updateConfig({ maxThreadMessages: 2 });
    await receive(gadget, { prompt: "what now?", isReply: true });
    expect(sentThread()).toEqual([{ sender: "Bo", text: "First" }, { sender: "Bo", text: "Second" }]);
  });

  it("is answered even if its thread cannot be read", async () => {
    await receive(await setUp(), { prompt: "hi", isReply: true });
    expect(getThread).toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("is answered without its thread once that has stalled for 10 seconds, and releases it if it comes later", async () => {
    vi.useFakeTimers();
    const stalled = Promise.withResolvers<unknown>();
    getThread.mockReturnValueOnce(stalled.promise);
    const gadget = await setUp();
    const received = receive(gadget, { prompt: "what now?", isReply: true });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await received;
    expect(run).toHaveBeenCalledTimes(1);
    expect(sentThread()).toBeUndefined();
    expect(reply).toHaveBeenCalledExactlyOnceWith("Sure!", {});
    expect(await outcomes(gadget)).toEqual([["replied", "Mentioned the bot"]]);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith("Could not read the thread");
    expect(vi.getTimerCount()).toBe(0);

    const dispose = vi.fn();
    stalled.resolve({ thread: {}, [Symbol.dispose]: dispose });
    await vi.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("is answered knowing what was read of its thread within 10 seconds in all, and releases the rest", async () => {
    vi.useFakeTimers();
    const [found, cursor, late] = [vi.fn(), vi.fn(), vi.fn()];
    const [first, stalled] = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
    const next = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(stalled.promise);
    getThread.mockResolvedValue({ thread: { listMessages: async () => ({ next, [Symbol.dispose]: cursor }) }, [Symbol.dispose]: found });
    const gadget = await setUp();
    const received = receive(gadget, { prompt: "what now?", isReply: true });
    await vi.advanceTimersByTimeAsync(6_000);
    first.resolve([{ info: { id: "m0", text: "Before", cards: [], sender: { name: "Bo", type: "human" } } }]);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(next).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await received;
    expect(sentThread()).toEqual([{ sender: "Bo", text: "Before" }]);
    expect(await outcomes(gadget)).toEqual([["replied", "Mentioned the bot"]]);

    // Without waiting for the call that has stalled, which may never return.
    for (const dispose of [found, cursor]) expect(dispose).toHaveBeenCalledTimes(1);
    stalled.resolve(Object.assign([], { [Symbol.dispose]: late }));
    await vi.advanceTimersByTimeAsync(0);
    for (const dispose of [found, cursor, late]) expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe("a delivery that is repeated", () => {
  it("is answered once, by a gadget that slept in between too", async () => {
    await receive(await setUp(), { prompt: "hi" });
    await receive(wake(), { prompt: "hi" });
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
    expect(room().seenIds).toEqual([]);
    expect(await outcomes(gadget)).toEqual([["error", reason]]);

    await receive(gadget, { prompt: "hi" });
    expect(room().seenIds).toEqual(["m1"]);
    expect(await outcomes(gadget)).toEqual([["replied", "Mentioned the bot"]]);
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
    expect(room().seenIds).toEqual(["m1"]);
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
    expect(await outcomes(gadget)).toEqual([["replied", "Every message is answered"]]);
  });

  it("fails once the model has stalled for 45 seconds, leaving its place in the limit to the retry", async () => {
    vi.useFakeTimers();
    const answer = Promise.withResolvers<string>();
    run.mockReturnValueOnce(answer.promise);
    const gadget = await setUp();
    await gadget.updateConfig({ listening: { mode: "all", maxRepliesPerWindow: 1 } });
    const [handled, failed] = [vi.fn(), vi.fn()];
    void receive(gadget, { text: "help" }).then(handled, failed);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(run).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledExactlyOnceWith(new Error("Model request timed out"));
    expect(handled).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toEqual([["error", "Model request timed out"]]);
    expect(room().seenIds).toEqual([]);

    // Too late to matter. Left unhandled, it would fail the test run.
    answer.reject(new Error("503"));
    await vi.advanceTimersByTimeAsync(0);

    await receive(gadget, { text: "help" });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(await outcomes(gadget)).toEqual([["replied", "Every message is answered"]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a paused bot", () => {
  it("answers nothing, asks no model, and has seen what arrived once it is resumed", async () => {
    const gadget = await setUp();
    await gadget.updateConfig({ paused: true, listening: { mode: "all" } });
    await receive(gadget, { prompt: "hi" });
    await receive(gadget, { id: "m2", text: "help" });
    expect(await outcomes(gadget)).toEqual([["ignored", "Bot is paused"], ["ignored", "Bot is paused"]]);
    expect(room().seenIds).toEqual(["m1", "m2"]);
    expect(room().replyTimestamps).toEqual([]);

    await gadget.updateConfig({ paused: false });
    await receive(gadget, { prompt: "hi" });
    for (const call of [run, reply, post]) expect(call).not.toHaveBeenCalled();
    await receive(gadget, { id: "m3", prompt: "hi again" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("leaves what arrived while paused unanswered, though it is resumed before the conversation is checked", async () => {
    await (await setUp()).updateConfig({ paused: true });
    const gadget = wake();
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise);
    const received = receive(gadget, { prompt: "hi" });
    await vi.waitFor(() => expect(chat.getMetadata).toHaveBeenCalledTimes(2));
    await gadget.updateConfig({ paused: false });
    look.resolve(ROOM);
    await received;
    for (const call of [run, reply, post]) expect(call).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toEqual([["ignored", "Bot is paused"]]);
    expect(room().seenIds).toEqual(["m1"]);
  });

  it("asks for no retry, which could come once it is resumed, when the conversation cannot be checked", async () => {
    await (await setUp()).updateConfig({ paused: true });
    const gadget = wake();
    chat.getMetadata.mockRejectedValueOnce(new Error("Google is down"));
    await receive(gadget, { prompt: "hi" });
    for (const call of [run, reply, post]) expect(call).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toEqual([]);
  });

  it.each([[[true]], [[true, false]]])("asks for no retry either when it is paused while that is being checked (paused: %j)", async (changes) => {
    await setUp();
    const gadget = wake();
    const look = Promise.withResolvers<typeof ROOM>();
    chat.getMetadata.mockReturnValueOnce(look.promise);
    const received = receive(gadget, { prompt: "hi" });
    await vi.waitFor(() => expect(chat.getMetadata).toHaveBeenCalledTimes(2));
    for (const paused of changes) await gadget.updateConfig({ paused });
    look.reject(new Error("Google is down"));
    await received;
    for (const call of [run, reply, post]) expect(call).not.toHaveBeenCalled();
  });

  it("asks for no retry when checking the conversation stalls until it times out, and it was paused meanwhile", async () => {
    vi.useFakeTimers();
    await setUp();
    chat.getMetadata.mockReturnValueOnce(new Promise(() => {}));
    const gadget = wake();
    const [handled, failed] = [vi.fn(), vi.fn()];
    void receive(gadget, { prompt: "hi" }).then(handled, failed);
    await vi.advanceTimersByTimeAsync(0);
    await gadget.updateConfig({ paused: true });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(handled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(handled).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    for (const call of [run, reply, post]) expect(call).not.toHaveBeenCalled();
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
    expect(room().seenIds).toEqual(["m1"]);

    await gadget.updateConfig({ paused: false });
    await receive(gadget, { id: "m2", text: "help" });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("does not ask the model when it was paused and resumed while the thread was still being read", async () => {
    vi.useFakeTimers();
    getThread.mockReturnValueOnce(Promise.withResolvers<never>().promise);
    const gadget = await setUp();
    const received = receive(gadget, { prompt: "hi", isReply: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(getThread).toHaveBeenCalledTimes(1);
    await gadget.updateConfig({ paused: true });
    await gadget.updateConfig({ paused: false });
    await vi.advanceTimersByTimeAsync(10_000);
    await received;
    expect(run).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toEqual([["ignored", "Bot is paused"]]);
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
    expect(room().seenIds).toEqual(["m1"]);

    await receive(gadget, info);
    expect(run).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toHaveLength(1);
  });

  it("asks for no retry when the model stalls until it times out, and it was paused meanwhile", async () => {
    vi.useFakeTimers();
    run.mockReturnValueOnce(new Promise(() => {}));
    const gadget = await setUp();
    const [handled, failed] = [vi.fn(), vi.fn()];
    void receive(gadget, { prompt: "hi" }).then(handled, failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await gadget.updateConfig({ paused: true });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(failed).not.toHaveBeenCalled();
    expect(handled).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    expect(await outcomes(gadget)).toEqual([["ignored", "Bot is paused"]]);
    expect(room().seenIds).toEqual(["m1"]);
  });

  it("never answers it either when dropping it could not be stored, and the bot restarts before the retry", async () => {
    const answer = Promise.withResolvers<string>();
    run.mockReturnValueOnce(answer.promise);
    const gadget = await setUp();
    const received = receive(gadget, { prompt: "hi" });
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    await gadget.updateConfig({ paused: true });
    await gadget.updateConfig({ paused: false });
    vi.spyOn(kv, "put").mockImplementationOnce(() => { throw new Error("Storage is down"); });
    answer.resolve("Sure!");
    await expect(received).rejects.toThrow("Storage is down");

    await receive(wake(), { prompt: "hi" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    expect(room().seenIds).toEqual(["m1"]);
  });

  it("never logs a message as ignored once its reply is queued, though storing that fails", async () => {
    const gadget = await setUp();
    reply.mockImplementationOnce(async () => {
      await gadget.updateConfig({ paused: true });
      vi.spyOn(kv, "put").mockImplementationOnce(() => { throw new Error("Storage is down"); });
    });
    await expect(receive(gadget, { prompt: "hi" })).rejects.toThrow("Storage is down");
    expect(reply).toHaveBeenCalledTimes(1);
    expect(await outcomes(gadget)).toEqual([["error", "Storage is down"]]);
  });

  it.each([[[true]], [[true, false]]])("logs a message as an error, not as ignored, and never answers it later, when posting its reply fails after it is paused (paused: %j)", async (changes) => {
    const sending = Promise.withResolvers<void>();
    reply.mockReturnValueOnce(sending.promise);
    const gadget = await setUp();
    const received = receive(gadget, { prompt: "hi" });
    await vi.waitFor(() => expect(reply).toHaveBeenCalled());
    for (const paused of changes) await gadget.updateConfig({ paused });
    // Stored before the send ends, as the bot may restart first.
    expect(room().seenIds).toEqual(["m1"]);
    sending.reject(new Error("Quota"));
    await received;
    expect(await outcomes(gadget)).toEqual([["error", "Could not queue Google Chat reply"]]);
    expect(room().seenIds).toEqual(["m1"]);

    await gadget.updateConfig({ paused: false });
    await receive(gadget, { prompt: "hi" });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(await outcomes(gadget)).toHaveLength(1);
  });

  it("can still be tried in the simulator, which says that it is paused", async () => {
    const gadget = wake();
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
    expect((await wake().getActivityPage()).total).toBe(0);
  });

  it("has one row for a message however often its retries fail, which push out no other", async () => {
    const gadget = await setUp();
    for (let i = 1; i <= 99; i++) await receive(gadget, { id: `m${i}`, prompt: `question ${i}` });
    run.mockRejectedValue(new Error("503"));
    for (let i = 0; i < 3; i++) await expect(receive(gadget, { id: "m100", prompt: "question 100" })).rejects.toThrow("Model request failed");
    const { entries, counts } = await gadget.getActivityPage();
    expect(entries[0]).toMatchObject({ outcome: "error", prompt: "question 100" });
    expect(counts).toEqual({ all: 100, replied: 99, ignored: 0, error: 1 });
    expect((await gadget.getActivityPage(10)).entries.at(-1)!.prompt).toBe("question 1");
  });

  it("stays as it is when clearing it cannot be stored, through whatever is stored next", async () => {
    const gadget = await answering();
    const before = await gadget.getState();
    vi.spyOn(kv, "put").mockImplementationOnce(() => { throw new Error("Storage is down"); });
    await expect(gadget.clearActivity()).rejects.toThrow("Storage is down");
    expect(await gadget.getState()).toEqual(before);
    // Stored along with the log.
    await gadget.updateConfig({ knowledge: "The launch is on Friday." });
    expect(room()).toMatchObject({ knowledge: "The launch is on Friday.", activity: [{ outcome: "replied" }] });
    expect((await (await settled()).getActivityPage()).total).toBe(1);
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
  it("runs the same rules, notes and model, and leaves Google Chat and the log as they are", async () => {
    await wake().updateConfig({ knowledge: "Releases are on Tuesdays.", notice: "AI", listening: { mode: "ai" } });
    const gadget = wake();

    expect(await gadget.testMessage({ text: " hi ", mode: "mention", inThread: true }))
      .toMatchObject({ outcome: "replied", replyText: "Sure!", cardOptions: { notice: "AI" }, decisionSteps: [{ passed: true }] });
    expect(run.mock.lastCall![0].systemPrompt).toContain("Releases are on Tuesdays.");
    run.mockResolvedValueOnce("NO: chatter");
    const ignored = await gadget.testMessage({ text: "hi", mode: "overheard", inThread: false });
    expect(ignored).toMatchObject({ outcome: "ignored", reason: "AI check: chatter", replyText: "" });
    expect(ignored.decisionSteps.at(-1)).toEqual({ label: "AI check: chatter", passed: false });
    run.mockRejectedValueOnce(new Error("503 {\"prompt\":\"secret\"}"));
    expect(await gadget.testMessage({ text: "hi", mode: "mention", inThread: false })).toMatchObject({ outcome: "error", reason: "Model request failed" });

    for (const call of [chat.subscribeNewMessages, reply, post]) expect(call).not.toHaveBeenCalled();
    expect((await gadget.getActivityPage()).total).toBe(0);
    expect((await gadget.getState()).setup.lastDeliveryAt).toBeNull();
  });
});

describe("testMessage's earlier thread message", () => {
  const input = { text: "What shipped?", mode: "mention" as const, inThread: true, threadContext: " We shipped v2.4. " };

  it("is given to the model as the thread, held to its limit", async () => {
    const gadget = wake();
    const { decisionSteps } = await gadget.testMessage(input);
    expect(sentThread()).toEqual([{ sender: "Teammate", text: "We shipped v2.4." }]);
    expect(decisionSteps.at(-1)).toEqual({ label: "Included earlier thread message", passed: true });
    await gadget.testMessage({ ...input, threadContext: "x".repeat(1500) });
    expect(sentThread()).toEqual([{ sender: "Teammate", text: "x".repeat(1000) }]);
  });

  it("is left out, and said to be, when the bot does not read threads", async () => {
    const gadget = wake();
    await gadget.updateConfig({ includeThreadContext: false });
    const { outcome, decisionSteps } = await gadget.testMessage(input);
    expect(outcome).toBe("replied");
    expect(sentThread()).toBeUndefined();
    expect(decisionSteps.at(-1)).toEqual({ label: "Thread context is off in Studio", passed: false });
  });

  it.each([{ inThread: false }, { threadContext: "  " }])("does not count with %j", async (patch) => {
    const { decisionSteps } = await wake().testMessage({ ...input, ...patch });
    expect(sentThread()).toBeUndefined();
    expect(decisionSteps).toEqual([{ label: "Mentioned the bot", passed: true }]);
  });
});

describe("what the page asks for", () => {
  it("opens a page while Google cannot be asked, and tells it the rest once it can", async () => {
    await setUp();
    chat.getMetadata.mockRejectedValueOnce(new Error("Google is down"));
    const { kept, delivered } = subscriber();
    const gadget = wake();
    await gadget.subscribe(delivered);
    await vi.waitFor(() => expect(kept.stateChanged).toHaveBeenCalledTimes(1));
    expect(kept.stateChanged.mock.lastCall![0].setup).toMatchObject({ hookRegisteredAt: null, space: null });
    await gadget.refreshSpaceMetadata();
    await vi.waitFor(() => expect(kept.stateChanged.mock.lastCall![0].setup).toMatchObject({ hookRegisteredAt: expect.any(Number), space: { name: "Launch room" } }));
  });

  it("tells an open page the state at once and on every change, until its lease is disposed", async () => {
    const gadget = await setUp();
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
    const gadget = await settled();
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
