// Calls to a callable agent (the `self` object in executeCode, or a spawnCallable() stub) are
// durable jobs: deliverAgentCallback records the call in `pendingAgentCalls` before its promise
// resolves, and drainPendingAgentCalls moves recorded calls into the chat log -- as agentCallback
// messages plus agentCallbackArgs records -- whenever the chat is idle: immediately, at the end of
// a running turn, or on the next DO construction if the previous instance went away first.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding). The initiator's user DO
// is replaced with a fake whose model config makes the turn fail before any network access, so
// the real turn machinery -- including the `finally` that drains -- runs without a model.

import { describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { keyString } from "@gadgets/typed-storage";
import type { AgentSpawnerConfig, AiChatAuthorInfo, AiChatMessage } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { AgentSpawnerBinding } from "../src/agent-spawner-binding";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const OWNER_USER_ID = "owner-user-do";
const OWNER: AiChatAuthorInfo = { type: "user", id: "owner@example.com", name: "Owner" };
const MODEL: AiChatAuthorInfo = { type: "agent", id: "broken-model", name: "Broken Model" };
const CHAT_ID = 1;

// A Workers AI model with no credentials: getModel() throws synchronously, so a turn started with
// it fails immediately after the turn-start bookkeeping, then runs its `finally`.
const BROKEN_MODEL_CONFIG = { provider: "cloudflare", model: "@cf/test/model", apiToken: "" };

let doCounter = 0;

async function withImpl(
    name: string,
    fn: (impl: any, instance: OverseerDurableObject) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(name);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    await fn((instance as unknown as { impl: any }).impl, instance);
  });
}

function freshImpl(fn: (impl: any, instance: OverseerDurableObject) => Promise<void>) {
  return withImpl(`agent-calls-${++doCounter}`, fn);
}

function seedChat(impl: any): void {
  impl.storage.version.put(OVERSEER_STORAGE_VERSION);
  impl.ownerId = OWNER_USER_ID;
  impl.storage.chatMeta.put(
      { id: CHAT_ID, title: "Callable agent", mode: "auto", started: new Date(0), lastActive: new Date(0) });
}

// Replaces the user DO namespace with a fake that resolves the owner's profile, takes the
// workspace listing and, when asked for a model, the broken one above.
function fakeUsers(impl: any): void {
  impl.users = {
    idFromString: (id: string) => id,
    idFromName: (id: string) => id,
    get: () => ({
      messageArrived: async () => {}, whoami: async () => OWNER, syncWorkspaceListing: async () => {},
      // Asked of a call or a turn from before this instance started: never rolled back.
      workspaceRolledBackAt: async () => null,
      getChatContext: async (modelId: string | null) => ({
        profile: OWNER,
        ...(modelId ? { aiModel: { profile: MODEL, config: BROKEN_MODEL_CONFIG } } : {}),
      }),
    }),
  };
}

// fakeUsers, but with the model lookup held until the returned function is called, so a test can
// observe the recorded call before the drain gets to it.
function gatedFakeUsers(impl: any): () => void {
  let release!: () => void;
  let gate = new Promise<void>(resolve => { release = resolve; });
  fakeUsers(impl);
  let realGet = impl.users.get;
  impl.users.get = () => {
    let user = realGet();
    return { messageArrived: async () => {}, workspaceRolledBackAt: async () => null, whoami: async () => OWNER, syncWorkspaceListing: async () => {}, getChatContext: async (modelId: string | null) => {
      await gate;
      return user.getChatContext(modelId);
    } };
  };
  return release;
}

function messages(impl: any): AiChatMessage[] {
  return [...impl.storage.chats.list()];
}

function pendingCalls(impl: any): any[] {
  return [...impl.storage.pendingAgentCalls.list()];
}

// Polls until `cond` holds; the drain and the turn are fire-and-forget, so tests observe their
// effects rather than awaiting them.
async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("condition not met in time");
}

function deliver(impl: any, method: string, args: unknown[], modelId: string | null = "m") {
  return impl.deliverAgentCallback(CHAT_ID, method, args, OWNER_USER_ID, modelId);
}

function callbackNames(impl: any): [string, string | undefined][] {
  return messages(impl).flatMap(msg =>
      msg.type === "agentCallback" ? [[msg.methodName, msg.bindingName]] : []);
}

const SPAWNER_CONFIG: AgentSpawnerConfig = { displayName: "Spawner", modelId: "m", env: {} };
const SPAWNER_TYPES = {
  types: "/** Drafts replies. */\ninterface Drafter { composeEmail(to: string): void; }",
  mainType: "Drafter",
};

// The binding a gadget holds, as the gadget would reach it: a spawner gatekeeper added to this
// overseer (instantiated as one of its facets, the only way to reach a DurableObject class
// carrying props), then its session. Calls made through it go over RPC back into the overseer.
async function spawnerBinding(impl: any, {env, ...config} = SPAWNER_CONFIG)
    : Promise<AgentSpawnerBinding> {
  let cls = impl.ctx.exports.AgentSpawnerGatekeeper({ props: {
    config, creatorUserId: OWNER_USER_ID,
  } });
  let bindings = Object.fromEntries(
      Object.entries(env).map(([name, target]) => [name, { target }]));
  let client = await impl.addGatekeeper(
      cls, { type: "agentSpawner", config }, OWNER_USER_ID, undefined, bindings);
  return client.openSession();
}

describe("durable agent calls", () => {
  it("a call to an idle chat is recorded, then appended and the agent started",
      () => freshImpl(async impl => {
    seedChat(impl);
    let release = gatedFakeUsers(impl);
    let started: unknown[][] = [];
    impl.startAgent = (...args: unknown[]) => { started.push(args); };

    await deliver(impl, "composeEmail", [{ to: "a@example.com" }, 42]);

    // The promise resolved once the call was recorded; delivery is asynchronous.
    expect(pendingCalls(impl)).toMatchObject([{
      chatId: CHAT_ID, callId: 0, methodName: "composeEmail", args: [{ to: "a@example.com" }, 42],
      initiatorUserId: OWNER_USER_ID, initiatorModelId: "m",
    }]);
    expect(impl.storage.nextAgentCallId.get()).toBe(1);
    expect(messages(impl)).toEqual([]);

    release();
    await waitFor(() => started.length > 0);

    // Drained: the call is in the chat log, its args in the side table, the record gone.
    expect(pendingCalls(impl)).toEqual([]);
    let [msg] = messages(impl);
    expect(msg).toMatchObject({
      type: "agentCallback", methodName: "composeEmail", author: { type: "gadget", id: OWNER.id },
    });
    expect(impl.storage.agentCallbackArgs.get(`${keyString(CHAT_ID)}.${keyString(msg.sequence)}`).args)
        .toEqual([{ to: "a@example.com" }, 42]);
    expect(impl.storage.chatMeta.get(CHAT_ID).activeAgent).toEqual(MODEL);
    expect(started[0].slice(0, 4)).toEqual([
      CHAT_ID, { profile: MODEL, config: BROKEN_MODEL_CONFIG }, msg.author, OWNER_USER_ID,
    ]);
  }));

  it("several calls recorded before the drain are appended in one batch, in order",
      () => freshImpl(async impl => {
    seedChat(impl);
    // Hold the drain at its model lookup so a second call lands while the first is still pending.
    let release = gatedFakeUsers(impl);
    impl.startAgent = () => {};

    await deliver(impl, "first", [1]);
    await deliver(impl, "second", [2]);
    expect(pendingCalls(impl).map(call => call.methodName)).toEqual(["first", "second"]);

    release();
    await waitFor(() => pendingCalls(impl).length === 0);

    expect(messages(impl).map(msg => msg.type === "agentCallback" && msg.methodName))
        .toEqual(["first", "second"]);
  }));

  it("a call during a turn waits in storage and is delivered when the turn ends",
      () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    // Hold the (real) turn open at its first await so the second call arrives mid-turn.
    let release!: () => void;
    let held: Promise<void> | undefined = new Promise<void>(resolve => { release = resolve; });
    impl.reconcilePendingGadgets = async () => { await held; };

    await deliver(impl, "first", []);
    await waitFor(() => impl.storage.chatMeta.get(CHAT_ID).activeAgent !== undefined);

    await deliver(impl, "second", []);
    // Recorded but not appended: the running turn must not see it.
    expect(pendingCalls(impl).map(call => call.methodName)).toEqual(["second"]);
    expect(messages(impl).filter(msg => msg.type === "agentCallback").length).toBe(1);

    held = undefined;
    release();
    // The first turn fails at getModel(), its finally drains, and a second turn runs (and fails
    // the same way).
    await waitFor(() => pendingCalls(impl).length === 0 &&
        messages(impl).filter(msg => msg.type === "error").length === 2 &&
        impl.storage.chatMeta.get(CHAT_ID).activeAgent === undefined);

    expect(messages(impl).map(msg => msg.type === "agentCallback" ? msg.methodName : msg.type))
        .toEqual(["first", "error", "second", "error"]);
    expect([...impl.storage.activeAgents.list()]).toEqual([]);
  }));

  it("a call recorded while a message is being prepared is delivered when the reservation ends",
      () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    let started = 0;
    impl.startAgent = () => { started++; };

    let reservation = impl.reserveChatMessagePreparation(CHAT_ID);
    await deliver(impl, "duringPrep", []);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(pendingCalls(impl).length).toBe(1);
    expect(started).toBe(0);

    reservation[Symbol.dispose]();
    await waitFor(() => started > 0);
    expect(pendingCalls(impl)).toEqual([]);
    expect(messages(impl).map(msg => msg.type)).toEqual(["agentCallback"]);
  }));

  it("a non-persistent stub in the arguments is rejected and nothing is recorded",
      () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    impl.startAgent = () => { throw new Error("must not start"); };

    using stub = new NativeRpcStub({ notify: async () => {} } as any);
    await expect(deliver(impl, "withStub", [stub]))
        .rejects.toThrow(/must be storable.*ctx\.restore\(\)/);

    expect(pendingCalls(impl)).toEqual([]);
    expect(impl.storage.nextAgentCallId.get()).toBe(0);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(messages(impl)).toEqual([]);
  }));

  it("a call to an unknown chat is refused", () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    await expect(deliver(impl, "foo", [])).rejects.toThrow(/No such chatId/);
    expect(pendingCalls(impl)).toEqual([]);
  }));

  it("with no model, the call is appended for a human and no agent starts",
      () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    impl.startAgent = () => { throw new Error("must not start"); };

    await deliver(impl, "noModel", ["x"], null);
    await waitFor(() => pendingCalls(impl).length === 0);

    expect(messages(impl)).toMatchObject([{ type: "agentCallback", methodName: "noModel" }]);
    expect(impl.storage.chatMeta.get(CHAT_ID).activeAgent).toBeUndefined();
  }));

  // What a rollback restores holds the calls that were waiting at the instant restored, though
  // they were handled since: handling them again by itself would repeat what that did. So each
  // is held: its chat shows it, and no turn but one a member retries for is given it.
  it("a call made before the workspace was rolled back is held: appended for its chat to " +
      "show, and no agent is started for it", () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    let started: unknown[][] = [];
    impl.startAgent = (...args: unknown[]) => { started.push(args); };
    // Made a minute before this instance started, and the workspace rolled back since.
    let made = impl.streamGeneration - 60_000;
    let asked = vi.spyOn(impl, "rolledBackAt").mockResolvedValue(made + 30_000);
    impl.storage.pendingAgentCalls.put({
      chatId: CHAT_ID, callId: 0, methodName: "composeEmail", args: [], argsSummary: "",
      initiatorUserId: OWNER_USER_ID, initiatorModelId: "m", at: made,
    });
    impl.storage.nextAgentCallId.put(1);

    await impl.drainPendingAgentCalls(CHAT_ID);

    expect(pendingCalls(impl)).toEqual([]);
    expect(messages(impl)).toMatchObject([
      { type: "agentCallback", methodName: "composeEmail", held: true },
      { type: "error", code: "workspace_restored" },
    ]);
    expect(started).toEqual([]);

    // One made since starts the agent, for itself alone: the other stays held. It is not asked
    // about, since nothing made since this instance started came back with a rollback.
    asked.mockClear();
    await deliver(impl, "refresh", []);
    await waitFor(() => started.length > 0);
    expect(asked).not.toHaveBeenCalled();
    expect(started).toHaveLength(1);
    let [held, since] = messages(impl).filter(msg => msg.type === "agentCallback");
    expect(held).toMatchObject({ methodName: "composeEmail", held: true });
    expect(since).toMatchObject({ methodName: "refresh" });
    expect(since).not.toHaveProperty("held");
  }));

  it("a call made before a rollback waits for the turn the calls made since start, and is " +
      "held once it ends", () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    let started: unknown[][] = [];
    impl.startAgent = (...args: unknown[]) => { started.push(args); };
    let made = impl.streamGeneration - 60_000;
    vi.spyOn(impl, "rolledBackAt").mockResolvedValue(made + 30_000);
    for (let [callId, methodName, at] of [[0, "composeEmail", made], [1, "refresh", Date.now()]]) {
      impl.storage.pendingAgentCalls.put({
        chatId: CHAT_ID, callId, methodName, args: [], argsSummary: "",
        initiatorUserId: OWNER_USER_ID, initiatorModelId: "m", at,
      });
    }
    impl.storage.nextAgentCallId.put(2);

    await impl.drainPendingAgentCalls(CHAT_ID);

    // Only the one made since is handed to the agent: the other is not in the log it reads.
    expect(messages(impl)).toMatchObject([{ type: "agentCallback", methodName: "refresh" }]);
    expect(messages(impl)[0]).not.toHaveProperty("held");
    expect(pendingCalls(impl).map(call => call.methodName)).toEqual(["composeEmail"]);
    expect(started).toHaveLength(1);

    // The turn's end drains again, with none left but the one that came back.
    let { activeAgent: _, ...idle } = impl.storage.chatMeta.get(CHAT_ID);
    impl.storage.chatMeta.put(idle);
    await impl.drainPendingAgentCalls(CHAT_ID);

    expect(pendingCalls(impl)).toEqual([]);
    expect(messages(impl).slice(1)).toMatchObject([
      { type: "agentCallback", methodName: "composeEmail", held: true },
      { type: "error", code: "workspace_restored" },
    ]);
    expect(started).toHaveLength(1);
  }));

  // The turn is charged to the initiator of the calls it handles, and runs their model.
  it("a call made since that arrives while a held call's model is looked up runs under its " +
      "own initiator's", () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    let started: unknown[][] = [];
    impl.startAgent = (...args: unknown[]) => { started.push(args); };
    let made = impl.streamGeneration - 60_000;
    vi.spyOn(impl, "rolledBackAt").mockResolvedValue(made + 30_000);
    // The model of whoever made the call that came back is gone, which is found out slowly.
    let user = impl.users.get(), looked = Promise.withResolvers<void>(), asked: string[] = [];
    impl.users.get = (id: string) => ({ ...user, getChatContext: async (modelId: string | null) => {
      asked.push(id);
      if (id !== "gone-user-do" || modelId === null) return user.getChatContext(modelId);
      await looked.promise;
      throw new Error(`No such model: ${modelId}`);
    } });
    impl.storage.pendingAgentCalls.put({
      chatId: CHAT_ID, callId: 0, methodName: "composeEmail", args: [], argsSummary: "",
      initiatorUserId: "gone-user-do", initiatorModelId: "gone", at: made,
    });
    impl.storage.nextAgentCallId.put(1);

    let drain = impl.drainPendingAgentCalls(CHAT_ID);
    await waitFor(() => asked.length === 1);
    await deliver(impl, "refresh", []);
    looked.resolve();
    await drain;

    // Handled alone, under its own initiator's model, and with no word of the other's.
    expect(messages(impl)).toMatchObject([{ type: "agentCallback", methodName: "refresh" }]);
    expect(pendingCalls(impl).map(call => call.methodName)).toEqual(["composeEmail"]);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject([CHAT_ID, { profile: MODEL }, expect.anything(), OWNER_USER_ID, true]);
  }));

  // What the first instance after a restore does once (restoredSince()): in every chat, the
  // calls the agent had not finished with at the instant restored are held, whatever then
  // becomes of the turn that was handling them. The next call's turn reads the whole chat.
  describe("the calls that had no answer at the instant restored", () => {
    // A chat as it was restored: `log` oldest first, each record a second after the last, all
    // from before the rollback but those marked `since`.
    function restored(impl: any, log: (object & { since?: true })[]) {
      seedChat(impl);
      fakeUsers(impl);
      let rolledBackAt = impl.streamGeneration - 30_000;
      vi.spyOn(impl, "rolledBackAt").mockResolvedValue(rolledBackAt);
      log.forEach(({ since, ...message }, index) => impl.storage.chats.put({
        chatId: CHAT_ID, sequence: impl.nextChatSequence(CHAT_ID), author: MODEL,
        timestamp: new Date(since ? Date.now() + index : rolledBackAt - 60_000 + index * 1_000),
        ...message,
      }));
    }
    let call = (methodName: string, more: object = {}) => ({
      author: OWNER, type: "agentCallback", methodName, argsSummary: "",
      bindingName: `${methodName}_ARGS`, ...more,
    });
    let step = { type: "message", message: "", toolCalls: [{ toolCallId: "t", toolName: "readFile", input: {} }] };
    let answer = { type: "message", message: "Done." };
    let request = { type: "connectionRequest", requestId: "1:connection", vendorId: "mail",
                    vendorName: "Mail", reason: "To send it", state: "pending" };
    let held = (impl: any) => messages(impl)
        .flatMap(msg => msg.type === "agentCallback" && msg.held ? [msg.methodName] : []);

    it("are held when the restore is detected, and a call made since is then handled alone",
        () => freshImpl(async impl => {
      restored(impl, [call("composeEmail"), step, request]);
      let started: unknown[][] = [];
      impl.startAgent = (...args: unknown[]) => { started.push(args); };

      await impl.restoredSince();

      expect(held(impl)).toEqual(["composeEmail"]);
      // No turn is left to say so when it is stopped: an error does, which offers the Retry.
      expect(messages(impl).at(-1)).toMatchObject({ type: "error", code: "workspace_restored" });

      await deliver(impl, "refresh", []);
      await waitFor(() => started.length > 0);
      expect(held(impl)).toEqual(["composeEmail"]);
      expect(messages(impl).at(-1)).toMatchObject({ type: "agentCallback", methodName: "refresh" });
      expect(messages(impl).at(-1)).not.toHaveProperty("held");
    }));

    it.each<[string, object[], string[]]>([
      ["a turn that was under way, whose record says so when it is stopped",
        [call("composeEmail"), step], ["composeEmail"]],
      ["a turn that waited where held calls had since been put under its request",
        [call("composeEmail"), step, request, call("older", { held: true }),
          { type: "error", message: "Held.", code: "workspace_restored" }], ["composeEmail", "older"]],
      ["a turn that had failed", [call("composeEmail"), step, { type: "error", message: "Failed." }],
        ["composeEmail"]],
      ["none once the agent had answered", [call("composeEmail"), step, answer], []],
      ["none once it had answered, though a steer set it going again",
        [call("composeEmail"), answer, { author: OWNER, type: "message", message: "And?", steered: true }, step], []],
      ["none under a member's prompt",
        [call("composeEmail"), answer, { author: OWNER, type: "message", message: "Go on." }, step], []],
      ["none made since", [{ ...call("composeEmail"), since: true }, { ...step, since: true }], []],
    ])("are those of %s", (_name, log, expected) => freshImpl(async impl => {
      restored(impl, log);
      impl.storage.activeAgents.put({
        chatId: CHAT_ID, modelId: MODEL.id, initiatorUserId: OWNER_USER_ID, initiator: OWNER,
        callbackInitiated: true, startedAt: impl.streamGeneration - 90_000,
      });
      let before = messages(impl).length;

      await impl.restoredSince();

      expect(held(impl).toSorted()).toEqual(expected.toSorted());
      // The turn's own stop says so.
      expect(messages(impl)).toHaveLength(before);
      // Once: an instance that already keeps the restore holds nothing more.
      for (let msg of messages(impl)) {
        if (msg.type === "agentCallback" && msg.methodName === "composeEmail") {
          let { held: _, ...released } = msg;
          impl.storage.chats.put(released);
        }
      }
      await impl.restoredSince();
      expect(held(impl)).not.toContain("composeEmail");
    }));

    // The older held calls lie under the turn's request, after the call that started it: a
    // Retry that handed over only those would leave that call held for good behind them.
    it("are all handed back by a Retry, with the older held calls put under the turn's request",
        () => freshImpl(async impl => {
      restored(impl, [call("composeEmail"), step, request, call("older", { held: true }),
        { type: "error", message: "Held.", code: "workspace_restored" }]);
      await impl.restoredSince();
      expect(held(impl).toSorted()).toEqual(["composeEmail", "older"]);

      impl.releaseHeldAgentCalls(CHAT_ID);

      expect(held(impl)).toEqual([]);
    }));

    // A checkpoint's summary and bindings were made of the log as it read then.
    it("drop the checkpoints made over them, and those made past them when they are handed over",
        () => freshImpl(async impl => {
      restored(impl, [answer, call("composeEmail"), step, step]);
      let checkpoint = (compactedTo: number) => impl.storage.chatCompactions.put(
          { chatId: CHAT_ID, compactedTo, summary: "", chatBindings: [], nextChangeId: 0 });
      let compactedTo = () => impl.storage.chatMeta.get(CHAT_ID).compactedTo;
      let point = (to: number) => impl.storage.chatMeta.put(
          { ...impl.storage.chatMeta.get(CHAT_ID), compactedTo: to, totalTokens: 9_000 });
      // One before the call, at sequence 1, and one past it.
      checkpoint(1); checkpoint(3); point(3);

      await impl.restoredSince();

      expect(held(impl)).toEqual(["composeEmail"]);
      expect([...impl.storage.chatCompactions.list()].map(c => c.compactedTo)).toEqual([1]);
      expect(compactedTo()).toBe(1);
      expect(impl.storage.chatMeta.get(CHAT_ID)).not.toHaveProperty("totalTokens");

      // Compacted past it while it was held, which left it out.
      checkpoint(4); point(4);
      impl.releaseHeldAgentCalls(CHAT_ID);
      expect(held(impl)).toEqual([]);
      expect(compactedTo()).toBe(1);
    }));
  });

  // The calls a turn was handling are found from the end of the log: past what the turn wrote
  // and the steers it read, which a member sent it while it ran, and no further than a prompt.
  it("the calls a turn was handling are held past its steers, and not past a prompt",
      () => freshImpl(async impl => {
    seedChat(impl);
    let put = (message: object) => impl.storage.chats.put({
      chatId: CHAT_ID, sequence: impl.nextChatSequence(CHAT_ID), timestamp: impl.getChatTimestamp(),
      ...message,
    });
    let held = () => messages(impl)
        .flatMap(msg => msg.type === "agentCallback" && msg.held ? [msg.methodName] : []);
    let callback = (methodName: string) => put({
      author: OWNER, type: "agentCallback", methodName, argsSummary: "",
      bindingName: `${methodName}_ARGS`,
    });
    let step = () => put({ author: MODEL, type: "message", message: "",
      toolCalls: [{ toolCallId: "t", toolName: "readFile", input: {} }] });
    callback("answered");
    put({ author: MODEL, type: "message", message: "Done." });
    put({ author: OWNER, type: "message", message: "Now the report." });
    step();

    // A member's prompt started the turn under way: no call is its to hold.
    expect(impl.holdAgentCalls(CHAT_ID)).toHaveLength(0);

    callback("composeEmail");
    step();
    put({ author: OWNER, type: "message", message: "Keep it short.", steered: true });
    step();

    expect(impl.holdAgentCalls(CHAT_ID)).toHaveLength(1);
    expect(held()).toEqual(["composeEmail"]);
  }));

  // A member's Retry hands over the held calls that end the log, under the error that offers it.
  it("held calls are released while they end the log, and stay held once anything follows",
      () => freshImpl(async impl => {
    seedChat(impl);
    let callback = (methodName: string, held?: true) => impl.storage.chats.put({
      chatId: CHAT_ID, sequence: impl.nextChatSequence(CHAT_ID),
      timestamp: impl.getChatTimestamp(), author: OWNER, type: "agentCallback", methodName,
      argsSummary: "", bindingName: `${methodName}_ARGS`, ...held && { held },
    });
    let heldCalls = () => messages(impl)
        .flatMap(msg => msg.type === "agentCallback" && msg.held ? [msg.methodName] : []);
    callback("first", true);
    callback("second", true);
    impl.postAgentErrorMessage(CHAT_ID, OWNER, "Held.", "workspace_restored");
    callback("since");
    callback("third", true);
    impl.postAgentErrorMessage(CHAT_ID, OWNER, "Held.", "workspace_restored");

    impl.releaseHeldAgentCalls(CHAT_ID);

    // The agent went on from "since" without the two before it.
    expect(heldCalls()).toEqual(["first", "second"]);
    expect(messages(impl).find(msg => msg.type === "agentCallback" && msg.methodName === "third"))
        .not.toHaveProperty("held");
    impl.releaseHeldAgentCalls(CHAT_ID);
    expect(heldCalls()).toEqual(["first", "second"]);
  }));

  it("a call it cannot tell the age of stays recorded while the owner's account cannot say " +
      "whether the workspace was rolled back", () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(impl, "rolledBackAt").mockResolvedValue(undefined);
    impl.storage.pendingAgentCalls.put({
      chatId: CHAT_ID, callId: 0, methodName: "composeEmail", args: [], argsSummary: "",
      initiatorUserId: OWNER_USER_ID, initiatorModelId: "m", at: impl.streamGeneration - 60_000,
    });
    impl.storage.nextAgentCallId.put(1);

    await impl.drainPendingAgentCalls(CHAT_ID);

    expect(pendingCalls(impl)).toHaveLength(1);
    expect(messages(impl)).toEqual([]);
  }));

  it("a model that no longer resolves is final: the calls are appended with an error, no agent",
      () => freshImpl(async impl => {
    seedChat(impl);
    impl.users = {
      idFromString: (id: string) => id,
      get: () => ({ messageArrived: async () => {}, workspaceRolledBackAt: async () => null, whoami: async () => OWNER, syncWorkspaceListing: async () => {}, getChatContext: async (modelId: string | null) => {
        if (modelId) throw new Error(`No such model: ${modelId}`);
        return { profile: OWNER };
      } }),
    };
    impl.startAgent = () => { throw new Error("must not start"); };

    await deliver(impl, "modelGone", []);
    await waitFor(() => pendingCalls(impl).length === 0);

    // Retrying would never help, so the calls land in the chat for a human, and nothing is left
    // to keep the backstop alarm re-arming.
    expect(messages(impl).map(msg => msg.type === "agentCallback" ? msg.methodName : msg.message))
        .toEqual(["modelGone", expect.stringMatching(/Could not start.*No such model: m/)]);
    expect(impl.storage.chatMeta.get(CHAT_ID).activeAgent).toBeUndefined();
    expect(await impl.ctx.storage.getAlarm()).toBeNull();
  }));

  it("an unreachable user DO leaves the calls recorded, with the alarm armed to retry",
      () => freshImpl(async (impl, instance) => {
    seedChat(impl);
    impl.users = {
      idFromString: (id: string) => id,
      get: () => ({ messageArrived: async () => {}, workspaceRolledBackAt: async () => null, whoami: async () => OWNER, syncWorkspaceListing: async () => {}, getChatContext: async () => { throw new Error("user DO unreachable"); } }),
    };

    await impl.deliverDirtyChats();
    expect(await impl.ctx.storage.getAlarm()).toBeNull();
    await deliver(impl, "retryLater", []);
    await new Promise(resolve => setTimeout(resolve, 20));

    // Nothing was lost and nothing misleading was appended...
    expect(pendingCalls(impl).map(call => call.methodName)).toEqual(["retryLater"]);
    expect(messages(impl)).toEqual([]);
    // ...and a wake-up is scheduled, so the retry doesn't depend on some other event arriving.
    expect(await impl.ctx.storage.getAlarm()).not.toBeNull();

    // The alarm handler is that retry: it drains under the alarm's own retry semantics.
    fakeUsers(impl);
    impl.startAgent = () => {};
    await instance.alarm();
    expect(pendingCalls(impl)).toEqual([]);
    expect(messages(impl).map(msg => msg.type)).toEqual(["agentCallback"]);
    expect(await impl.ctx.storage.getAlarm()).toBeNull();
  }));

  it("the alarm handler holds the DO until a turn its own drain started has ended",
      () => freshImpl(async (impl, instance) => {
    seedChat(impl);
    fakeUsers(impl);
    let release!: () => void;
    let held: Promise<void> | undefined = new Promise<void>(resolve => { release = resolve; });
    impl.reconcilePendingGadgets = async () => { await held; };
    // A call recorded but not drained -- as after a crash mid-drain -- when the alarm fires.
    impl.storage.pendingAgentCalls.put({
      chatId: CHAT_ID, callId: 0, methodName: "afterCrash", args: [], argsSummary: "",
      initiatorUserId: OWNER_USER_ID, initiatorModelId: "m",
    });
    impl.storage.nextAgentCallId.put(1);

    let settled = false;
    let handler = instance.alarm().finally(() => { settled = true; });
    await waitFor(() => impl.storage.chatMeta.get(CHAT_ID).activeAgent !== undefined);
    await new Promise(resolve => setTimeout(resolve, 20));
    // No agent was running when the handler began, so a single pass would have returned here and
    // left the turn the drain started with nothing holding the DO open.
    expect(settled).toBe(false);

    held = undefined;
    release();
    await handler;
    expect(impl.storage.chatMeta.get(CHAT_ID).activeAgent).toBeUndefined();
    expect(messages(impl).map(msg => msg.type)).toEqual(["agentCallback", "error"]);
    await impl.deliverDirtyChats();
    expect(await impl.ctx.storage.getAlarm()).toBeNull();
  }));

  it("the alarm handler holds the DO across the drain between two chained turns",
      () => freshImpl(async (impl, instance) => {
    seedChat(impl);
    fakeUsers(impl);
    // The second model lookup (the drain that turn A's end kicks) is held, so the state "no turn
    // running, drain in flight" can be observed.
    let lookups = 0;
    let releaseLookup!: () => void;
    let lookupGate = new Promise<void>(resolve => { releaseLookup = resolve; });
    let realGet = impl.users.get;
    impl.users.get = () => {
      let user = realGet();
      return { messageArrived: async () => {}, workspaceRolledBackAt: async () => null, whoami: async () => OWNER, syncWorkspaceListing: async () => {}, getChatContext: async (modelId: string | null) => {
        if (++lookups === 2) await lookupGate;
        return user.getChatContext(modelId);
      } };
    };
    // Each turn is held at its start until released.
    let gates: Promise<void>[] = [];
    let releases: (() => void)[] = [];
    for (let i = 0; i < 2; i++) {
      gates.push(new Promise<void>(resolve => { releases.push(resolve); }));
    }
    let reconciles = 0;
    impl.reconcilePendingGadgets = async () => {
      if (reconciles++ % 2 === 0) await gates.shift();
    };

    // Turn A is running with a call recorded behind it when the alarm fires.
    await deliver(impl, "first", []);
    await waitFor(() => impl.storage.chatMeta.get(CHAT_ID).activeAgent !== undefined);
    await deliver(impl, "second", []);
    let settled = false;
    let handler = instance.alarm().finally(() => { settled = true; });

    // A ends; its finally kicks the drain for "second", which parks on the model lookup. Nothing
    // is running, but the handler must not return: the DO would be left with a drain in flight
    // and a turn about to start, and nothing holding it open.
    releases[0]();
    await waitFor(() => lookups === 2 &&
        impl.storage.chatMeta.get(CHAT_ID).activeAgent === undefined);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    // The drain completes and turn B starts; still held.
    releaseLookup();
    await waitFor(() => impl.storage.chatMeta.get(CHAT_ID).activeAgent !== undefined);
    expect(settled).toBe(false);

    releases[1]();
    await handler;
    expect(messages(impl).map(msg => msg.type === "agentCallback" ? msg.methodName : msg.type))
        .toEqual(["first", "error", "second", "error"]);
    expect(await impl.ctx.storage.getAlarm()).toBeNull();
  }));

  it("a retry that fails again re-arms a fresh keep-alive period rather than re-firing at once",
      () => freshImpl(async (impl, instance) => {
    seedChat(impl);
    impl.users = {
      idFromString: (id: string) => id,
      get: () => ({ messageArrived: async () => {}, workspaceRolledBackAt: async () => null, whoami: async () => OWNER, syncWorkspaceListing: async () => {}, getChatContext: async () => { throw new Error("user DO unreachable"); } }),
    };
    await deliver(impl, "stillUnreachable", []);
    await new Promise(resolve => setTimeout(resolve, 20));
    let armedAtRecord = await impl.ctx.storage.getAlarm();

    // Nothing is set from inside the handler; one recompute at its end, from a settled state.
    await new Promise(resolve => setTimeout(resolve, 5));
    await instance.alarm();

    expect(pendingCalls(impl).map(call => call.methodName)).toEqual(["stillUnreachable"]);
    let rearmed = await impl.ctx.storage.getAlarm();
    // The keep-alive time is held fixed while work is outstanding, but the handler having run is
    // where a new period starts: re-using the old time would fire again immediately, forever.
    expect(rearmed).toBeGreaterThan(armedAtRecord);
    expect(rearmed).toBeGreaterThan(Date.now());
  }));

  it("agent work holds one fixed keep-alive time from first outstanding until none remains",
      () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    // Each turn is held at its first await until released, so the states between turns can be
    // observed deterministically. (The turn reconciles at its start and again in its finally;
    // only the start is gated.)
    let gates: Promise<void>[] = [];
    let releases: (() => void)[] = [];
    for (let i = 0; i < 2; i++) {
      gates.push(new Promise<void>(resolve => { releases.push(resolve); }));
    }
    let reconciles = 0;
    impl.reconcilePendingGadgets = async () => {
      if (reconciles++ % 2 === 0) await gates.shift();
    };

    await deliver(impl, "first", []);
    await waitFor(() => impl.storage.chatMeta.get(CHAT_ID).activeAgent !== undefined);
    let keepAliveTime = await impl.ctx.storage.getAlarm();
    expect(keepAliveTime).not.toBeNull();

    // More work arriving mid-turn recomputes the alarm but must not push that time out: it is
    // when the DO starts to risk eviction with nothing but background work in flight, so the
    // handler has to be running by then.
    await new Promise(resolve => setTimeout(resolve, 20));
    await deliver(impl, "second", []);
    expect(await impl.ctx.storage.getAlarm()).toBe(keepAliveTime);

    // The first turn ends, its finally drains "second", and the second turn starts (and blocks on
    // its gate). Across that whole hand-off the work was never done, so the time is unchanged.
    releases[0]();
    await waitFor(() => pendingCalls(impl).length === 0 &&
        messages(impl).filter(msg => msg.type === "error").length === 1);
    expect(impl.storage.chatMeta.get(CHAT_ID).activeAgent).toEqual(MODEL);
    expect(await impl.ctx.storage.getAlarm()).toBe(keepAliveTime);

    // Once no turn runs and no call is recorded, the alarm is gone...
    releases[1]();
    await waitFor(() => impl.storage.chatMeta.get(CHAT_ID).activeAgent === undefined &&
        messages(impl).filter(msg => msg.type === "error").length === 2);
    await impl.deliverDirtyChats();
    expect(await impl.ctx.storage.getAlarm()).toBeNull();

    // ...and the next work to become outstanding gets a fresh time, not the stale one.
    let release = gatedFakeUsers(impl);
    impl.startAgent = () => {};
    await deliver(impl, "third", []);
    let next = await impl.ctx.storage.getAlarm();
    expect(next).not.toBeNull();
    expect(next).toBeGreaterThan(keepAliveTime);
    release();
    await waitFor(() => pendingCalls(impl).length === 0);
  }));

  it("the alarm is armed while a call is recorded and cleared once it is delivered",
      () => freshImpl(async impl => {
    seedChat(impl);
    let release = gatedFakeUsers(impl);
    impl.startAgent = () => {};

    await deliver(impl, "armed", [], null);
    // Recorded, drain in flight: if the DO died now, only the alarm would bring it back.
    expect(await impl.ctx.storage.getAlarm()).not.toBeNull();

    release();
    await waitFor(() => pendingCalls(impl).length === 0);
    // Delivered with no turn to start (no model), so nothing needs a wake-up any more.
    expect(await impl.ctx.storage.getAlarm()).toBeNull();
  }));

  it("a delivered call's arguments are bound under <method>_ARGS, suffixed on collision",
      () => freshImpl(async impl => {
    seedChat(impl);
    let release = gatedFakeUsers(impl);
    // A seed binding already holds the first name `report` would get.
    impl.storage.chatContext.put({ chatId: CHAT_ID, bindings: { report_ARGS: 5 } });

    // All recorded before the drain gets to its lookup, so one batch names them all. (No model,
    // so no turn starts and the chat is idle again for the second drain below.)
    await deliver(impl, "composeEmail", ["a@example.com"], null);
    await deliver(impl, "composeEmail", ["b@example.com"], null);
    await deliver(impl, "report", [], null);
    await deliver(impl, "foo-bar", [], null);  // not an identifier
    await deliver(impl, "foo-baz", [], null);
    release();
    await waitFor(() => pendingCalls(impl).length === 0);

    expect(callbackNames(impl)).toEqual([
      ["composeEmail", "composeEmail_ARGS"],
      ["composeEmail", "composeEmail_ARGS_2"],
      ["report", "report_ARGS_2"],
      ["foo-bar", "CALL_ARGS"],
      ["foo-baz", "CALL_ARGS_2"],
    ]);
    // The names are in the chat's scope from now on, so a later drain keeps suffixing...
    expect(impl.chatScopeNames(CHAT_ID)).toEqual(new Set([
      "report_ARGS", "composeEmail_ARGS", "composeEmail_ARGS_2", "report_ARGS_2",
      "CALL_ARGS", "CALL_ARGS_2", "GIT",
    ]));
    await deliver(impl, "composeEmail", [], null);
    await waitFor(() => pendingCalls(impl).length === 0);
    expect(callbackNames(impl).at(-1)).toEqual(["composeEmail", "composeEmail_ARGS_3"]);
  }));

  it("a callback from before durable calls binds nothing", () => freshImpl(async impl => {
    seedChat(impl);
    fakeUsers(impl);
    // Its arguments were transient and are gone; the message stays in the log for display.
    impl.storage.chats.put({
      chatId: CHAT_ID, sequence: impl.nextChatSequence(CHAT_ID), timestamp: new Date(0),
      author: OWNER, type: "agentCallback", methodName: "legacy", argsSummary: "[0]: 1",
    });
    // (Only the automatic env.GIT's name, which every chat's scope holds.)
    expect(impl.chatScopeNames(CHAT_ID)).toEqual(new Set(["GIT"]));

    // Nor does it take part in naming: a new call to the same method gets the unsuffixed name.
    await deliver(impl, "legacy", [2], null);
    await waitFor(() => pendingCalls(impl).length === 0);
    expect(callbackNames(impl)).toEqual([["legacy", undefined], ["legacy", "legacy_ARGS"]]);
  }));

  it("spawnCallable(title, prompt) is refused with the migration message",
      () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    let binding = await spawnerBinding(impl);

    let outcome = "ok";
    try {
      await (binding as any).spawnCallable("Drafts", "You draft emails.");
    } catch (err) {
      outcome = (err as Error).message;
    }
    expect(outcome).toMatch(/replaced by spawnCallable\(title, \{types, mainType\}\)/);
    expect([...impl.storage.chatMeta.list()]).toEqual([]);
  }));

  it("records which spawner started a chat, apart from others sharing its name",
      () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    impl.startAgent = () => {};
    for (let binding of [await spawnerBinding(impl), await spawnerBinding(impl)]) {
      await binding.spawnCallable("Drafts", SPAWNER_TYPES);
    }

    let spawners = [...impl.storage.gatekeepers.list()]
        .filter(record => record.creationSpec.type === "agentSpawner")
        .map(record => record.id);
    let chats = [...impl.storage.chatMeta.list()];
    expect(new Set(spawners).size).toBe(2);
    expect(chats.map(meta => meta.spawnerName)).toEqual(["Spawner", "Spawner"]);
    expect(chats.map(meta => meta.spawnerId)).toEqual(spawners);
  }));

  it("records the gadget whose code started a run, and none for a person's",
      () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    impl.startAgent = () => {};
    await (await spawnerBinding(impl)).spawnCallable("By hand", SPAWNER_TYPES);
    let [spawner] = [...impl.storage.gatekeepers.list()]
        .filter(record => record.creationSpec.type === "agentSpawner");
    let fromGadget: AgentSpawnerBinding = await impl.openGatekeeperSession(
        spawner.id, await impl.getGatekeeperFacet(spawner.id), {from: "gadget", gadgetId: 7});
    await fromGadget.spawnCallable("By gadget", SPAWNER_TYPES);

    expect([...impl.storage.chatMeta.list()].map(meta => [meta.title, meta.spawnedByGadgetId]))
        .toEqual([["By hand", undefined], ["By gadget", 7]]);
  }));

  // The stub spawnCallable() returns is an AgentSelfLoopback, whose every method is a Proxy trap
  // that forwards to deliverAgentCallback. The test pool's RPC emulation resolves methods on the
  // class prototype only, so calls through the stub can't be exercised here; these tests deliver
  // to the spawned chat the way the stub does.
  it("spawnCallable() creates an empty chat, which the first call starts",
      () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    let started: unknown[][] = [];
    impl.startAgent = (...args: unknown[]) => { started.push(args); };
    let binding = await spawnerBinding(impl);

    let agent = await binding.spawnCallable("Drafts", SPAWNER_TYPES);
    expect(agent).toBeDefined();

    // The chat exists, idle, with the declarations frozen on its context and no prompt message.
    let [meta] = [...impl.storage.chatMeta.list()];
    expect(meta).toMatchObject({ title: "Drafts", spawnerName: "Spawner" });
    expect(meta.activeAgent).toBeUndefined();
    expect(impl.storage.chatContext.get(meta.id)).toEqual({
      chatId: meta.id, spawnerConfig: SPAWNER_CONFIG, spawnerTypes: SPAWNER_TYPES, bindings: {},
    });
    expect([...impl.storage.chats.list()]).toEqual([]);
    expect(started).toEqual([]);

    // The call resolves once recorded; the drain then appends it and starts the agent.
    // As the stub does: with the identity the chat was allocated with.
    await impl.deliverAgentCallback(meta.id, "composeEmail", ["a@example.com"], OWNER_USER_ID, "m",
        impl.identityOf("chat", meta.id));
    await waitFor(() => started.length > 0);
    expect([...impl.storage.chats.list()]).toMatchObject([{
      chatId: meta.id, type: "agentCallback", methodName: "composeEmail",
      argsSummary: '[0]: "a@example.com"', bindingName: "composeEmail_ARGS",
    }]);
    expect(started[0].slice(0, 4)).toEqual([
      meta.id, { profile: MODEL, config: BROKEN_MODEL_CONFIG },
      { type: "gadget", id: OWNER.id, name: impl.storage.title.get() }, OWNER_USER_ID,
    ]);
  }));

  it("spawnCallable() with no model still records calls, for a human", () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    impl.startAgent = () => { throw new Error("must not start"); };
    let binding = await spawnerBinding(impl, { ...SPAWNER_CONFIG, modelId: null });

    await binding.spawnCallable("Drafts", SPAWNER_TYPES);
    let [meta] = [...impl.storage.chatMeta.list()];
    await impl.deliverAgentCallback(meta.id, "composeEmail", ["a@example.com"], OWNER_USER_ID, null,
        impl.identityOf("chat", meta.id));
    await waitFor(() => pendingCalls(impl).length === 0);

    expect(callbackNames(impl)).toEqual([["composeEmail", "composeEmail_ARGS"]]);
    expect(impl.storage.chatMeta.get(meta.id).activeAgent).toBeUndefined();
  }));

  // The SpawnedAgent spawnAgent() returns is a persistent stub, restored through the overseer's
  // [restore]() to a SpawnedAgentImpl. Its getAgent() is the AgentSelfLoopback above, so calls
  // through it can't be made here either; workshop-callable-agents.test.ts makes them.
  it("spawnAgent() creates the chat spawnCallable() does and returns a storable handle to it",
      () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    impl.startAgent = () => { throw new Error("must not start"); };
    let binding = await spawnerBinding(impl);

    using spawned = await binding.spawnAgent("Drafts", SPAWNER_TYPES);
    let [meta] = [...impl.storage.chatMeta.list()];
    expect(meta).toMatchObject({ title: "Drafts", spawnerName: "Spawner" });
    expect(impl.storage.chatContext.get(meta.id)).toEqual({
      chatId: meta.id, spawnerConfig: SPAWNER_CONFIG, spawnerTypes: SPAWNER_TYPES, bindings: {},
    });
    expect([...impl.storage.chats.list()]).toEqual([]);

    expect(meta.chatToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(await spawned.getChatToken()).toBe(meta.chatToken);
    using agent = await spawned.getAgent();
    expect(agent).toBeDefined();

    // Stored and read back, the handle restores to the same chat.
    await impl.ctx.storage.put("spawned", spawned);
    using restored = await impl.ctx.storage.get("spawned");
    expect(await restored.getChatToken()).toBe(meta.chatToken);
  }));

  it("each spawned chat gets its own token", () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    let binding = await spawnerBinding(impl);

    using first = await binding.spawnAgent("One", SPAWNER_TYPES);
    using second = await binding.spawnAgent("Two", SPAWNER_TYPES);
    let tokens = [...impl.storage.chatMeta.list()].map(meta => meta.chatToken);
    expect(new Set(tokens).size).toBe(2);
    expect([await first.getChatToken(), await second.getChatToken()]).toEqual(tokens);
  }));

  // Called directly: restoring a stored stub that [restore]() refuses rejects the call, but the
  // test pool also reports the refusal as an unhandled rejection.
  it("a SpawnedAgent stops restoring once its chat is deleted", () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    let binding = await spawnerBinding(impl);

    using _spawned = await binding.spawnAgent("Drafts", SPAWNER_TYPES);
    let [meta] = [...impl.storage.chatMeta.list()];
    let params = {
      type: "spawnedAgent", chatId: meta.id, initiatorUserId: OWNER_USER_ID, initiatorModelId: "m",
      identity: impl.identityOf("chat", meta.id),
    };
    expect(impl.restore(params).getChatToken()).toBe(meta.chatToken);

    impl.storage.chatMeta.delete(meta.id);
    impl.storage.chatContext.delete(meta.id);
    expect(() => impl.restore(params)).toThrow(/chat has been deleted/);
  }));

  it("stop() drops queued calls even mid-drain so the agent does not start, keeping the chat",
      () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    let started = false;
    impl.startAgent = () => { started = true; };
    let binding = await spawnerBinding(impl);

    using spawned = await binding.spawnAgent("Review", SPAWNER_TYPES);
    let [meta] = [...impl.storage.chatMeta.list()];

    // Gate getChatContext after spawnAgent so drainPendingAgentCalls pauses mid-drain.
    let release = gatedFakeUsers(impl);
    // As the stub does: with the identity the chat was allocated with.
    await impl.deliverAgentCallback(meta.id, "review", [1], OWNER_USER_ID, "m",
        impl.identityOf("chat", meta.id));
    expect([...impl.storage.pendingAgentCalls.list()]).toHaveLength(1);

    // stop() returns without waiting for the in-flight drain and clears pending calls synchronously.
    await spawned.stop();
    expect([...impl.storage.pendingAgentCalls.list()]).toEqual([]);

    // Releasing the in-flight drain sees no pending calls left and does not start the agent.
    release();
    await impl.drainPendingAgentCalls(meta.id);
    expect(started).toBe(false);
    expect(messages(impl)).toEqual([]);
    expect(await spawned.getChatToken()).toBe(meta.chatToken);
  }));

  it("stop() ends a running turn as stopped, keeps its steers in the log, and drops queued calls",
      () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    let binding = await spawnerBinding(impl);
    using spawned = await binding.spawnAgent("Review", SPAWNER_TYPES);
    let [{id: chatId}] = [...impl.storage.chatMeta.list()];

    // Safe when idle: nothing is logged.
    await spawned.stop();
    expect(messages(impl)).toEqual([]);

    // Hold the (real) turn open at its first await, then steer it and queue a second call.
    let release!: () => void;
    let held: Promise<void> | undefined = new Promise<void>(resolve => { release = resolve; });
    impl.reconcilePendingGadgets = async () => { await held; };
    await impl.deliverAgentCallback(chatId, "first", [], OWNER_USER_ID, "m",
        impl.identityOf("chat", chatId));
    await waitFor(() => impl.storage.chatMeta.get(chatId).activeAgent !== undefined);
    let meta = impl.storage.chatMeta.get(chatId);
    meta.queuedSteers = [{ text: "Focus on auth", author: OWNER }];
    impl.storage.chatMeta.put(meta);
    await impl.deliverAgentCallback(chatId, "second", [], OWNER_USER_ID, "m",
        impl.identityOf("chat", chatId));

    await spawned.stop();
    held = undefined;
    release();
    await waitFor(() => impl.storage.chatMeta.get(chatId).activeAgent === undefined &&
        messages(impl).some(msg => msg.type === "error"));
    await impl.waitForAgentIdle(chatId);

    // The steer stays in the chat as its sender's message; the second call never starts a turn.
    expect(messages(impl).map(msg => msg.type === "agentCallback" ? msg.methodName : msg.type))
        .toEqual(["first", "message", "agentNudge", "error"]);
    expect(messages(impl)[1]).toMatchObject({ message: "Focus on auth", steered: true });
    expect(messages(impl).at(-1)).toMatchObject({ code: "stopped", message: "Stopped by gadget." });
    expect(impl.storage.chatMeta.get(chatId).queuedSteers).toBeUndefined();
    expect(pendingCalls(impl)).toEqual([]);
    expect([...impl.storage.activeAgents.list()]).toEqual([]);

    // The chat stays, and a later call starts a fresh turn (which fails on the broken model).
    expect(await spawned.getChatToken()).toBe(meta.chatToken);
    await impl.deliverAgentCallback(chatId, "third", [], OWNER_USER_ID, "m",
        impl.identityOf("chat", chatId));
    await waitFor(() => messages(impl).filter(msg => msg.type === "error").length === 2);
    expect(callbackNames(impl).map(([name]) => name)).toEqual(["first", "third"]);
  }));

  // Called directly on a restored SpawnedAgentImpl: vitest-pool-workers reports RPC-stub
  // rejections as unhandled.
  it("stop() throws once the chat is deleted, like getChatToken()", () => freshImpl(async impl => {
    impl.ownerId = OWNER_USER_ID;
    fakeUsers(impl);
    let binding = await spawnerBinding(impl);
    using _spawned = await binding.spawnAgent("Review", SPAWNER_TYPES);
    let [meta] = [...impl.storage.chatMeta.list()];
    let handle = impl.restore({
      type: "spawnedAgent", chatId: meta.id, initiatorUserId: OWNER_USER_ID, initiatorModelId: "m",
      identity: impl.identityOf("chat", meta.id),
    });
    impl.storage.chatMeta.delete(meta.id);
    impl.storage.chatContext.delete(meta.id);
    expect(() => handle.stop()).toThrow(/No such chatId/);
  }));

  it("calls recorded before a restart are delivered when the DO is next constructed", async () => {
    let name = `agent-calls-restart-${++doCounter}`;
    let userId!: string;
    await withImpl(name, async impl => {
      seedChat(impl);
      // The real user DO answers the drain after the restart (its default profile, no model), so
      // the record must name a genuine id in its namespace.
      userId = impl.users.newUniqueId().toString();
      impl.storage.ownerId.put(userId);
      impl.ownerId = userId;
      impl.storage.pendingAgentCalls.put({
        chatId: CHAT_ID, callId: 0, methodName: "survivor", args: [7], argsSummary: "[7]",
        initiatorUserId: userId, initiatorModelId: null,
      });
      impl.storage.nextAgentCallId.put(1);
    });

    await abortAllDurableObjects();

    await withImpl(name, async impl => {
      // #resumeInterruptedAgents found the record with no turn running and kicked the drain.
      await waitFor(() => pendingCalls(impl).length === 0);
      let [msg] = messages(impl);
      expect(msg).toMatchObject({ type: "agentCallback", methodName: "survivor" });
      expect(impl.storage.agentCallbackArgs.get(`${keyString(CHAT_ID)}.${keyString(msg.sequence)}`).args)
          .toEqual([7]);
      expect(impl.storage.chatMeta.get(CHAT_ID).activeAgent).toBeUndefined();
    });
  });

  it("a call queued behind a turn that cannot be resumed is still delivered", async () => {
    let name = `agent-calls-unresumable-${++doCounter}`;
    await withImpl(name, async impl => {
      seedChat(impl);
      let userId = impl.users.newUniqueId().toString();
      impl.storage.ownerId.put(userId);
      impl.ownerId = userId;
      // A turn interrupted by the restart, whose model the real user DO no longer knows...
      impl.storage.chatMeta.put({ ...impl.storage.chatMeta.get(CHAT_ID), activeAgent: MODEL });
      impl.storage.activeAgents.put({
        chatId: CHAT_ID, initiatorUserId: userId, modelId: "gone-model", initiator: OWNER,
        callbackInitiated: false,
      });
      // ...and a call recorded while it was running.
      impl.storage.pendingAgentCalls.put({
        chatId: CHAT_ID, callId: 0, methodName: "queuedBehind", args: [], argsSummary: "",
        initiatorUserId: userId, initiatorModelId: null,
      });
      impl.storage.nextAgentCallId.put(1);
    });

    await abortAllDurableObjects();

    await withImpl(name, async impl => {
      // The resume fails on the model lookup and tears the turn down; that path hands off to the
      // drain like a completed turn does, rather than leaving the call recorded until the next
      // event happens to arrive.
      await waitFor(() => pendingCalls(impl).length === 0);
      expect(messages(impl).map(msg => msg.type === "agentCallback" ? msg.methodName : msg.type))
          .toEqual(["error", "queuedBehind"]);
      expect(impl.storage.chatMeta.get(CHAT_ID).activeAgent).toBeUndefined();
      expect([...impl.storage.activeAgents.list()]).toEqual([]);
    });
  });
});
