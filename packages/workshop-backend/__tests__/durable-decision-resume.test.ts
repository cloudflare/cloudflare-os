import { env, RpcStub } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionState, AiChatAuthorInfo, UserNotification } from "@gadgets/workshop-shared/api";
import { PROPERTY_RUN_OPTIONS } from "@gadgets/scripts/property-runs";
import type { OverseerDurableObject } from "../src/overseer";
import { UserDurableObject } from "../src/user";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import { openFakeOverseer } from "./fixtures";

const CHAT = 1;
const USER = {type: "user" as const, id: "original-user", name: "Original user"};
const MODEL = {
  profile: {type: "agent" as const, id: "resume-model", name: "Resume model"},
  config: {provider: "anthropic" as const, model: "resume-model", apiToken: "test-key",
    apiUrl: "https://decision-resume.test"},
};
type Impl = OverseerDurableObject["impl"];
type Kind = "connection" | "action";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// Answers each model request with "Done.", or, while `stages()` holds, with an executeCode call.
function inference(gate?: Promise<void>, stages = () => false) {
  let count = 0;
  const fetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== MODEL.config.apiUrl) return fetch(input, init);
    count++;
    const call = stages();
    const events = [
      {type: "message_start", message: {id: "resume", type: "message", role: "assistant",
        model: MODEL.profile.id, content: [], stop_reason: null, stop_sequence: null,
        usage: {input_tokens: 1, output_tokens: 1}}},
      {type: "content_block_start", index: 0, content_block: call
        ? {type: "tool_use", id: `stage-${count}`, name: "executeCode", input: {}} : {type: "text", text: ""}},
      {type: "content_block_delta", index: 0, delta: call
        ? {type: "input_json_delta", partial_json: `{"code": "stage"}`} : {type: "text_delta", text: "Done."}},
      {type: "content_block_stop", index: 0},
      {type: "message_delta", delta: {stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null},
        usage: {output_tokens: 1}},
      {type: "message_stop"},
    ];
    const response = new Response(events.map(e =>
      `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      {headers: {"content-type": "text/event-stream"}});
    return gate ? gate.then(() => response) : Promise.resolve(response);
  });
  return () => count;
}

// Records the body of each model request, passing it on to the current fetch stub.
function modelRequestBodies() {
  const bodies: string[] = [], answer = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === MODEL.config.apiUrl) {
      bodies.push(input instanceof Request ? await input.clone().text() : String(init?.body));
    }
    return answer(input, init);
  });
  return bodies;
}

// A user's draft edit, left in the chat's change stream for the next turn or Retry to save as a
// `changes` record. An empty change needs no gadget to touch.
function addDraftEdit(impl: Impl) {
  impl.storage.chatChanges.put({chatId: CHAT, generation: 0, revision: 1,
    timestamp: new Date(), author: USER, change: {}});
  const meta = impl.storage.chatMeta.get(CHAT)!;
  impl.storage.chatMeta.put({...meta, codeBase: {pins: [], generation: 0, revision: 1}});
}

function request(impl: Impl, kind: Kind, requestId = "1:connection") {
  if (kind === "connection") {
    impl.addChatMessages(CHAT, MODEL.profile, [{type: "connectionRequest", requestId,
      vendorId: "calendar", vendorName: "Calendar", reason: "Read events", state: "pending"}]);
  } else {
    impl.storage.actions.put({id: 7, gatekeeperId: 31, type: "action", action: 42,
      createdAt: new Date(), state: "pending", caller: {from: "agent", chatId: CHAT},
      description: {title: "Edit", description: "Edit", implementsRevert: false, awaitDecision: true}});
    impl.addChatMessages(CHAT, MODEL.profile, [{type: "action", actionId: 7}]);
  }
}

function decide(impl: Impl, kind: Kind) {
  if (kind === "action") {
    const action = impl.storage.actions.get(7)!;
    impl.storage.actions.put({...action, state: "approved"});
  } else {
    const msg = [...impl.storage.chats.list()].findLast(m => m.type === "connectionRequest")!;
    if (msg.type !== "connectionRequest") throw new Error("Missing request");
    impl.storage.chats.put({...msg, state: "accepted", gatekeeperId: 31});
  }
}

async function scenario(kind: Kind | null = "connection", active = false, initiator: AiChatAuthorInfo = USER) {
  const stub = env.TEST_OVERSEER.getByName(crypto.randomUUID());
  const user = env.TEST_USER.getByName(crypto.randomUUID());
  await runInDurableObject(user, instance => {
    instance["storage"].profile.put(USER);
    instance["storage"].aiModels.put(MODEL);
  });
  await user.newWorkspace(stub.id.toString(), "Resume");
  const visit = <T>(fn: (impl: Impl) => T | Promise<T>) =>
    runInDurableObject(env.TEST_OVERSEER.get(stub.id), ({impl}) => fn(impl));
  await visit(impl => {
    impl.storage.version.put(OVERSEER_STORAGE_VERSION);
    impl.storage.ownerId.put(user.id.toString());
    impl.ownerId = user.id.toString();
  });
  await visit(impl => {
    const timestamp = impl.getChatTimestamp();
    impl.storage.chatMeta.put({id: CHAT, title: "Resume", mode: "auto", started: timestamp, lastActive: timestamp,
      ...(active ? {activeAgent: MODEL.profile} : {})});
    impl.storage.chatContext.put({chatId: CHAT, bindings: {}, alwaysAvailableCapsuleIds: []});
    if (!kind) return;  // A new chat.
    impl.addChatMessages(CHAT, USER, [{type: "message", message: "Do the work"}]);
    request(impl, kind);
    impl.storage.activeAgents.put({chatId: CHAT, modelId: MODEL.profile.id,
      initiatorUserId: user.id.toString(), initiator, callbackInitiated: initiator.type === "gadget"});
  });
  return {stub, user, visit};
}

async function reset(stub: DurableObjectStub<OverseerDurableObject>) {
  // Crash the source even if owned-workspace background I/O is still in flight. Idle eviction
  // waits for that I/O; these cases exercise recovery of the committed execution row instead.
  await expect(runInDurableObject(env.TEST_OVERSEER.get(stub.id), (_, ctx) => {
    ctx.abort("Injected decision recovery reset");
  })).rejects.toThrow("Injected decision recovery reset");
}

// A gatekeeper class cannot be minted in a test: record connection 31 with one the workspace
// never instantiates, and answer what a decision asks of its facet.
function fakeGatekeeper(impl: Impl, applyAction: () => Promise<void> = async () => {}) {
  impl.storage.gatekeepers.put({id: 31, class: {} as any,
    creationSpec: {type: "gatekeeper", vendorId: "testvendor", typeUrlPattern: "https://*"}});
  vi.spyOn(impl, "getGatekeeperFacet").mockResolvedValue({applyAction, rejectAction: async () => {}} as
      unknown as Awaited<ReturnType<Impl["getGatekeeperFacet"]>>);
}

function decisionClient(impl: Impl, profile = USER, overrides: object = {}) {
  const userId = profile.id === USER.id ? impl.ownerId : env.TEST_USER.idFromName(profile.id).toString();
  return openFakeOverseer(impl.storage, {ownerId: impl.ownerId, userId, impl: {
    users: {idFromString: (id: string) => id,
      get: (id: string) => ({id: {toString: () => id}, whoami: async () => profile,
        getChatContext: async () => ({profile: USER, aiModel: MODEL}), recordSharedWorkspaceOpen: async () => {}})},
    nextChatSequencePeek: impl.nextChatSequencePeek.bind(impl),
    chatHead: impl.chatHead.bind(impl),
    chatHeadUpdatedAt: impl.chatHeadUpdatedAt.bind(impl),
    chatParticipationDefault: impl.chatParticipationDefault.bind(impl),
    rememberDecisionInitiator: impl.rememberDecisionInitiator.bind(impl),
    resumeAgentAfterDecision: impl.resumeAgentAfterDecision.bind(impl),
    getChatTimestamp: impl.getChatTimestamp.bind(impl),
    assertChatNotActive: impl.assertChatNotActive.bind(impl),
    restoreSettled: impl.restoreSettled.bind(impl),
    releaseHeldAgentCalls: impl.releaseHeldAgentCalls.bind(impl),
    materializeChatChanges: impl.materializeChatChanges.bind(impl),
    addChatMessages: impl.addChatMessages.bind(impl),
    startAgent: impl.startAgent.bind(impl),
    drainAutoApprovals: impl.drainAutoApprovals.bind(impl),
    ...overrides,
  }});
}

function modelLookup(impl: Impl, lookup: () => Promise<{profile: typeof USER, aiModel: typeof MODEL}>) {
  // Hold/fail the caller-side read, without an unrelated user-DO RPC keeping an eviction alive.
  impl.users = new Proxy(impl.users, {
    get(target, key) {
      if (key === "idFromString") return (id: string) => target.idFromString(id);
      if (key === "idFromName") return (name: string) => target.idFromName(name);
      if (key === "get") return (id: DurableObjectId) => new Proxy(target.get(id), {
        get(user, method) {
          if (method === "getChatContext") return lookup;
          if (method === "publishNotification") return async () => {};
          return Reflect.get(user, method);
        },
      });
      return Reflect.get(target, key);
    },
  });
}

function recordNotifications() {
  const notifications: [string, UserNotification][] = [];
  vi.spyOn(UserDurableObject.prototype, "publishNotification").mockImplementation(async function(notification) {
    notifications.push([this.ctx.id.toString(), notification]);
  });
  return notifications;
}

describe("awaitingDecision on a chat's metadata", () => {
  const delivered = (impl: Impl) => impl.chatMetaForClient(impl.storage.chatMeta.get(CHAT)!);

  // What a metadata subscriber hears from now on: whether each delivery says the chat is waiting,
  // and whether its agent is responding.
  function listen(impl: Impl) {
    const heard: {awaiting?: true, responding: boolean}[] = [];
    impl.storage.chatMeta.subscribe({add() {}, remove() {}, update: (_, record) => {
      const meta = impl.chatMetaForClient(record);
      heard.push({awaiting: meta.awaitingDecision, responding: meta.activeAgent !== undefined});
    }});
    return heard;
  }

  async function openClient(s: Awaited<ReturnType<typeof scenario>>) {
    return env.TEST_OVERSEER.get(s.stub.id).open(s.user.id.toString(), USER.id, new RpcStub(() => {}));
  }

  it("is absent with no request, and while the agent is responding", async () => {
    for (const s of [await scenario(null), await scenario("connection", true)]) {
      await s.visit(impl => { expect(delivered(impl).awaitingDecision).toBeUndefined(); });
    }
  });

  it.each([["connection", false], ["action", false], ["connection", true], ["action", true]] as const)(
      "reports a pending %s request until it is denied (legacy pause: %s)", async (kind, legacy) => {
    const s = await scenario(kind);
    let heard: ReturnType<typeof listen> = [];
    await s.visit(impl => {
      if (legacy) impl.storage.activeAgents.delete(CHAT);
      expect(delivered(impl).awaitingDecision).toBe(true);
      fakeGatekeeper(impl);
      heard = listen(impl);
    });
    using client = await openClient(s);
    await (kind === "connection" ? client.denyConnectionRequest("1:connection") : client.rejectAction(7));
    // A denial resumes nothing, which is the write subscribers would otherwise hear it through.
    // (A denied action is also sent again as it leaves its chat's pending actions.)
    expect(heard).not.toHaveLength(0);
    for (const update of heard) expect(update).toEqual({awaiting: undefined, responding: false});
  });

  it("is not sent again when a turn ends with no decision", async () => {
    const s = await scenario("connection");
    await s.visit(impl => {
      // As an ordinary turn's teardown leaves the chat, before it checks for a decision to resume.
      impl.storage.activeAgents.delete(CHAT);
      const heard = listen(impl);
      impl.resumeAgentAfterDecision(CHAT);
      expect(heard).toEqual([]);
    });
  });

  it("is cleared when an approval resumes the turn", async () => {
    const requests = inference(), s = await scenario("action");
    let heard: ReturnType<typeof listen> = [];
    await s.visit(impl => {
      fakeGatekeeper(impl);
      heard = listen(impl);
    });
    using client = await openClient(s);
    await client.approveAction(7);
    expect(heard).toContainEqual({awaiting: undefined, responding: true});
    expect(heard.filter(({awaiting}) => awaiting)).toEqual([]);
    await s.visit(impl => impl.waitForAllAgentsToComplete());
    expect(requests()).toBe(1);
  });

  // A call held since a rollback is put in the chat without a turn being started for it (see
  // #drainPendingAgentCalls in overseer.ts), which may be while a turn waits on a decision.
  it("resumes a turn whose decision is made after held calls were put under its request", async () => {
    const requests = inference(), bodies = modelRequestBodies(), s = await scenario("action");
    await s.visit(impl => {
      fakeGatekeeper(impl);
      const sequence = impl.nextChatSequence(CHAT);
      impl.storage.agentCallbackArgs.put({chatId: CHAT, sequence, args: []});
      impl.storage.chats.put({chatId: CHAT, sequence, timestamp: impl.getChatTimestamp(),
        author: USER, type: "agentCallback", methodName: "sendInvoice", argsSummary: "",
        bindingName: "sendInvoice_ARGS", held: true});
      impl.postAgentErrorMessage(CHAT, USER, "Held.", "workspace_restored");
      expect(delivered(impl).awaitingDecision).toBe(true);
    });
    using client = await openClient(s);
    await client.approveAction(7);
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
    });
    expect(requests()).toBe(1);
    expect(bodies[0]).toContain("have been approved and applied");
    expect(bodies[0]).not.toContain("sendInvoice");
  });

  it("is cleared when the action's connection is deleted, which rejects the action once", async () => {
    const s = await scenario("action");
    let analytics: {event_name: string}[] = [];
    await s.visit(impl => {
      fakeGatekeeper(impl);
      vi.spyOn(impl, "recordGadgetAnalytics").mockImplementation(event => { analytics.push(event); });
    });
    // In the object: a GatekeeperClient is a Cap'n Web target, which Workers RPC can't carry.
    await runInDurableObject(env.TEST_OVERSEER.get(s.stub.id), async instance => {
      using client = await instance.open(s.user.id.toString(), USER.id, new RpcStub(() => {}));
      using gatekeeper = await client.getGatekeeperById(31);
      // The second call races the first, as a double-submitted delete would.
      await Promise.all([gatekeeper.remove(), gatekeeper.remove()]);
    });
    await s.visit(impl => {
      expect(impl.storage.actions.get(7)).toMatchObject({state: "rejected", resolvedBy: USER});
      expect(delivered(impl).awaitingDecision).toBeUndefined();
    });
    expect(analytics.filter(event => event.event_name === "connection_removed")).toHaveLength(1);
  });

  it("survives a deletion attempted while an approval waits on the gatekeeper", async () => {
    inference();
    const s = await scenario("action");
    const reached = Promise.withResolvers<void>(), applying = Promise.withResolvers<void>();
    await runInDurableObject(env.TEST_OVERSEER.get(s.stub.id), async ({impl}) => {
      fakeGatekeeper(impl, () => { reached.resolve(); return applying.promise; });
    });
    await runInDurableObject(env.TEST_OVERSEER.get(s.stub.id), async instance => {
      using client = await instance.open(s.user.id.toString(), USER.id, new RpcStub(() => {}));
      using gatekeeper = await client.getGatekeeperById(31);
      const approval = client.approveAction(7);
      await reached.promise;
      // Refused before anything changes, so the approval records the only outcome.
      await expect(gatekeeper.remove()).rejects.toThrow("still in progress");
      expect(instance.impl.storage.gatekeepers.get(31)).toBeDefined();
      applying.resolve();
      await approval;
      expect(instance.impl.storage.actions.get(7)).toMatchObject({state: "approved"});
      // Once the decision lands, the deletion goes through with nothing left to reject.
      await gatekeeper.remove();
      expect(instance.impl.storage.gatekeepers.get(31)).toBeUndefined();
      expect(instance.impl.storage.actions.get(7)).toMatchObject({state: "approved"});
      await instance.impl.waitForAllAgentsToComplete();
    });
  });
});

describe("decision handoff using the existing execution row", () => {
  it.each(["connection", "action"] as const)("recovers a committed %s decision, before or after teardown", async kind => {
    const requests = inference();
    for (const active of [false, true]) {
      const s = await scenario(kind, active);
      await s.visit(async impl => {
        decide(impl, kind); // Simulate the boundary immediately before the resume claim.
        await impl.ctx.storage.sync();
      });
      await reset(s.stub);
      await s.visit(async impl => {
        await impl.waitForAllAgentsToComplete();
        expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
        expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
        expect([...impl.storage.chats.list()].filter(m => m.type === "agentNudge")).toHaveLength(1);
      });
    }
    expect(requests()).toBe(2);
  });

  it("claims the row, note, busy state and alarm before model lookup; recovery needs no browser", async () => {
    const requests = inference(), s = await scenario();
    const gate = Promise.withResolvers<void>();
    const lookup = vi.fn(async () => {
      await gate.promise;
      return {profile: USER, aiModel: MODEL};
    });
    await expect(s.visit(async impl => {
      modelLookup(impl, lookup);
      using client = await decisionClient(impl);
      await client.acceptConnectionRequest("1:connection", {gatekeeperId: 31});
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toEqual(MODEL.profile);
      expect(impl.storage.activeAgents.get(CHAT)?.initiatorUserId).toBe(s.user.id.toString());
      expect(await impl.ctx.storage.getAlarm()).not.toBeNull();
      expect([...impl.storage.chats.list()].filter(m => m.type === "agentNudge")).toHaveLength(1);
      await impl.ctx.storage.sync();
      expect(lookup).toHaveBeenCalledTimes(1);
      impl.ctx.abort("Injected reset after synchronous claim");
    })).rejects.toThrow(/Injected reset/);
    gate.resolve();
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
    });
    expect(requests()).toBe(1);
  });

  it("adopts a legacy pause and reports a missing/disabled model without failing its decision", async () => {
    const s = await scenario();
    const reason = "This model was disabled by an administrator.";
    await s.visit(async impl => {
      impl.storage.activeAgents.delete(CHAT); // The format main used for paused chats.
      modelLookup(impl, vi.fn().mockRejectedValue(new Error(reason)));
      using client = await decisionClient(impl);
      await expect(client.acceptConnectionRequest("1:connection", {gatekeeperId: 31})).resolves.toBeUndefined();
      await impl.waitForAllAgentsToComplete();
      expect([...impl.storage.chats.list()]).toContainEqual(expect.objectContaining({
        type: "connectionRequest", state: "accepted", gatekeeperId: 31,
      }));
      expect([...impl.storage.chats.list()]).toContainEqual(expect.objectContaining({
        type: "error", message: expect.stringContaining(reason),
      }));
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
    });
  });

  // Rules have no effect: chat modes replaced them (see Overseer.setAutoApprovedActionKind()).
  it.each([1, 2])("enabling a rule applies nothing of a legacy pause with %i pending actions", async count => {
    const s = await scenario("action"), requests = inference();
    await s.visit(async impl => {
      impl.storage.activeAgents.delete(CHAT);
      modelLookup(impl, async () => ({profile: USER, aiModel: MODEL}));
      // The gatekeeper's apply is stubbed; the kernel records each action as applied.
      const apply = vi.fn(async () => {});
      fakeGatekeeper(impl, apply);
      const action = impl.storage.actions.get(7)!;
      if (action.type !== "action") throw new Error("Missing action");
      const actionKind = {tag: "edit", label: "Edits"};
      for (let i = 0; i < count; i++) {
        impl.storage.actions.put({...action, id: 7 + i, description: {
          ...action.description, autoApprovable: true, actionKind,
        }});
        if (i) impl.addChatMessages(CHAT, MODEL.profile, [{type: "action", actionId: 7 + i}]);
      }
      const background: Promise<unknown>[] = [];
      using client = await decisionClient(impl, USER, {ctx: {
        id: impl.ctx.id, exports: impl.ctx.exports,
        waitUntil: (task: Promise<unknown>) => { background.push(task); },
      }});
      await client.setAutoApprovedActionKind(31, actionKind);
      await Promise.all(background);
      expect(impl.storage.autoApproveTags.get("31:edit")?.enabledBy).toEqual(USER);
      await impl.waitForAllAgentsToComplete();
      expect(apply).not.toHaveBeenCalled();
      expect([...impl.storage.actions.pendingByGatekeeper.get(31)]).toHaveLength(count);
      expect([...impl.storage.chats.list()].filter(m => m.type === "agentNudge")).toHaveLength(0);
    });
    expect(requests()).toBe(0);
  });

  it("records a connection decision with no agent author without attempting a model lookup", async () => {
    const s = await scenario();
    await s.visit(async impl => {
      impl.storage.activeAgents.delete(CHAT);
      for (const msg of impl.storage.chats.list()) {
        if (msg.type === "connectionRequest") impl.storage.chats.put({...msg, author: USER});
      }
      const lookup = vi.fn(); modelLookup(impl, lookup);
      using client = await decisionClient(impl);
      await client.acceptConnectionRequest("1:connection", {gatekeeperId: 31});
      expect(lookup).not.toHaveBeenCalled();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
    });
  });

  it.each([false, true])("keeps caller and model authority together (legacy pause: %s)", async legacy => {
    const s = await scenario(), requests = inference();
    await s.visit(async impl => {
      if (legacy) impl.storage.activeAgents.delete(CHAT);
      const gate = Promise.withResolvers<void>();
      const approver = {...USER, id: "approver", name: "Approver"};
      impl.storage.collaborators.put({profile: approver,
        addedBy: [{type: "user", sharer: USER.id, role: "build", created: new Date()}]});
      modelLookup(impl, async () => { await gate.promise; return {profile: USER, aiModel: MODEL}; });
      using client = await decisionClient(impl, approver);
      await client.acceptConnectionRequest("1:connection", {gatekeeperId: 31});
      const record = impl.storage.activeAgents.get(CHAT)!;
      expect(record.initiator).toEqual(legacy ? approver : USER);
      expect(record.initiatorUserId).toBe(legacy
        ? env.TEST_USER.idFromName(approver.id).toString() : s.user.id.toString());
      expect(env.TEST_USER.idFromName(approver.id).toString()).not.toBe(s.user.id.toString());
      gate.resolve();
      await impl.waitForAllAgentsToComplete();
    });
    expect(requests()).toBe(1);
  });

  // What a rollback restores holds the turns that were under way at the instant restored, and
  // going on with one would do again what it did after that, at services no rollback reaches.
  // A turn is told by when it began: making the decision it waited on does not make it newer.
  it.each<[string, number | undefined, number | undefined, number, string]>([
    ["stops a turn that began before the workspace was rolled back, when its decision is made " +
      "after", -60_000, -30_000, 0, "workspace_restored"],
    ["resumes a turn that began after the workspace was rolled back", -60_000, -90_000, 1, ""],
    ["stops a turn from before turns said when they began, in a workspace rolled back since",
      undefined, -30_000, 0, "workspace_restored"],
    ["resumes such a turn in a workspace never rolled back", undefined, 0, 1, ""],
    ["does not resume a turn while it cannot tell whether the workspace was rolled back",
      -60_000, undefined, 0, ""],
  ])("%s", async (_name, began, rolledBack, inferences, code) => {
    const s = await scenario(), requests = inference();
    await s.visit(async impl => {
      // Times before this instance started: the turn paused, the workspace was rolled back or
      // not, and the decision is made now.
      const before = (ago: number | undefined) => ago && impl.streamGeneration + ago;
      impl.storage.activeAgents.put({...impl.storage.activeAgents.get(CHAT)!, startedAt: before(began)});
      vi.spyOn(impl, "rolledBackAt").mockResolvedValue(before(rolledBack));
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      const errors = [...impl.storage.chats.list()].filter(message => message.type === "error");
      if (inferences) expect(errors).toEqual([]);
      else if (code) expect(errors).toMatchObject([{code, message: expect.stringContaining("restored")}]);
      else expect(errors).toMatchObject([{message: expect.stringContaining("cannot tell whether")}]);
    });
    expect(requests()).toBe(inferences);
  });

  // A call that started the turn came back with it, already in the chat: no turn a later call
  // starts is given it, and a member's Retry runs the turn again with it.
  it.each([["the next call's turn is not given", false], ["a Retry is given", true]] as const)(
      "holds the calls that started a turn stopped for a rollback, which %s", async (_name, retried) => {
    const s = await scenario(null), gadget = {type: "gadget", id: USER.id, name: "Resume"} as const;
    const callback = (impl: Impl, methodName: string) => {
      const sequence = impl.nextChatSequence(CHAT);
      impl.storage.agentCallbackArgs.put({chatId: CHAT, sequence, args: []});
      impl.storage.chats.put({chatId: CHAT, sequence, timestamp: impl.getChatTimestamp(),
        author: gadget, type: "agentCallback", methodName, argsSummary: "",
        bindingName: `${methodName}_ARGS`});
    };
    await s.visit(async impl => {
      // The call started a turn, which asked for a connection and was waiting when restored.
      callback(impl, "sendInvoice");
      request(impl, "connection");
      impl.storage.activeAgents.put({chatId: CHAT, modelId: MODEL.profile.id,
        initiatorUserId: s.user.id.toString(), initiator: gadget, callbackInitiated: true,
        startedAt: impl.streamGeneration - 60_000});
      vi.spyOn(impl, "rolledBackAt").mockResolvedValue(impl.streamGeneration - 30_000);
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await impl.waitForAllAgentsToComplete();
      const log = [...impl.storage.chats.list()];
      expect(log.at(-1)).toMatchObject({type: "error", code: "workspace_restored",
        message: expect.stringContaining("Retry to have it handle its call(s) again")});
      expect(log.find(m => m.type === "agentCallback")).toMatchObject({methodName: "sendInvoice", held: true});

      inference();
      const bodies = modelRequestBodies();
      if (retried) {
        using client = await decisionClient(impl);
        await client.retryAgent(CHAT, MODEL.profile.id);
      } else {
        callback(impl, "refresh");
        impl.storage.chatMeta.put({...impl.storage.chatMeta.get(CHAT)!, activeAgent: MODEL.profile});
        impl.startAgent(CHAT, MODEL, gadget, s.user.id.toString(), true);
      }
      await impl.waitForAllAgentsToComplete();
      expect(bodies).toHaveLength(1);
      expect(bodies[0].includes("sendInvoice")).toBe(retried);
      expect(bodies[0].includes("refresh")).toBe(!retried);
      expect([...impl.storage.chats.list()].some(m => m.type === "agentCallback" && m.held)).toBe(!retried);
    });
  });

  // However the turn ends: the rollback is asked of apart from the model, and a turn that cannot
  // be told not to have come back is treated as one that did.
  it.each<[string, number | undefined, boolean, RegExp]>([
    ["its model is gone", -30_000, true, /restored to an earlier time/],
    ["the workspace cannot tell whether it was rolled back", undefined, false, /cannot tell whether/],
  ])("holds the calls of a turn that is not resumed when %s", async (_name, rolledBack, modelGone, said) => {
    const s = await scenario(null), gadget = {type: "gadget", id: USER.id, name: "Resume"} as const;
    await s.visit(async impl => {
      const sequence = impl.nextChatSequence(CHAT);
      impl.storage.agentCallbackArgs.put({chatId: CHAT, sequence, args: []});
      impl.storage.chats.put({chatId: CHAT, sequence, timestamp: impl.getChatTimestamp(),
        author: gadget, type: "agentCallback", methodName: "sendInvoice", argsSummary: "",
        bindingName: "sendInvoice_ARGS"});
      request(impl, "connection");
      impl.storage.activeAgents.put({chatId: CHAT, modelId: MODEL.profile.id,
        initiatorUserId: s.user.id.toString(), initiator: gadget, callbackInitiated: true,
        startedAt: impl.streamGeneration - 60_000});
      vi.spyOn(impl, "rolledBackAt")
          .mockResolvedValue(rolledBack === undefined ? undefined : impl.streamGeneration + rolledBack);
      if (modelGone) modelLookup(impl, async () => { throw new Error("No such model: gone"); });
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await impl.waitForAllAgentsToComplete();
      const log = [...impl.storage.chats.list()];
      expect(log.at(-1)).toMatchObject({type: "error", message: expect.stringMatching(said)});
      expect(log.find(m => m.type === "agentCallback")).toMatchObject({methodName: "sendInvoice", held: true});
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
    });
  });

  // A checkpoint made past a held call left it out: handing the call over drops it, and the
  // chat's metadata must point at the one before, not at one that is gone.
  it("a Retry that hands calls over leaves the chat on the checkpoint before them", async () => {
    const s = await scenario(null);
    await s.visit(async impl => {
      impl.addChatMessages(CHAT, USER, [{type: "message", message: "Earlier"}]);
      impl.addChatMessages(CHAT, MODEL.profile, [{type: "message", message: "Done."}]);
      const sequence = impl.nextChatSequence(CHAT);
      impl.storage.agentCallbackArgs.put({chatId: CHAT, sequence, args: []});
      impl.storage.chats.put({chatId: CHAT, sequence, timestamp: impl.getChatTimestamp(),
        author: USER, type: "agentCallback", methodName: "sendInvoice", argsSummary: "",
        bindingName: "sendInvoice_ARGS", held: true});
      impl.postAgentErrorMessage(CHAT, USER, "Held.", "workspace_restored");
      for (const compactedTo of [sequence, sequence + 2]) {
        impl.storage.chatCompactions.put({chatId: CHAT, compactedTo, summary: "Earlier work.",
          chatBindings: [], nextChangeId: 0});
      }
      impl.storage.chatMeta.put({...impl.storage.chatMeta.get(CHAT)!, compactedTo: sequence + 2,
        totalTokens: 9_000});

      inference();
      const bodies = modelRequestBodies();
      using client = await decisionClient(impl);
      await client.retryAgent(CHAT, MODEL.profile.id);
      await impl.waitForAllAgentsToComplete();

      expect(impl.storage.chatMeta.get(CHAT)?.compactedTo).toBe(sequence);
      expect([...impl.storage.chatCompactions.list()].map(c => c.compactedTo)).toEqual([sequence]);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain("sendInvoice_ARGS");
    });
  });

  // The calls a turn had not finished with at the instant restored are held by the first
  // instance to learn of the restore. Until one has, a turn would be given them, whatever
  // starts it.
  it("runs no turn while it cannot tell whether a restore brought the chat back", async () => {
    const s = await scenario(null), requests = inference();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await s.visit(async impl => {
      impl.addChatMessages(CHAT, USER, [{type: "message", message: "Do the work"}]);
      // The next instance cannot reach its owner's account.
      impl.storage.ownerId.put("unreachable");
      await impl.ctx.storage.sync();
    });
    await reset(s.stub);
    await s.visit(async impl => {
      expect(await impl.restoreSettled()).toBe(false);
      impl.storage.chatMeta.put({...impl.storage.chatMeta.get(CHAT)!, activeAgent: MODEL.profile});
      impl.startAgent(CHAT, MODEL, USER, s.user.id.toString());
      await impl.waitForAllAgentsToComplete();
      expect([...impl.storage.chats.list()].at(-1)).toMatchObject({type: "error",
        message: expect.stringContaining("cannot tell whether")});
      using client = await decisionClient(impl);
      await expect(client.retryAgent(CHAT, MODEL.profile.id)).rejects.toThrow(/cannot tell whether/);
    });
    expect(requests()).toBe(0);
  });

  // An instance that finds a turn paused, its record still in place, tells its initiator of the
  // pause as the turn's own end would have. One that came back with a rollback paused before
  // it, and they were told then: their account has dropped what it held, and would alert again.
  it.each([["tells of a pause it recovers", false, 1], ["tells of none that a rollback brought back", true, 0]])(
      "%s", async (_name, rolledBack, alerts) => {
    const s = await scenario("connection", true);
    await s.visit(impl => impl.ctx.storage.sync());
    if (rolledBack) {
      await s.user.recordWorkspaceRollback(s.stub.id.toString(), Date.now() + 2_000, 8);
    }
    await reset(s.stub);
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect([...impl.storage.chatNotifications.list()].map(event => event.kind))
          .toEqual(Array.from({length: alerts}, () => "permissionRequested"));
    });
  });

  // An ordinary restart, with the owner's account out of reach for a moment: the pause is not
  // taken for one a rollback brought back, which would never be told of.
  it("keeps a recovered pause to be told of while it cannot tell whether a rollback brought it back", async () => {
    const s = await scenario("connection", true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await s.visit(async impl => {
      impl.storage.ownerId.put("unreachable");
      await impl.ctx.storage.sync();
    });
    await reset(s.stub);
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect([...impl.storage.chatNotifications.list()]).toEqual([]);
      expect(impl.storage.activeAgents.get(CHAT)).toBeDefined();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeDefined();

      // The account answers by the time the alarm asks again.
      impl.storage.ownerId.put(s.user.id.toString());
      impl.ownerId = s.user.id.toString();
      await (impl as any).runAlarmTasks();
      await impl.waitForAllAgentsToComplete();
      expect([...impl.storage.chatNotifications.list()].map(event => event.kind))
          .toEqual(["permissionRequested"]);
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
    });
  });

  // A Retry that was handed held calls is handling them, whatever started it: brought back
  // unfinished by a later rollback, it is stopped and they are held again.
  it("holds again the calls a Retry was handed, when a rollback brings that Retry back unfinished", async () => {
    const s = await scenario(null), gate = Promise.withResolvers<void>();
    const stalled = inference(gate.promise);
    const held = (impl: Impl) => [...impl.storage.chats.list()]
        .flatMap(m => m.type === "agentCallback" && m.held ? [m.methodName] : []);
    await s.visit(async impl => {
      const sequence = impl.nextChatSequence(CHAT);
      impl.storage.agentCallbackArgs.put({chatId: CHAT, sequence, args: []});
      impl.storage.chats.put({chatId: CHAT, sequence, timestamp: impl.getChatTimestamp(),
        author: USER, type: "agentCallback", methodName: "sendInvoice", argsSummary: "",
        bindingName: "sendInvoice_ARGS", held: true});
      impl.postAgentErrorMessage(CHAT, USER, "Held.", "workspace_restored");
      using client = await decisionClient(impl);
      await client.retryAgent(CHAT, MODEL.profile.id);
      await vi.waitFor(() => expect(stalled()).toBe(1));
      expect(held(impl)).toEqual([]);
      await impl.ctx.storage.sync();
    });
    // Rolled back to a time at which that Retry was running.
    await s.user.recordWorkspaceRollback(s.stub.id.toString(), Date.now() + 2_000, 8);
    await reset(s.stub);
    gate.resolve();
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect([...impl.storage.chats.list()].at(-1)).toMatchObject({type: "error",
        code: "workspace_restored", message: expect.stringContaining("Retry to have it handle")});
      expect(held(impl)).toEqual(["sendInvoice"]);
    });
    expect(stalled()).toBe(1);
  });

  it("does not ask whether the workspace was rolled back for a turn that began in this instance", async () => {
    const s = await scenario(), requests = inference();
    await s.visit(async impl => {
      impl.storage.activeAgents.put({...impl.storage.activeAgents.get(CHAT)!, startedAt: Date.now()});
      const asked = vi.spyOn(impl, "rolledBackAt");
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await impl.waitForAllAgentsToComplete();
      expect(asked).not.toHaveBeenCalled();
    });
    expect(requests()).toBe(1);
  });

  it("does not resume a collaborator whose original build authority was revoked", async () => {
    const s = await scenario(), requests = inference();
    await s.visit(async impl => {
      impl.ownerId = env.TEST_USER.idFromName("another-user").toString();
      const authorize = vi.spyOn(impl, "authorizeCollaborator").mockResolvedValue(null);
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await impl.waitForAllAgentsToComplete();
      expect(authorize).toHaveBeenCalledWith(USER.id, expect.anything(), {requireBuild: true});
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect([...impl.storage.chats.list()]).toContainEqual(expect.objectContaining({
        type: "error", message: expect.stringContaining("no longer has build access"),
      }));
    });
    expect(requests()).toBe(0);
  });

  it("a stale model lookup cannot clear a successor's execution or post its error", async () => {
    const s = await scenario(), requests = inference();
    await s.visit(async impl => {
      const gate = Promise.withResolvers<void>(), setup = Promise.withResolvers<void>();
      const lookup = vi.fn(async () => { await gate.promise; throw new Error("Old model unavailable"); });
      modelLookup(impl, lookup);
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      impl.destroyLiveChat(CHAT);
      const successor = {...MODEL, profile: {...MODEL.profile, id: "successor-model"}};
      const meta = impl.storage.chatMeta.get(CHAT)!;
      impl.storage.chatMeta.put({...meta, activeAgent: successor.profile});
      vi.spyOn(impl, "reconcilePendingGadgets").mockImplementationOnce(() => setup.promise);
      const errors = vi.spyOn(impl.logger, "error");
      impl.startAgent(CHAT, successor, USER, s.user.id.toString());
      gate.resolve();
      await vi.waitFor(() => expect(errors).toHaveBeenCalled());
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toEqual(successor.profile);
      expect(impl.storage.activeAgents.get(CHAT)?.modelId).toBe(successor.profile.id);
      expect([...impl.storage.chats.list()].filter(m => m.type === "error")).toEqual([]);
      setup.resolve();
      await impl.waitForAllAgentsToComplete();
    });
    expect(requests()).toBe(1);
  });

  it.each([
    {kind: "connection", initiator: USER},
    {kind: "action", initiator: USER},
    {kind: "connection", initiator: {type: "gadget", id: "source", name: "Source"}},
  ] as const)("recovers a $kind pause from a $initiator.type turn and notifies its original caller",
      async ({kind, initiator}) => {
    const notifications = recordNotifications(), requests = inference();
    const s = await scenario(kind, true, initiator);
    // Idle eviction after crash recovery must not announce the same pause again.
    for (let i = 0; i < 2; i++) {
      if (i === 0) await reset(s.stub);
      else await evictDurableObject(s.stub);
      await s.visit(async impl => {
        await impl.waitForAllAgentsToComplete();
        expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
        expect(impl.storage.activeAgents.get(CHAT)?.initiatorUserId).toBe(s.user.id.toString());
        await impl.deliverDirtyChats();
        expect(await impl.ctx.storage.getAlarm()).toBeNull();
      });
    }
    await vi.waitFor(() => expect(notifications.filter(([, event]) => event.workspaceId === s.stub.id.toString()))
      .toEqual([[s.user.id.toString(), expect.objectContaining({
      kind: "permissionRequested", workspaceId: s.stub.id.toString(), chatId: CHAT, chatTitle: "Resume",
    })]]));
    expect(requests()).toBe(0);
  });

  it.each([USER, {type: "gadget" as const, id: "source", name: "Source"}])(
      "recovers a $type turn's final response, notifying only a person, without inference", async initiator => {
    const notifications = recordNotifications(), requests = inference();
    const s = await scenario("connection", true, initiator);
    await s.visit(impl => {
      decide(impl, "connection");
      impl.addChatMessages(CHAT, MODEL.profile, [{type: "message", message: "Already done."}]);
    });
    await reset(s.stub);
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect([...impl.storage.chats.list()].at(-1)).toEqual(expect.objectContaining({
        type: "message", message: "Already done.",
      }));
    });
    if (initiator.type === "user") {
      await vi.waitFor(() => expect(notifications.filter(([, event]) => event.workspaceId === s.stub.id.toString()))
        .toEqual([[s.user.id.toString(), expect.objectContaining({
        kind: "taskCompleted", workspaceId: s.stub.id.toString(), chatId: CHAT, chatTitle: "Resume",
      })]]));
    } else {
      expect(notifications.filter(([, event]) => event.workspaceId === s.stub.id.toString())).toEqual([]);
    }
    expect(requests()).toBe(0);
  });

  it("recovers a final response with steers it never read by answering them", async () => {
    const requests = inference(), s = await scenario("connection", true);
    await s.visit(impl => {
      decide(impl, "connection");
      impl.addChatMessages(CHAT, MODEL.profile, [{type: "message", message: "Already done."}]);
      impl.storage.chatMeta.put({...impl.storage.chatMeta.get(CHAT)!,
        queuedSteers: [{text: "Make it dark.", author: USER}]});
    });
    await reset(s.stub);
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      const [steer, answer] = [...impl.storage.chats.list()].slice(-2);
      expect(steer).toEqual(expect.objectContaining({type: "message", author: USER, message: "Make it dark."}));
      expect(steer).not.toHaveProperty("steered");
      expect(answer).toEqual(expect.objectContaining({type: "message", message: "Done."}));
      expect(impl.storage.chatMeta.get(CHAT)?.queuedSteers).toBeUndefined();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
    });
    expect(requests()).toBe(1);
  });

  it("recovers a steer read after the final response without replaying an earlier approval", async () => {
    const requests = inference(), s = await scenario("action", true);
    await s.visit(impl => {
      decide(impl, "action");
      impl.addChatMessages(CHAT, MODEL.profile, [{type: "message", message: "Already done."}]);
      impl.addChatMessages(CHAT, USER, [{type: "message", message: "Make it dark.", steered: true}]);
    });
    await reset(s.stub);
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      const log = [...impl.storage.chats.list()];
      expect(log.filter(m => m.type === "agentNudge")).toEqual([]);
      expect(log.at(-1)).toEqual(expect.objectContaining({type: "message", message: "Done."}));
    });
    expect(requests()).toBe(1);
  });

  it.each(["final response", "pending decision"] as const)(
      "recovers /compact after reset without inheriting the preceding %s", async previous => {
    const s = await scenario("connection", true), requests = inference();
    await s.visit(impl => {
      if (previous === "final response") {
        decide(impl, "connection");
        impl.addChatMessages(CHAT, MODEL.profile, [{type: "message", message: "Already done."}]);
      }
      // Built-in commands commit a slashCommand event with no accompanying user message.
      impl.addChatMessages(CHAT, USER, [{type: "slashCommand",
        request: {id: {builtin: true, commandId: "compact"}, args: ""}}]);
    });
    await reset(s.stub);
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      // An unresolved decision still protects its history from compaction, but must not make
      // this new command recover as the old paused execution.
      expect(impl.getActiveChatCompaction(CHAT)?.summary).toBe(
          previous === "final response" ? "Done." : undefined);
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect([...impl.storage.chats.list()].filter(m => m.type === "error")).toEqual([]);
    });
    expect(requests()).toBe(previous === "final response" ? 1 : 0); // Summary only, if compactable.
  });

  // A /compact interrupted too often gets no note on Retry either: it is not an agent turn. Nor do
  // the user's edits since the failure, which Retry saves as a `changes` record, make it one.
  it.each([
    {code: undefined, edited: false},
    {code: "resume_exhausted", edited: false},
    {code: undefined, edited: true},
    {code: "resume_exhausted", edited: true},
  ])("Retry of a failed /compact compacts again (%o)", async ({code, edited}) => {
    const s = await scenario(null), requests = inference();
    await s.visit(async impl => {
      impl.addChatMessages(CHAT, USER, [{type: "message", message: "First"}]);
      impl.addChatMessages(CHAT, MODEL.profile, [{type: "message", message: "One."}]);
      impl.addChatMessages(CHAT, USER, [{type: "message", message: "Second"}]);
      impl.addChatMessages(CHAT, MODEL.profile, [{type: "message", message: "Two."}]);
      impl.addChatMessages(CHAT, USER, [{type: "slashCommand",
        request: {id: {builtin: true, commandId: "compact"}, args: ""}}]);
      impl.postAgentErrorMessage(CHAT, MODEL.profile, "The summary request failed.", code);
      if (edited) addDraftEdit(impl);
      using client = await decisionClient(impl);
      await client.retryAgent(CHAT, MODEL.profile.id);
      expect([...impl.storage.chats.list()].slice(-3).map(m => m.type))
          .toEqual(edited ? ["error", "changes", "agentNudge"] : ["slashCommand", "error", "agentNudge"]);
      expect([...impl.storage.chats.list()].filter(m => m.type === "agentNudge" && m.text))
          .toEqual([]);
      await impl.waitForAllAgentsToComplete();
      expect(impl.getActiveChatCompaction(CHAT)?.summary).toBe("Done.");
    });
    expect(requests()).toBe(1);  // The summary; the model is not prompted.
  });

  it("waits for both kinds of decision and consumes the handoff only once", async () => {
    const requests = inference(), s = await scenario("action");
    await s.visit(async impl => {
      request(impl, "connection");
      decide(impl, "action"); impl.resumeAgentAfterDecision(CHAT, 7);
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT, "1:connection");
      impl.resumeAgentAfterDecision(CHAT, 7);
      await impl.waitForAllAgentsToComplete();
      impl.resumeAgentAfterDecision(CHAT, "1:connection");
      expect([...impl.storage.chats.list()].filter(m => m.type === "agentNudge")).toHaveLength(1);
    });
    expect(requests()).toBe(1);
  });

  it("claims an early approval as teardown releases the previous execution", async () => {
    const requests = inference(), s = await scenario();
    await s.visit(async impl => {
      // A completed request step has committed; hold the turn's final reconciliation open.
      const reconcile = impl.reconcilePendingGadgets.bind(impl);
      const commit = impl.commitAgentStep.bind(impl);
      const cleanup = Promise.withResolvers<void>();
      let committed = false, held = false;
      vi.spyOn(impl, "commitAgentStep").mockImplementation(async (...args) => {
        await commit(...args);
        if (!committed) { committed = true; request(impl, "connection", "1:second"); }
      });
      vi.spyOn(impl, "reconcilePendingGadgets").mockImplementation(async id => {
        if (committed && !held) { held = true; await cleanup.promise; }
        await reconcile(id);
      });
      // Start after consuming the fixture's old request, as a genuine resumed execution would.
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await vi.waitFor(() => expect(held).toBe(true));
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      expect(requests()).toBe(1);
      cleanup.resolve();
      await impl.waitForAllAgentsToComplete();
      expect(requests()).toBe(2);
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
    });
  });

  it.each(["stop", "delete"] as const)("does not revive after %s during model lookup", async operation => {
    const requests = inference(), s = await scenario();
    const gate = Promise.withResolvers<void>();
    const lookup = vi.fn(async () => {
      await gate.promise; return {profile: USER, aiModel: MODEL};
    });
    await s.visit(async impl => {
      modelLookup(impl, lookup);
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
      if (operation === "stop") impl.cancelAgent(CHAT);
      else { impl.storage.chatMeta.delete(CHAT); impl.destroyLiveChat(CHAT); }
      gate.resolve();
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      impl.resumeAgentAfterDecision(CHAT);
    });
    expect(requests()).toBe(0);
  });

  it("caps lookup failures even when unrelated activity resets the alarm retry count", async () => {
    const s = await scenario();
    const error = Object.assign(new Error("reset"), {durableObjectReset: true});
    const lookup = vi.fn().mockRejectedValue(error);
    await s.visit(async impl => {
      modelLookup(impl, lookup);
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)?.resumeAttempts).toBe(1);
      for (let attempt = 2; attempt <= 4; attempt++) {
        await impl.ctx.storage.deleteAlarm(); // The platform consumed the scheduled alarm.
        if (attempt < 4) {
          await expect(impl.runAlarmTasks(0)).rejects.toThrow("reset");
          expect(impl.storage.activeAgents.get(CHAT)?.resumeAttempts).toBe(attempt);
          // An unrelated unread fan-out pass recomputes the shared alarm, resetting its
          // platform retry count. It must not reset this execution's budget.
          await impl.deliverDirtyChats();
          expect(await impl.ctx.storage.getAlarm()).not.toBeNull();
        } else {
          await expect(impl.runAlarmTasks(0)).resolves.toBeUndefined();
        }
      }
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect(lookup).toHaveBeenCalledTimes(8); // One fresh-stub read retry per attempt.
    });
  });

  it("does not retry a live object shedding load", async () => {
    const s = await scenario();
    const lookup = vi.fn().mockRejectedValue(
        Object.assign(new Error("overloaded"), {retryable: true, overloaded: true}));
    await s.visit(async impl => {
      modelLookup(impl, lookup);
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect(lookup).toHaveBeenCalledTimes(1);
    });
  });

  it("starts the resume budget afresh once the resumed turn persists a step", async () => {
    const s = await scenario();
    let staged = true;
    const requests = inference(undefined, () => staged);
    await expect(s.visit(async impl => {
      // The first step persists; the second never finishes.
      vi.spyOn(impl, "executeCodeMode").mockResolvedValueOnce("Done.").mockReturnValue(new Promise(() => {}));
      impl.storage.activeAgents.put({...impl.storage.activeAgents.get(CHAT)!, resumeAttempts: 3});
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await vi.waitFor(() => expect(requests()).toBe(2));
      await impl.ctx.storage.sync();
      impl.ctx.abort("Injected reset during the second step");
    })).rejects.toThrow(/Injected reset/);
    staged = false;
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect([...impl.storage.chats.list()].map(m => m.type)).not.toContain("error");
    });
    expect(requests()).toBe(3);
  });

  it("fails a turn that is reset four times before it persists a step", async () => {
    const s = await scenario(), requests = inference(new Promise(() => {}));
    for (let attempt = 1; attempt <= 4; attempt++) {
      await expect(s.visit(async impl => {
        if (attempt === 1) { decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT); }
        await vi.waitFor(() => expect(requests()).toBe(attempt));
        await impl.ctx.storage.sync();
        impl.ctx.abort("Injected reset during resumed turn");
      })).rejects.toThrow(/Injected reset/);
    }
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect([...impl.storage.chats.list()]).toContainEqual(expect.objectContaining({
        type: "error", message: expect.stringContaining("interrupted too many times"),
      }));
    });
    expect(requests()).toBe(4);
  });

  // Edits since the abandoned turn are saved after Retry reads its error, so they still get the note.
  it.each([false, true])("tells the model on Retry that the abandoned turn was interrupted (edited: %s)",
      async edited => {
    const s = await scenario(), stalled = inference(new Promise(() => {}));
    for (let attempt = 1; attempt <= 4; attempt++) {
      await expect(s.visit(async impl => {
        if (attempt === 1) { decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT); }
        await vi.waitFor(() => expect(stalled()).toBe(attempt));
        await impl.ctx.storage.sync();
        impl.ctx.abort("Injected reset during resumed turn");
      })).rejects.toThrow(/Injected reset/);
    }
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      if (edited) addDraftEdit(impl);
      inference();
      const bodies = modelRequestBodies();
      using client = await decisionClient(impl);
      await client.retryAgent(CHAT, MODEL.profile.id);
      await impl.waitForAllAgentsToComplete();
      if (edited) expect([...impl.storage.chats.list()]).toContainEqual(
          expect.objectContaining({type: "changes", author: USER}));
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain("your previous turn was abandoned");
    });
  });

  it("a plain Retry reruns the turn on the same history, adding nothing the model reads", async () => {
    const s = await scenario(null);
    await s.visit(async impl => {
      impl.addChatMessages(CHAT, USER, [{type: "message", message: "Do the work"}]);
      impl.postAgentErrorMessage(CHAT, MODEL.profile, "The model request failed.");
      inference();
      const bodies = modelRequestBodies();
      using client = await decisionClient(impl);
      await client.retryAgent(CHAT, MODEL.profile.id);
      const boundary = [...impl.storage.chats.list()].at(-1);
      expect(boundary?.type).toBe("agentNudge");
      expect(boundary?.type === "agentNudge" && boundary.text).toBeUndefined();
      await impl.waitForAllAgentsToComplete();
      expect(bodies).toHaveLength(1);
      const messages: {role: string}[] = JSON.parse(bodies[0]).messages;
      expect(messages.map(m => m.role)).toEqual(["user"]);
      expect(JSON.stringify(messages)).toContain("Do the work");
    });
  });

  // A call that came back with a rollback is held (see #drainPendingAgentCalls in overseer.ts):
  // its chat shows it, and the agent is given neither it nor its arguments until a member
  // retries under it.
  it("a Retry hands the agent the held calls that end the log, and no turn is given one " +
      "before that", async () => {
    const s = await scenario(null);
    await s.visit(async impl => {
      const callback = (methodName: string, held?: true) => {
        const sequence = impl.nextChatSequence(CHAT);
        impl.storage.agentCallbackArgs.put({chatId: CHAT, sequence, args: [methodName]});
        impl.storage.chats.put({chatId: CHAT, sequence, timestamp: impl.getChatTimestamp(),
          author: USER, type: "agentCallback", methodName, argsSummary: `[0]: "${methodName}"`,
          bindingName: `${methodName}_ARGS`, ...held && {held}});
      };
      const sent = async () => {
        inference();
        const bodies = modelRequestBodies();
        using client = await decisionClient(impl);
        await client.retryAgent(CHAT, MODEL.profile.id);
        await impl.waitForAllAgentsToComplete();
        expect(bodies).toHaveLength(1);
        return bodies[0];
      };
      // The agent went on from a call made since without the one held before it: a Retry there
      // is of that turn.
      callback("sendInvoice", true);
      callback("refresh");
      impl.postAgentErrorMessage(CHAT, MODEL.profile, "The model request failed.");
      let body = await sent();
      expect(body).toContain("refresh");
      expect(body).not.toContain("sendInvoice");

      // One that ends the log, under the error that offers the Retry, is handed over by it.
      callback("sendReminder", true);
      impl.postAgentErrorMessage(CHAT, MODEL.profile, "Held.", "workspace_restored");
      body = await sent();
      expect(body).toContain("sendReminder_ARGS");
      expect(body).not.toContain("sendInvoice");
      const held = [...impl.storage.chats.list()]
          .flatMap(m => m.type === "agentCallback" && m.held ? [m.methodName] : []);
      expect(held).toEqual(["sendInvoice"]);
    });
  });

  it("Continue after Stop reruns the turn without telling the model it was stopped", async () => {
    const s = await scenario(null);
    await s.visit(async impl => {
      impl.addChatMessages(CHAT, USER, [{type: "message", message: "Do the work"}]);
      impl.postAgentErrorMessage(CHAT, MODEL.profile, "The model request failed.");
      const gate = Promise.withResolvers<void>(), stalled = inference(gate.promise);
      using client = await decisionClient(impl);
      await client.retryAgent(CHAT, MODEL.profile.id);
      await vi.waitFor(() => expect(stalled()).toBe(1));
      impl.cancelAgent(CHAT);
      gate.resolve();  // The stub ignores the abort signal; the stopped turn discards the reply.
      await impl.waitForAllAgentsToComplete();
      expect([...impl.storage.chats.list()].at(-1)).toMatchObject({type: "error", code: "stopped"});
      expect([...impl.storage.chats.list()].filter(m => m.type === "agentNudge" && m.text))
          .toEqual([]);

      inference();
      const bodies = modelRequestBodies();
      await client.retryAgent(CHAT, MODEL.profile.id);  // The stopped turn's Continue.
      await impl.waitForAllAgentsToComplete();
      expect(bodies).toHaveLength(1);
      const messages: {role: string}[] = JSON.parse(bodies[0]).messages;
      expect(messages.map(m => m.role)).toEqual(["user"]);
      expect(JSON.stringify(messages)).toContain("Do the work");
    });
  });

  it("Stop clears a retry handoff that no longer has a running task", async () => {
    const s = await scenario();
    await s.visit(async impl => {
      modelLookup(impl, vi.fn().mockRejectedValue(
          Object.assign(new Error("reset"), {durableObjectReset: true})));
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeDefined();
      impl.cancelAgent(CHAT);
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      // The shared alarm may still cover unread fanout and the owner's listing, independently of
      // the cancelled agent.
      await impl.deliverDirtyChats();
      await impl.deliverUserUpdates();
      expect(await impl.ctx.storage.getAlarm()).toBeNull();
      await expect(impl.runAlarmTasks()).resolves.toBeUndefined();
    });
  });

  it("honors the execution's budget when its lookup started before the alarm", async () => {
    const s = await scenario();
    await s.visit(async impl => {
      const gate = Promise.withResolvers<void>();
      const lookup = vi.fn(async () => {
        await gate.promise;
        throw Object.assign(new Error("reset"), {durableObjectReset: true});
      });
      modelLookup(impl, lookup);
      impl.storage.activeAgents.put({...impl.storage.activeAgents.get(CHAT)!, resumeAttempts: 3});
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      const alarm = impl.runAlarmTasks(0);
      gate.resolve();
      await alarm;
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
    });
  });

  it("hands a long run off to an immediate next alarm, which joins it", async () => {
    const s = await scenario(), requests = inference(), gate = Promise.withResolvers<void>();
    await s.visit(async impl => {
      modelLookup(impl, async () => { await gate.promise; return {profile: USER, aiModel: MODEL}; });
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      await impl.deliverDirtyChats();
      const deliveries = vi.spyOn(impl, "waitForAllAgentsToComplete");
      vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
      try {
        let settled = false;
        const alarm = impl.runAlarmTasks(0).then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(10 * 60_000 - 1_000);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1_000);
        await alarm;
      } finally {
        vi.useRealTimers();
      }
      // The turn is still running, and the next invocation is due at once.
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeDefined();
      expect(await impl.ctx.storage.getAlarm()).toBeLessThanOrEqual(Date.now());
      // The next invocation joins the same run rather than starting its concerns again.
      const next = impl.runAlarmTasks(0);
      gate.resolve();
      await next;
      expect(deliveries).toHaveBeenCalledTimes(1);
      expect(requests()).toBe(1);
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
    });
  });

  it("persists the attempt before lookup and bounds retries across a real reset", async () => {
    const s = await scenario(), requests = inference(), gate = Promise.withResolvers<void>();
    await expect(s.visit(async impl => {
      impl.storage.activeAgents.put({...impl.storage.activeAgents.get(CHAT)!, resumeAttempts: 3});
      modelLookup(impl, async () => { await gate.promise; return {profile: USER, aiModel: MODEL}; });
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      expect(impl.storage.activeAgents.get(CHAT)?.resumeAttempts).toBe(4);
      await impl.ctx.storage.sync();
      impl.ctx.abort("Injected reset during last model lookup");
    })).rejects.toThrow(/Injected reset/);
    gate.resolve();
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect([...impl.storage.chats.list()]).toContainEqual(expect.objectContaining({
        type: "error", message: expect.stringContaining("interrupted too many times"),
      }));
    });
    expect(requests()).toBe(0);
  });

  it("clears a stopped lookup's orphaned busy marker after a real reset", async () => {
    const s = await scenario(), requests = inference(), gate = Promise.withResolvers<void>();
    await expect(s.visit(async impl => {
      modelLookup(impl, async () => { await gate.promise; return {profile: USER, aiModel: MODEL}; });
      decide(impl, "connection"); impl.resumeAgentAfterDecision(CHAT);
      impl.cancelAgent(CHAT);
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      await impl.ctx.storage.sync();
      impl.ctx.abort("Injected reset before stopped lookup cleanup");
    })).rejects.toThrow(/Injected reset/);
    gate.resolve();
    await s.visit(impl => {
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
      expect(() => impl.assertChatNotActive(CHAT)).not.toThrow();
    });
    expect(requests()).toBe(0);
  });

  it("re-arms failed unread fan-out after the platform's last retry, then recovers", async () => {
    const s = await scenario(null);
    await s.visit(async impl => {
      // Settle the fan-out the fixture's chat started, which the failure below must not join.
      await impl.deliverDirtyChats();
      expect(impl.storage.dirtyChats.get(CHAT)).toBeUndefined();

      // The owner's user DO refuses the chat's unread handoff until it recovers.
      let recipientDown = true;
      const users = impl.users;
      impl.users = new Proxy(users, {
        get(target, key) {
          if (key === "get") return (id: DurableObjectId) => new Proxy(target.get(id), {
            get(user, member) {
              if (member !== "messageArrived") return Reflect.get(user, member);
              return (...args: Parameters<UserDurableObject["messageArrived"]>) => recipientDown
                ? Promise.reject(new Error("Recipient unavailable")) : user.messageArrived(...args);
            },
          });
          if (key === "idFromString") return (id: string) => target.idFromString(id);
          if (key === "idFromName") return (name: string) => target.idFromName(name);
          return Reflect.get(target, key);
        },
      });
      impl.addChatMessages(CHAT, USER, [{type: "message", message: "Hello"}]);
      await expect(impl.deliverDirtyChats()).rejects.toThrow("Recipient unavailable");
      expect(impl.storage.dirtyChats.get(CHAT)).toBeDefined();

      // A failed alarm arms nothing of its own: the platform retries it, until its last retry.
      for (let retry = 0; retry <= 6; retry++) {
        await impl.ctx.storage.deleteAlarm(); // The platform consumed the scheduled alarm.
        await expect(impl.runAlarmTasks(retry)).rejects.toThrow("Recipient unavailable");
        expect(impl.storage.dirtyChats.get(CHAT)).toBeDefined();
        if (retry < 6) expect(await impl.ctx.storage.getAlarm()).toBeNull();
      }
      expect(await impl.ctx.storage.getAlarm()).toBeGreaterThan(Date.now()); // Not a failure loop.

      recipientDown = false;
      await impl.runAlarmTasks();
      expect(impl.storage.dirtyChats.get(CHAT)).toBeUndefined();
    });
  });

  it("preserves the scheduled alarm while constructor recovery is running", async () => {
    const s = await scenario("connection", true), gate = Promise.withResolvers<void>();
    const requests = inference(gate.promise);
    const scheduled = Date.now() + 5000;
    await s.visit(async impl => {
      decide(impl, "connection");
      impl.addChatMessages(CHAT, USER, [{type: "agentNudge", text: "Continue."}]);
      // Set the platform alarm after unrelated unread delivery has settled.
      await impl.deliverDirtyChats();
      await impl.ctx.storage.setAlarm(scheduled);
    });
    await reset(s.stub);
    await s.visit(async impl => {
      await vi.waitFor(() => expect(requests()).toBe(1));
      expect(await impl.ctx.storage.getAlarm()).toBe(scheduled);
      gate.resolve();
      await impl.waitForAllAgentsToComplete();
    });
  });

  it("an explicit retry does not recover the previous segment's unanswered request", async () => {
    const s = await scenario(), requests = inference();
    const setup = Promise.withResolvers<void>();
    await expect(s.visit(async impl => {
      vi.spyOn(impl, "reconcilePendingGadgets").mockImplementationOnce(() => setup.promise);
      using client = await decisionClient(impl);
      await client.retryAgent(CHAT, MODEL.profile.id);
      expect([...impl.storage.chats.list()].at(-1)?.type).toBe("agentNudge");
      await impl.ctx.storage.sync();
      impl.ctx.abort("Injected reset after explicit retry");
    })).rejects.toThrow(/Injected reset/);
    setup.resolve();
    await s.visit(async impl => {
      await impl.waitForAllAgentsToComplete();
      expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toBeUndefined();
    });
    expect(requests()).toBe(1);
  });

  it("claims an awaited action inside the apply path", async () => {
    const s = await scenario("action"), requests = inference();
    await s.visit(async impl => {
      const gate = Promise.withResolvers<void>();
      modelLookup(impl, async () => { await gate.promise; return {profile: USER, aiModel: MODEL}; });
      const apply = vi.fn(async () => {});
      fakeGatekeeper(impl, apply);
      const action = impl.storage.actions.get(7)!;
      if (action.type !== "action") throw new Error("Missing action");
      await impl.applyPendingAction(action, USER);
      expect(impl.storage.actions.get(7)?.state).toBe("approved");
      expect(impl.storage.chatMeta.get(CHAT)?.activeAgent).toEqual(MODEL.profile);
      expect([...impl.storage.chats.list()].at(-1)?.type).toBe("agentNudge");
      expect(apply).toHaveBeenCalledTimes(1);
      gate.resolve();
      await impl.waitForAllAgentsToComplete();
    });
    expect(requests()).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Property: a turn that staged writes carries on exactly once. fast-check generates what a user
// does around a chat whose agent writes through one connection: prompt it (the turn stages one to
// three awaited writes, each auto-approvable or not), approve or reject a pending write, in any
// order, and switch the chat between Auto and Review, in sessions with a workspace
// restart between them, while the provider may fail an apply. Each step goes through the session's
// RPC interface. After every step the model requests made, the "approved" notes sent to the agent
// and every write's state are checked against a model: a hung chat is a request that never came,
// a double resume one too many.
//
// The model keeps the writes in submission order, the mode, and the writes the latest turn waits
// on. All are on one chat's branch, so writes apply as the branch approval model has it: an
// approval applies the chat's pending writes up to and including its own, in order, up to the
// first that fails. In Auto, an auto-approvable write, with every pending write before it
// auto-approvable too, applies so as it is staged; switching to Auto applies nothing. A rejection
// applies nothing. A turn makes one more request once everything it staged is approved: within
// its step and without a note if that all applied as it was staged, whether before the step ends
// or after; else as a resume, when the last approval lands. A rejected write ends the wait for
// good, as does a newer prompt. A turn that ends normally in Auto, with every pending write
// auto-approvable, applies them all (the end-of-turn accept).
//
// Left out: concurrent decisions (pinned in integration-tests' workshop-agent-actions.test.ts),
// and an apply that fails while the step that staged its write still runs, whose turn carries on
// regardless. Scenarios a seed might miss are pinned as `examples`.

const EDITS = {tag: "edit", label: "Edits"};

// `writes` holds each staged write's auto-approval verdict. `late` lands the auto-applies after
// the step that staged them has ended, rather than while its tool still runs. `pick` chooses among
// the pending writes, oldest first, modulo their count. `fail` is which of the step's apply
// attempts the provider fails, from 1 (0: none).
type Step =
  | {kind: "prompt"; writes: boolean[]; late: boolean}
  | {kind: "approve" | "reject"; pick: number; fail: number}
  | {kind: "auto"; on: boolean; fail: number};

class ResumeModel {
  states: ActionState[] = [];
  auto: boolean[] = [];
  /** Whether the chat is in Auto, rather than in Review. */
  inAuto = false;
  /** The writes the latest turn is suspended on. */
  waiting: number[] = [];
  requests = 0;
  nudges = 0;
  fail = 0;

  #apply(i: number): boolean {
    if (--this.fail === 0) return false;
    this.states[i] = "approved";
    return true;
  }

  #pending(): number[] {
    return this.states.flatMap((state, i) => state === "pending" ? [i] : []);
  }

  // Applies the pending writes up to and including `upTo`, in order, up to the first that fails.
  #applyThrough(upTo: number): boolean {
    return this.#pending().filter(i => i <= upTo).every(i => this.#apply(i));
  }

  // Whether the pending writes up to and including `upTo` may apply automatically.
  #covers(upTo: number): boolean {
    return this.inAuto && this.#pending().filter(i => i <= upTo).every(i => this.auto[i]);
  }

  // The end-of-turn accept.
  #autoAccept() {
    if (this.waiting.length === 0 && this.#covers(Infinity)) this.#applyThrough(Infinity);
  }

  #carryOn(resumed: boolean) {
    if (this.waiting.some(i => this.states[i] === "rejected")) {
      this.waiting = [];
    } else if (this.waiting.length && this.waiting.every(i => this.states[i] === "approved")) {
      this.waiting = [];
      this.requests++;
      if (resumed) this.nudges++;
      this.#autoAccept();
    }
  }

  prompt(writes: boolean[]) {
    this.requests++;  // The step that stages the writes.
    this.waiting = writes.map((_, i) => this.states.length + i);
    for (const auto of writes) {
      this.states.push("pending");
      this.auto.push(auto);
      const i = this.states.length - 1;
      if (this.#covers(i)) this.#applyThrough(i);
    }
    this.#carryOn(false);
  }

  /** False when the provider failed the approval, which leaves the write pending. */
  approve(i: number): boolean {
    const applied = this.#applyThrough(i);
    this.#carryOn(true);
    return applied;
  }

  reject(i: number) {
    this.states[i] = "rejected";
    this.#carryOn(true);
  }

  setAuto(on: boolean) {
    this.inAuto = on;
  }
}

// Replays a run, one session after another, on a fresh workspace and account.
async function replayDecisions(sessions: Step[][]) {
  vi.unstubAllGlobals();  // The previous run's provider.
  const s = await scenario(null), model = new ResumeModel();
  // The model's chat starts in Review.
  await s.visit(impl => impl.storage.chatMeta.put({...impl.storage.chatMeta.get(CHAT)!, mode: "review"}));
  // The writes the next executeCode call stages. Until it has, the provider answers with that call.
  let staged: boolean[] | undefined;
  let landing: PromiseWithResolvers<void> | undefined, fail = 0, at = 0;
  const requests = inference(undefined, () => staged !== undefined);
  // A decision finishes in the background (the applies, and the turn it resumes), so a check first
  // waits for everything the workspace has started.
  const background: Promise<unknown>[] = [];
  const check = (label: string) => s.visit(async impl => {
    await impl.waitForAllAgentsToComplete();  // A late apply lands once its step is over.
    landing?.resolve();
    landing = undefined;
    do {
      await Promise.allSettled(background.splice(0));
      await impl.waitForAllAgentsToComplete();
    } while (background.length);
    expect({
      states: [...impl.storage.actions.list()].map(action => action.state),
      requests: requests(),
      nudges: [...impl.storage.chats.list()].filter(m => m.type === "agentNudge").length,
      busy: impl.storage.chatMeta.get(CHAT)?.activeAgent !== undefined,
    }, label).toEqual({states: model.states, requests: model.requests, nudges: model.nudges, busy: false});
  });

  for (const [session, steps] of sessions.entries()) {
    if (session) await reset(s.stub);
    await s.visit(impl => {
      const waitUntil = impl.ctx.waitUntil.bind(impl.ctx);
      vi.spyOn(impl.ctx, "waitUntil").mockImplementation(task => { background.push(task); waitUntil(task); });
      fakeGatekeeper(impl, async () => {
        await landing?.promise;
        if (--fail === 0) throw new Error("The provider failed.");
      });
      // Stands in for the sandbox and the connection's session, which stage through submitAction.
      vi.spyOn(impl, "executeCodeMode").mockImplementation(async chatId => {
        const writes = staged!.entries(), started = background.length;
        staged = undefined;
        for (const [action, autoApprovable] of writes) {
          await impl.submitAction(31, action, {title: `Write ${action}`, description: "",
            implementsRevert: false, awaitDecision: true, autoApprovable, actionKind: EDITS},
            {from: "agent", chatId});
        }
        if (!landing) await Promise.allSettled(background.slice(started));
        return "Staged.";
      });
    });
    using closed = new RpcStub(() => {});
    using client = await env.TEST_OVERSEER.get(s.stub.id).open(s.user.id.toString(), USER.id, closed);
    await check(`session ${session} opens`);
    for (const step of steps) {
      const label = `step ${at++} ${JSON.stringify(step)}`;
      const pending = model.states.flatMap((state, i) => state === "pending" ? [i] : []);
      model.fail = fail = step.kind === "prompt" ? 0 : step.fail;
      if (step.kind === "prompt") {
        staged = step.writes;
        if (step.late) landing = Promise.withResolvers();
        await client.sendChatMessage(CHAT, "Write it.", MODEL.profile.id);
        model.prompt(step.writes);
      } else if (step.kind === "auto") {
        await client.setChatMode(CHAT, step.on ? "auto" : "review");
        model.setAuto(step.on);
      } else if (pending.length) {
        const nth = step.pick % pending.length, write = pending[nth];
        // The ledger lists the newest first, under ids of its own.
        const {id} = (await client.listActions({filter: "pending"})).entries.toReversed()[nth];
        if (step.kind === "approve") {
          expect(await client.approveAction(id).then(() => true, () => false), `${label}: applied`)
              .toBe(model.approve(write));
        } else {
          await client.rejectAction(id);
          model.reject(write);
        }
      }
      await check(label);
    }
    await s.visit(impl => impl.ctx.storage.sync());  // What a restart must not lose.
  }
}

describe("decisions on a turn's staged writes, for generated sessions", () => {
  const AUTO: Step = {kind: "auto", on: true, fail: 0};
  const fail = fc.constantFrom(0, 0, 0, 0, 1, 2);
  const pick = fc.nat({max: 5});
  const prompt = fc.record({kind: fc.constant("prompt" as const),
    writes: fc.array(fc.boolean(), {minLength: 1, maxLength: 3}), late: fc.boolean()});
  // Mostly approvals, so that waits often run to their resume.
  const step: fc.Arbitrary<Step> = fc.oneof(
    {weight: 8, arbitrary: fc.record({kind: fc.constant("approve" as const), pick, fail})},
    {weight: 1, arbitrary: fc.record({kind: fc.constant("reject" as const), pick, fail})},
    {weight: 3, arbitrary: fc.record({kind: fc.constant("auto" as const),
      on: fc.constantFrom(true, true, false), fail})},
    {weight: 2, arbitrary: prompt},
  );
  // A run opens on a prompt, as often as not in Auto, so that turns whose writes all auto-apply
  // are common. The workspace restarts between a run's sessions.
  const sessions = fc.tuple(fc.boolean(), prompt,
      fc.array(fc.array(step, {maxLength: 6}), {minLength: 1, maxLength: 3}))
      .map(([auto, first, [session, ...later]]): Step[][] =>
          [[...auto ? [AUTO] : [], first, ...session], ...later]);

  const examples: [Step[][]][] = [
    // Switching to Auto applies neither of two held writes. The user approves the first, and the
    // second after a restart: one resume, at the second.
    [[
      [{kind: "prompt", writes: [true, true], late: false}, AUTO,
        {kind: "approve", pick: 0, fail: 0}],
      [{kind: "approve", pick: 0, fail: 0}],
    ]],
    // A newer turn's auto-approvable write waits behind an older turn's held one, so that turn
    // suspends too. Rejecting the older write applies nothing, so the newer turn still waits.
    [[[
      {kind: "prompt", writes: [false], late: false}, AUTO,
      {kind: "prompt", writes: [true], late: true}, {kind: "reject", pick: 0, fail: 0},
    ]]],
    // A rejection ends the wait: after a restart, neither approving another of the turn's writes,
    // at the second attempt, nor switching to Auto, resumes it.
    [[
      [{kind: "prompt", writes: [false, true, true], late: false}, {kind: "reject", pick: 0, fail: 0}],
      [{kind: "approve", pick: 0, fail: 1}, {kind: "approve", pick: 0, fail: 0}, AUTO],
    ]],
    // Writes that all auto-apply after their step ended never suspended it. Of two later turns,
    // approving the newer one's write applies the older one's too and resumes the newer turn.
    [[[
      AUTO, {kind: "prompt", writes: [true, true], late: true},
      {kind: "prompt", writes: [false], late: false}, {kind: "prompt", writes: [false], late: false},
      {kind: "approve", pick: 1, fail: 0}, {kind: "approve", pick: 0, fail: 0},
    ]]],
  ];

  it("resumes a suspended turn once, when the last write it waits on is approved", async () => {
    // Every generated turn logs a screenful, failures of the faked services and of the applies
    // generated to fail included, which would bury a failure's report.
    for (const level of ["debug", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    await fc.assert(fc.asyncProperty(sessions, replayDecisions),
        {...PROPERTY_RUN_OPTIONS, numRuns: 50, examples});
  }, 120_000);
});
