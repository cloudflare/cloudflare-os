import { afterAll, beforeAll, expect, it } from "vitest";
import type { RpcStub } from "capnweb";
import type {
  AiChatMessage, ChatMode, ConnectedAccountsSubscriber, Overseer,
} from "@gadgets/workshop-shared/api";
import type { AccountDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { TestSession } from "../fixtures/gatekeeper-test/src/test-gatekeeper.js";
import { loadAllChatHistory, openAgentSession } from "../src/agent-session.js";
import {
  startTestGatekeeperHarness, TEST_VENDOR_ID, testActionState, testControl, type Harness,
} from "../src/harness.js";
import {
  SCRIPTED_MODEL_ID, scriptedModelRouter, type ChatCompletionStep, type RoutedScriptedModel,
} from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  accountLabel, connect, listConnectedAccounts, logIn, MAX_OBSERVER_PROMPTS, nextUsernames,
  ObserverConfigRecorder, restartWorkspace, RpcTarget, signUp, streamGeneration, stubFor, waitFor,
  waitForIdleChat, withOwnerWorkspace, type ConnectedAccount,
} from "../src/rpc-client.js";

let harness: Harness;
const models = scriptedModelRouter();
const network = new NetworkInterceptor({ handlers: [models.handler] });

beforeAll(async () => {
  network.install();
  harness = await startTestGatekeeperHarness({ enableGadgetExecution: true });
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

const REQUEST = {
  vendorId: TEST_VENDOR_ID,
  resourceUrl: "https://gadgets-test.example/things/requested",
  reason: "Read the requested test value.",
  bindingName: "REQUESTED_THING",
};
const requestConnection: ChatCompletionStep = {
  toolCall: { id: "request", name: "requestConnection", arguments: REQUEST },
};
const writeRequestedThing: ChatCompletionStep = {
  toolCall: {
    id: "write-requested",
    name: "executeCode",
    arguments: {
      code: "export default async function(self, env) { await env.REQUESTED_THING.writeValue(7); }",
    },
  },
};
const bindRequestedThing: ChatCompletionStep = {
  toolCall: {
    id: "bind-requested",
    name: "setGadgetBinding",
    arguments: { gadget: "APP", source: "REQUESTED_THING", name: "RETRY_DATA" },
  },
};

const actionState = (label: string) => testActionState(harness, label);

const openSession = (model: RoutedScriptedModel, usernamePrefix: string, mode?: ChatMode) =>
  openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    mode,
    userModel: model.userModel,
    ambientVendorIds: [TEST_VENDOR_ID],
    usernamePrefix,
  });

function connectionCard(history: AiChatMessage[]) {
  const card = history.find(message => message.type === "connectionRequest");
  if (!card) throw new Error("The agent did not create a connection request");
  return card;
}

/**
 * A build collaborator of the owner's workspace with a session open in it, which a connection
 * that verifies collaborators severs as it is added: the workspace restarts.
 */
async function openBuilder(owner: RpcStub<Overseer>, usernamePrefix: string) {
  using stack = new DisposableStack();
  const [username] = nextUsernames(usernamePrefix);
  const api = stack.use(await signUp(stack.use(connect(harness.url)), username));
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  const account = await waitFor(`${username}'s test account`, async () =>
    (await listConnectedAccounts(api)).find(entry => entry.vendorId === TEST_VENDOR_ID) ?? null);
  if (!await owner.addCollaborator(username, "workspace")) {
    throw new Error(`Failed to share the workspace with ${username}`);
  }
  const callback = stack.use(stubFor(
      new ObserverConfigRecorder().alwaysChoose(account.id, MAX_OBSERVER_PROMPTS)));
  const ws = stack.use(await api.openWorkspace((await owner.getMetadata()).id, undefined, callback));
  await ws.getMetadata();
  let severed = false;
  ws.onRpcBroken(() => { severed = true; });
  return Object.assign(stack.move(), { ws, severed: () => severed });
}

function connectionCardFor(history: AiChatMessage[], bindingName: string) {
  const card = history.find(message =>
    message.type === "connectionRequest" && message.bindingName === bindingName);
  if (!card || card.type !== "connectionRequest") {
    throw new Error(`No connection request for ${bindingName}`);
  }
  return card;
}

it.concurrent("accepting a connection request binds the gatekeeper the user picked", async () => {
  const model = models.script([requestConnection, writeRequestedThing]);
  await using session = await openSession(model, "connectionaccept");

  const first = await session.runTurn("Connect the requested thing.");
  expect(first.outcome).toEqual({ status: "completed" });
  expect(model.requests).toHaveLength(1);
  const pending = connectionCard(first.history);
  expect(pending).toMatchObject({
    state: "pending",
    vendorId: REQUEST.vendorId,
    resourceUrl: REQUEST.resourceUrl,
    bindingName: REQUEST.bindingName,
  });

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    const account = session.connectedAccount(TEST_VENDOR_ID);
    using decoy = await ws.newGatekeeper(account.id, "https://gadgets-test.example/things/decoy");
    using chosen = await ws.newGatekeeper(account.id, "https://gadgets-test.example/things/chosen");
    if (!decoy || !chosen) throw new Error("Failed to create the test connections");
    const [decoyId, chosenId] = await Promise.all([decoy.getId(), chosen.getId()]);
    expect(chosenId).not.toBe(decoyId);

    await ws.acceptConnectionRequest(pending.requestId, { gatekeeperId: chosenId });
    const [write] = await waitFor("the write through the accepted binding", async () => {
      const { entries } = await ws.listActions({ filter: "pending" });
      return entries.length === 1 ? entries : null;
    });
    expect(write).toMatchObject({ type: "action", gatekeeperId: chosenId });
    await waitForIdleChat(ws, pending.chatId);

    const history = await loadAllChatHistory(
        before => ws.getChatHistory(pending.chatId, before));
    expect(connectionCard(history)).toMatchObject({
      state: "accepted",
      gatekeeperId: chosenId,
      bindingName: "REQUESTED_THING",
    });
  });

  expect(JSON.stringify(model.requests[1])).toContain("accepted your connection request");
  expect(JSON.stringify(model.requests[1])).toContain("env.REQUESTED_THING");
  expect(model.remainingSteps()).toBe(0);
});

it.concurrent("denying a connection request leaves the agent stopped", async () => {
  const model = models.script([requestConnection, { text: "Understood." }]);
  await using session = await openSession(model, "connectiondeny");

  const first = await session.runTurn("Connect the requested thing.");
  expect(first.outcome).toEqual({ status: "completed" });
  const pending = connectionCard(first.history);
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    await ws.denyConnectionRequest(pending.requestId);
    const history = await loadAllChatHistory(
        before => ws.getChatHistory(pending.chatId, before));
    expect(connectionCard(history)).toMatchObject({ state: "denied" });
    expect((await ws.listChats()).find(chat => chat.id === pending.chatId)?.activeAgent).toBeUndefined();
  });

  const next = await session.runTurn("Never mind.");
  expect(next.outcome).toEqual({ status: "completed" });
  expect(model.requests).toHaveLength(2);
  expect(JSON.stringify(model.requests[1])).toContain("denied your connection request");
  expect(model.remainingSteps()).toBe(0);
});

interface Spawner extends RpcTarget {
  spawn(title: string, prompt: string): Promise<void>;
}

it.concurrent("an agent spawner request is granted, and the bindings the agent gives it reach " +
    "spawned agents once accepted", async () => {
  const describeDesk: ChatCompletionStep = {
    toolCall: { id: "describe-desk", name: "describeBinding", arguments: { name: "DESK" } },
  };
  const model = models.script([
    { toolCall: { id: "create-desk", name: "createGadget",
                  arguments: { title: "Desk", bindingName: "DESK" } } },
    { toolCall: { id: "request", name: "requestConnection", arguments: {
      vendorId: "agent-spawner", reason: "Triage each new ticket.", bindingName: "TRIAGE",
    } } },
    // Resumed once the user grants the spawner.
    { toolCall: { id: "bind-desk", name: "setGadgetBinding",
                  arguments: { gadget: "TRIAGE", source: "DESK" } } },
    { toolCall: { id: "describe-triage", name: "describeBinding", arguments: { name: "TRIAGE" } } },
    { text: "Wired up." },
    // An agent spawned before the user accepts the chat's changes, then one spawned after.
    describeDesk,
    { text: "No desk yet." },
    describeDesk,
    { text: "Triaged." },
  ]);
  // In Review, so that the bindings wait for the user's accept.
  await using session = await openSession(model, "spawnerrequest", "review");

  const first = await session.runTurn("Give a new desk gadget its own triage agent.");
  expect(first.outcome).toEqual({ status: "completed" });
  const pending = connectionCard(first.history);
  expect(pending).toMatchObject(
      { state: "pending", vendorId: "agent-spawner", bindingName: "TRIAGE" });

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    await ws.acceptConnectionRequest(pending.requestId, { connection: {
      type: "agentSpawner", config: { displayName: "Triage", modelId: SCRIPTED_MODEL_ID, env: {} },
    } });
    await waitFor("the resumed turn", async () => model.requests.length === 5 || null);
    await waitForIdleChat(ws, pending.chatId);
    const [made] = await ws.listAgentSpawners();
    using spawner = await ws.getGatekeeperById(made.id);

    // newAgentSpawnerGatekeeper types its session as `any`, as connectToGadget does a gadget's.
    using binding = await spawner.openSession() as RpcStub<Spawner>;
    const spawnAndFinish = async (title: string, requests: number) => {
      await binding.spawn(title, "Triage the newest ticket.");
      await waitFor(`the ${title} agent's turn`,
          async () => model.requests.length === requests || null);
      const chat = (await ws.listChats()).find(entry => entry.title === title);
      if (!chat) throw new Error(`No spawned chat titled ${title}`);
      await waitForIdleChat(ws, chat.id);
    };
    await spawnAndFinish("Before", 7);
    await session.acceptChanges();
    await spawnAndFinish("After", 9);
  });

  expect(JSON.stringify(model.requests[2])).toContain("accepted your connection request");
  expect(JSON.stringify(model.requests[4])).toContain(
      `DESK: \\"Desk\\" (proposed in this chat`);
  expect(JSON.stringify(model.requests[6])).toContain(`There is no binding named \\"DESK\\"`);
  expect(JSON.stringify(model.requests[8])).toContain("Binding: env.DESK");
  expect(model.remainingSteps()).toBe(0);
});

it.concurrent("an accept that loses to another accept, or to a deny, leaves no connection behind",
    async () => {
  const thingUrl = (name: string) => `https://gadgets-test.example/things/race-${name}`;
  const RACED = { ...REQUEST, resourceUrl: thingUrl("asked"), bindingName: "RACED_THING" };
  const DENIED = { ...REQUEST, resourceUrl: thingUrl("asked-denied"), bindingName: "DENIED_THING" };
  const model = models.script([{ toolCalls: [
    { id: "raced", name: "requestConnection", arguments: RACED },
    { id: "denied", name: "requestConnection", arguments: DENIED },
  ] }]);
  await using session = await openSession(model, "connectionrace");

  const turn = await session.runTurn("Connect both things.");
  expect(turn.outcome).toEqual({ status: "completed" });
  const raced = connectionCardFor(turn.history, RACED.bindingName);
  const denied = connectionCardFor(turn.history, DENIED.bindingName);
  const { chatId } = raced;

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    const accountId = session.connectedAccount(TEST_VENDOR_ID).id;
    const thing = (name: string) =>
      ({ connection: { type: "gatekeeper" as const, accountId, resourceUrl: thingUrl(name) } });
    // Workpiece ids are handed out in order, so the ids between two connections made here are
    // those of the connections each accept below makes, kept or not. Agent spawners verify no
    // collaborator, so making one restarts nothing.
    const madeId = async (name: string) => {
      using made = await ws.newAgentSpawnerGatekeeper({ displayName: name, modelId: null, env: {} });
      return await made.getId();
    };
    // Starts an accept whose connection stays half made until release(), once it has its id.
    const heldAccept = async (requestId: string, name: string) => {
      const resourceUrl = thingUrl(name);
      await testControl(harness, "hold-next-describe", { resourceUrl });
      const accept = Promise.resolve(ws.acceptConnectionRequest(requestId, thing(name)));
      accept.catch(() => {});  // Awaited by the caller, after release().
      await waitFor(`${name} to be half made`, async () =>
        (await testControl<{ parked: boolean }>(harness, "describe-parked", { resourceUrl })).parked || null);
      return {
        accept,
        release: () => testControl(harness, "release-describe", { resourceUrl }),
      };
    };

    const firstId = await madeId("before");
    // An accept names an existing connection or one to make, never both.
    await expect(ws.acceptConnectionRequest(raced.requestId,
        { gatekeeperId: firstId, ...thing("both") } as never)).rejects.toThrow();
    // Two people accept the same request at once: each sees it pending, and makes a connection.
    const first = await heldAccept(raced.requestId, "first");
    await ws.acceptConnectionRequest(raced.requestId, thing("second"));
    await first.release();
    await expect(first.accept).rejects.toThrow(/not pending/);
    // An accept after the decision makes nothing.
    await expect(ws.acceptConnectionRequest(raced.requestId, thing("late")))
        .rejects.toThrow(/not pending/);
    // A deny that lands while an accept is making its connection wins, and the connection is
    // never added: a builder's session open meanwhile, which adding it would sever, stays open.
    {
      using builder = await openBuilder(ws, "connectionracebuilder");
      const overtaken = await heldAccept(denied.requestId, "overtaken");
      await ws.denyConnectionRequest(denied.requestId);
      await overtaken.release();
      await expect(overtaken.accept).rejects.toThrow(/not pending/);
      // Longer than a restart waits before it severs sessions.
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(builder.severed()).toBe(false);
      await builder.ws.getMetadata();
    }
    const lastId = await madeId("after");

    const history = await loadAllChatHistory(before => ws.getChatHistory(chatId, before));
    expect(connectionCardFor(history, RACED.bindingName))
        .toMatchObject({ state: "accepted", gatekeeperId: firstId + 2 });
    expect(connectionCardFor(history, DENIED.bindingName)).toMatchObject({ state: "denied" });
    // Between them: the first accept's connection, the second's, and the overtaken one's.
    expect(lastId).toBe(firstId + 4);
    using kept = await ws.getGatekeeperById(firstId + 2);
    expect(await kept.describe()).toMatchObject({ url: thingUrl("second") });
    for (const lost of [firstId + 1, firstId + 3]) {
      await expect(ws.getGatekeeperById(lost)).rejects.toThrow(/No such gatekeeper/);
    }
  });

  // A denied request leaves the turn ended.
  expect(model.requests).toHaveLength(1);
  expect(model.remainingSteps()).toBe(0);
});

it.concurrent("an accept whose connection restarts the workspace resumes the agent once it has",
    async () => {
  const model = models.script([requestConnection, writeRequestedThing]);
  await using session = await openSession(model, "connectionacceptrestart");

  const first = await session.runTurn("Connect the requested thing.");
  expect(first.outcome).toEqual({ status: "completed" });
  const pending = connectionCard(first.history);

  // With a builder's session open, adding the connection restarts the workspace, and until then
  // the connection is held back from every session, the agent's resumed turn's included.
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    using builder = await openBuilder(ws, "connectionacceptbuilder");
    await ws.acceptConnectionRequest(pending.requestId, { connection: {
      type: "gatekeeper", accountId: session.connectedAccount(TEST_VENDOR_ID).id,
      resourceUrl: REQUEST.resourceUrl,
    } });
    await waitFor("the restart adding the connection causes", async () => builder.severed() || null);
  });

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    const [write] = await waitFor("the write through the accepted binding", async () => {
      const { entries } = await ws.listActions({ filter: "pending" });
      return entries.length === 1 ? entries : null;
    });
    await waitForIdleChat(ws, pending.chatId);
    const history = await loadAllChatHistory(before => ws.getChatHistory(pending.chatId, before));
    const accepted = connectionCard(history);
    expect(accepted).toMatchObject({ state: "accepted", gatekeeperId: expect.any(Number) });
    expect(write).toMatchObject({ type: "action", gatekeeperId: accepted.gatekeeperId });
    expect(history.filter(message => message.type === "error")).toEqual([]);
  });

  expect(model.requests).toHaveLength(2);
  expect(JSON.stringify(model.requests[1])).toContain("accepted your connection request");
  expect(model.remainingSteps()).toBe(0);
});

it.concurrent("removing a connection cuts off its pending action, its bindings and its sessions",
    async () => {
  const model = models.script([
    {
      toolCall: {
        id: "create-app",
        name: "createGadget",
        arguments: { title: "App", bindingName: "APP" },
      },
    },
    { text: "Created." },
    requestConnection,
    writeRequestedThing,
    bindRequestedThing,
    { text: "The connection is gone." },
  ]);
  await using session = await openSession(model, "connectionremove");
  const account = session.connectedAccount(TEST_VENDOR_ID);
  const label = accountLabel(account);

  // APP is accepted before the agent waits on the connection request: a chat's changes are not
  // accepted while its agent waits on a decision.
  const created = await session.runTurn("Create APP.");
  const appSummary = created.workpieces.find(
      summary => summary.type === "gadget" && summary.title === "App");
  if (!appSummary) throw new Error("The agent did not create APP");
  await session.acceptChanges();
  const first = await session.runTurn("Connect the requested thing.");
  expect(first.outcome).toEqual({ status: "completed" });
  const pending = connectionCard(first.history);

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    using thing = await ws.newGatekeeper(
        account.id, "https://gadgets-test.example/things/removal");
    if (!thing) throw new Error("Failed to create the test connection");
    const thingId = await thing.getId();
    using app = await ws.getGadget(appSummary.id);
    await app.bind("OLD_DATA", thingId);
    expect(await app.listBindings()).toContainEqual(expect.objectContaining({
      name: "OLD_DATA", target: thingId,
    }));
    using stale = await thing.openSession() as RpcStub<TestSession>;

    await ws.acceptConnectionRequest(pending.requestId, { gatekeeperId: thingId });
    const [action] = await waitFor("the requested write to await approval", async () => {
      const { entries } = await ws.listActions({ filter: "pending" });
      return entries.length === 1 ? entries : null;
    });
    await waitForIdleChat(ws, pending.chatId);

    expect(await actionState(label)).toEqual({
      pending: [{ id: expect.any(Number), value: 7 }],
      applyCount: 0,
    });
    await thing.remove();

    // Its pending action is rejected, since nothing could decide it any more; the gatekeeper,
    // gone with the connection, is not asked.
    expect((await app.listBindings()).some(binding => binding.target === thingId)).toBe(false);
    await expect(ws.approveAction(action.id)).rejects.toThrow(/not pending/);
    expect((await ws.listActions({ filter: "pending" })).entries).toEqual([]);
    expect((await ws.listActions({ filter: "action" })).entries
        .find(entry => entry.id === action.id)?.state).toBe("rejected");
    expect(await actionState(label)).toEqual({
      pending: [{ id: expect.any(Number), value: 7 }],
      applyCount: 0,
    });

    await expect(stale.writeValue(8)).rejects.toThrow(
        /^The execution context which hosts this callback is no longer running\.$/);
    expect((await ws.listActions({ filter: "pending" })).entries).toEqual([]);
    expect(await actionState(label)).toEqual({
      pending: [{ id: expect.any(Number), value: 7 }],
      applyCount: 0,
    });

    const retry = await session.runTurn("Wire the requested connection into APP.");
    expect(retry.outcome).toEqual({ status: "completed" });
    const bindingCall = retry.history.flatMap(message =>
      message.type === "message" ? message.toolCalls ?? [] : [])
        .find(call => call.toolName === "setGadgetBinding");
    if (!bindingCall) throw new Error("The agent did not call setGadgetBinding");
    expect(bindingCall.error).toBe("This resource is no longer available.");
    expect((await app.listBindings()).some(binding => binding.name === "RETRY_DATA")).toBe(false);
  });

  expect(model.remainingSteps()).toBe(0);
});

it.concurrent("a connection's stubs to itself outlive its session and a restart, not its removal",
    async () => {
  const [username] = nextUsernames("selfstub");
  const callSelfStub = () => testControl(harness, "call-self-stub", { key: username });
  using publicApi = connect(harness.url);
  using api = await signUp(publicApi, username);
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  const account = await waitFor("the test account", async () =>
    (await listConnectedAccounts(api)).find(a => a.vendorId === TEST_VENDOR_ID) ?? null);
  using ws = await api.newWorkspace();
  const { id: workspaceId } = await ws.getMetadata();
  using thing = await ws.newGatekeeper(account.id, "https://gadgets-test.example/things/self");
  if (!thing) throw new Error("Failed to create the test connection");
  const thingId = await thing.getId();
  {
    using session = await thing.openSession() as RpcStub<TestSession>;
    await session.keepSelfStub(username);
  }
  const reached = { label: accountLabel(account) };
  expect(await callSelfStub()).toEqual(reached);

  let restarted = false;
  ws.onRpcBroken(() => { restarted = true; });
  const generation = await streamGeneration(ws);
  await restartWorkspace(harness.url, ws);
  await waitFor("the workspace restart", async () => restarted || null);

  // The restart ends the whole RPC session, not just the workspace.
  using reconnected = connect(harness.url);
  using reopenedApi = await logIn(reconnected, username);
  using reopened = await reopenedApi.openWorkspace(workspaceId);
  expect(await streamGeneration(reopened)).not.toBe(generation);
  expect(await callSelfStub()).toEqual(reached);
  using connection = await reopened.getGatekeeperById(thingId);
  await connection.remove();
  expect(await callSelfStub())
      .toEqual({ error: "This connection has been removed from the workspace." });
});

it.concurrent("the agent resumes once, only after every connection request of its turn is accepted",
    async () => {
  const FIRST = {
    ...REQUEST,
    resourceUrl: "https://gadgets-test.example/things/first",
    bindingName: "FIRST_THING",
  };
  const SECOND = {
    ...REQUEST,
    resourceUrl: "https://gadgets-test.example/things/second",
    bindingName: "SECOND_THING",
  };
  const model = models.script([
    { toolCalls: [
      { id: "first", name: "requestConnection", arguments: FIRST },
      { id: "second", name: "requestConnection", arguments: SECOND },
    ] },
    { text: "Both connections are ready." },
  ]);
  await using session = await openSession(model, "connectionbarrier");

  const turn = await session.runTurn("Connect both things.");
  expect(turn.outcome).toEqual({ status: "completed" });
  expect(turn.history.filter(message => message.type === "connectionRequest")).toHaveLength(2);
  const first = connectionCardFor(turn.history, "FIRST_THING");
  const second = connectionCardFor(turn.history, "SECOND_THING");
  expect(first.state).toBe("pending");
  expect(second.state).toBe("pending");
  expect(first.requestId).not.toBe(second.requestId);
  expect(model.requests).toHaveLength(1);
  const { chatId } = first;

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    const account = session.connectedAccount(TEST_VENDOR_ID);
    using firstGatekeeper = await ws.newGatekeeper(account.id, FIRST.resourceUrl);
    using secondGatekeeper = await ws.newGatekeeper(account.id, SECOND.resourceUrl);
    if (!firstGatekeeper || !secondGatekeeper) throw new Error("Failed to create the test connections");
    const [firstId, secondId] = await Promise.all([firstGatekeeper.getId(), secondGatekeeper.getId()]);

    await ws.acceptConnectionRequest(first.requestId, { gatekeeperId: firstId });
    // Resuming marks the chat active before acceptConnectionRequest returns, so idle means the barrier held.
    expect((await ws.listChats()).find(chat => chat.id === chatId)?.activeAgent).toBeUndefined();
    const partial = await loadAllChatHistory(before => ws.getChatHistory(chatId, before));
    expect(connectionCardFor(partial, "FIRST_THING"))
        .toMatchObject({ state: "accepted", gatekeeperId: firstId });
    expect(connectionCardFor(partial, "SECOND_THING")).toMatchObject({ state: "pending" });
    expect(model.requests).toHaveLength(1);

    await ws.acceptConnectionRequest(second.requestId, { gatekeeperId: secondId });
    await waitForIdleChat(ws, chatId);
    const settled = await loadAllChatHistory(before => ws.getChatHistory(chatId, before));
    expect(connectionCardFor(settled, "FIRST_THING"))
        .toMatchObject({ state: "accepted", gatekeeperId: firstId });
    expect(connectionCardFor(settled, "SECOND_THING"))
        .toMatchObject({ state: "accepted", gatekeeperId: secondId });
    expect(settled.filter(message => message.type === "message" && message.author.type === "agent" &&
      message.message === "Both connections are ready.")).toHaveLength(1);
  });

  expect(model.requests).toHaveLength(2);
  expect(JSON.stringify(model.requests[1])).toContain("env.FIRST_THING");
  expect(JSON.stringify(model.requests[1])).toContain("env.SECOND_THING");
  expect(model.remainingSteps()).toBe(0);
});

it.concurrent("a connection request left pending across a workspace restart is decided exactly once",
    async () => {
  const model = models.script([requestConnection, { text: "Connection restored." }]);
  await using session = await openSession(model, "connectionrestart");

  const first = await session.runTurn("Connect the requested thing.");
  expect(first.outcome).toEqual({ status: "completed" });
  const pending = connectionCard(first.history);
  expect(pending.state).toBe("pending");

  await withOwnerWorkspace(harness.url, session.username, ws => restartWorkspace(harness.url, ws));
  await waitFor("the restart to drop the session", async () => session.connectionDrops > 0 || null);

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    // A turn that ended on a decision is not an active agent, so restart recovery must not resume it.
    expect((await ws.listChats()).find(chat => chat.id === pending.chatId)?.activeAgent).toBeUndefined();
    expect(model.requests).toHaveLength(1);
    const restarted = await loadAllChatHistory(before => ws.getChatHistory(pending.chatId, before));
    expect(restarted.filter(message => message.type === "connectionRequest")).toEqual([
      expect.objectContaining({
        requestId: pending.requestId,
        state: "pending",
        bindingName: REQUEST.bindingName,
        resourceUrl: REQUEST.resourceUrl,
      }),
    ]);

    using chosen = await ws.newGatekeeper(
        session.connectedAccount(TEST_VENDOR_ID).id, "https://gadgets-test.example/things/restart-chosen");
    if (!chosen) throw new Error("Failed to create the test connection");
    const chosenId = await chosen.getId();
    await ws.acceptConnectionRequest(pending.requestId, { gatekeeperId: chosenId });
    await waitForIdleChat(ws, pending.chatId);

    const decided = await loadAllChatHistory(before => ws.getChatHistory(pending.chatId, before));
    expect(decided.filter(message => message.type === "connectionRequest")).toEqual([
      expect.objectContaining({ requestId: pending.requestId, state: "accepted", gatekeeperId: chosenId }),
    ]);
    expect(decided.filter(message => message.type === "message" && message.author.type === "agent" &&
      message.message === "Connection restored.")).toHaveLength(1);
  });

  expect(model.requests).toHaveLength(2);
  expect(JSON.stringify(model.requests[1])).toContain("env.REQUESTED_THING");
  expect(model.remainingSteps()).toBe(0);
});

/** What the Connectors page hears while it stays open. */
class ConnectorsPage extends RpcTarget implements ConnectedAccountsSubscriber {
  readonly added: ConnectedAccount[] = [];
  readonly removed: number[] = [];
  add(id: number, description: AccountDescription, _vendor: unknown, _resources: unknown,
      credentialsValid: boolean, vendorId: string) {
    this.added.push({ id, description, credentialsValid, vendorId });
  }
  remove(id: number) { this.removed.push(id); }
  ready() {}
}

it.concurrent("disconnecting an account from the Connectors page removes it and revokes it",
    async () => {
  const [username] = nextUsernames("disconnect");
  using publicApi = connect(harness.url);
  using api = await signUp(publicApi, username!);
  const page = new ConnectorsPage();
  using pageStub = stubFor(page);
  using _subscription = await api.subscribeConnectedAccounts(pageStub);

  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  const account = await waitFor("the new account to appear on the page", async () =>
    page.added.find(added => added.vendorId === TEST_VENDOR_ID) ?? null);
  await api.disconnectAccount(account.id);

  await waitFor("the account to leave the page", async () =>
    page.removed.includes(account.id) || null);
  expect((await listConnectedAccounts(api)).map(listed => listed.id)).not.toContain(account.id);
  expect(await testControl(harness, "revocation-count", { label: accountLabel(account) }))
      .toEqual({ count: 1 });
});
