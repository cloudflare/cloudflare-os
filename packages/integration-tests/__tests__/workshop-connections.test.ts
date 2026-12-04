import { afterAll, beforeAll, expect, it } from "vitest";
import type { RpcStub } from "capnweb";
import type { AiChatMessage, ConnectedAccountsSubscriber } from "@gadgets/workshop-shared/api";
import type { AccountDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { TestSession } from "../fixtures/gatekeeper-test/src/test-gatekeeper.js";
import { loadAllChatHistory, openAgentSession } from "../src/agent-session.js";
import {
  startTestGatekeeperHarness, TEST_VENDOR_ID, testActionState, testControl, type Harness,
  hookServer,
} from "../src/harness.js";
import {
  SCRIPTED_MODEL_ID, scriptedModelRouter, type ChatCompletionStep, type RoutedScriptedModel,
} from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  accountLabel, connect, listConnectedAccounts, logIn, nextUsernames, restartWorkspace, RpcTarget,
  signUp, streamGeneration, stubFor, waitFor, waitForIdleChat, withOwnerWorkspace, WorkpieceRecorder,
  type ConnectedAccount,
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

const openSession = (model: RoutedScriptedModel, usernamePrefix: string) =>
  openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    userModel: model.userModel,
    ambientVendorIds: [TEST_VENDOR_ID],
    usernamePrefix,
  });

function connectionCard(history: AiChatMessage[]) {
  const card = history.find(message => message.type === "connectionRequest");
  if (!card) throw new Error("The agent did not create a connection request");
  return card;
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
  await using session = await openSession(model, "spawnerrequest");

  const first = await session.runTurn("Give a new desk gadget its own triage agent.");
  expect(first.outcome).toEqual({ status: "completed" });
  const pending = connectionCard(first.history);
  expect(pending).toMatchObject(
      { state: "pending", vendorId: "agent-spawner", bindingName: "TRIAGE" });

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    using spawner = await ws.newAgentSpawnerGatekeeper(
        { displayName: "Triage", modelId: SCRIPTED_MODEL_ID, env: {} });
    await ws.acceptConnectionRequest(pending.requestId, { gatekeeperId: await spawner.getId() });
    await waitFor("the resumed turn", async () => model.requests.length === 5 || null);
    await waitForIdleChat(ws, pending.chatId);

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
    requestConnection,
    writeRequestedThing,
    bindRequestedThing,
    { text: "The connection is gone." },
  ]);
  await using session = await openSession(model, "connectionremove");
  const account = session.connectedAccount(TEST_VENDOR_ID);
  const label = accountLabel(account);

  const first = await session.runTurn("Connect the requested thing.");
  expect(first.outcome).toEqual({ status: "completed" });
  const pending = connectionCard(first.history);
  const appSummary = first.workpieces.find(
      summary => summary.type === "gadget" && summary.title === "App");
  if (!appSummary) throw new Error("The agent did not create APP");
  await session.acceptChanges();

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

    const unapplied = { pending: [{ id: expect.any(Number), value: 7 }], applyCount: 0 };
    expect(await actionState(label)).toEqual(unapplied);
    await thing.remove([]);

    expect((await app.listBindings()).some(binding => binding.target === thingId)).toBe(false);
    expect((await ws.listActions({ filter: "all" })).entries.find(entry => entry.id === action.id))
        .toMatchObject({ type: "action", state: "rejected", resolvedBy: { type: "user", id: session.username } });
    await expect(ws.approveAction(action.id)).rejects.toThrow(`Action is not pending: ${action.id}`);
    // The session went down with its connection, so the write never reached the gatekeeper,
    // rather than being staged there and refused afterwards.
    await expect(stale.writeValue(8)).rejects.toThrow(
        /^The execution context which hosts this callback is no longer running\.$/);
    expect((await ws.listActions({ filter: "pending" })).entries).toEqual([]);
    // Removal rejects in Workshop without calling back into the deleted connection.
    expect(await actionState(label)).toEqual(unapplied);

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

it.concurrent("connection removal rolls back only the confirmed chats with indexed reads", async () => {
  const model = models.script([["doc-1", "doc-2"], [], ["later"], ["stale"], ["kept"]]
      .flatMap((ids, i): ChatCompletionStep[] => [
        { toolCall: { id: `read-${i}`, name: "executeCode", arguments: {
          code: `export default async function(self, env) {
            console.log(await env.TEST_THING.readValue(false, false, undefined, ${JSON.stringify(ids)}));
          }`,
        } } },
        { text: "Done." },
      ]));
  await using session = await openSession(model, "connectioncascade");
  const { id: accountId } = session.connectedAccount(TEST_VENDOR_ID);
  using publicApi = connect(harness.url);
  using api = await logIn(publicApi, session.username);
  {
    using ws = await api.newWorkspace();
    const url = "https://gadgets-test.example/things/chat-cascade";
    const ordinaryUrl = "https://gadgets-test.example/things/connection-only";
    await testControl(harness, "report-subresources", { resourceUrl: url });
    await testControl(harness, "report-subresources", { resourceUrl: ordinaryUrl });
    using connection = await ws.newGatekeeper(accountId, url);
    using ordinary = await ws.newGatekeeper(accountId, ordinaryUrl);
    if (!connection || !ordinary) throw new Error("Failed to create the test connections");

    using direct = await connection.openSession() as RpcStub<TestSession>;
    expect(await direct.readValue(false, false, undefined, ["workspace-read"])).toBe(42);
    const readInChat = async (title: string, gatekeeper = connection) => {
      const previousRequests = model.requests.length;
      const id = await ws.newChat("[0] Read the test value.", SCRIPTED_MODEL_ID, {capsules: [{
        position: 0, length: 3, vendorId: TEST_VENDOR_ID,
        gatekeeperId: await gatekeeper.getId(), description: await gatekeeper.describe(),
      }]});
      await waitFor("the read turn", async () => model.requests.length === previousRequests + 2 || null);
      await waitForIdleChat(ws, id);
      await ws.setChatTitle(id, title);
      return id;
    };

    const first = await readInChat("First protected read");
    const empty = await readInChat("Empty subresources");
    expect(await connection.listChatsUsing()).toMatchObject([
      { id: first, title: "First protected read", cutoff: { sequence: expect.any(Number) } },
    ]);

    const later = await readInChat("Later protected read");
    const stale = await readInChat("Deleted before confirmation");
    await ws.deleteChat(stale);
    const kept = await readInChat("Read on the connection-only removal", ordinary);

    const rollBack = async (gatekeeper: typeof connection) =>
      (await gatekeeper.listChatsUsing()).map(({ id, cutoff }) => {
        if (!cutoff) throw new Error(`Chat ${id} has no cutoff`);
        return { chatId: id, sequence: cutoff.sequence };
      });
    const plan = await rollBack(connection);
    expect(plan.map(chat => chat.chatId)).toEqual([first, later]);
    await expect(connection.remove(plan.slice(0, 1))).rejects.toThrow("The chats using this connection changed");
    await expect(connection.remove([plan[0]!, { ...plan[1]!, sequence: plan[1]!.sequence + 1 }]))
        .rejects.toThrow("The chats using this connection changed");
    await connection.remove(plan);
    // Removal without its chats is refused, so the chat that read keeps it protected.
    await expect(ordinary.remove([])).rejects.toThrow("The chats using this connection changed");
    await ordinary.remove(await rollBack(ordinary));

    // Rolled back, not deleted: each keeps only the user's message from before its read.
    const byId = (a: number, b: number) => a - b;
    expect((await ws.listChats()).map(chat => chat.id).toSorted(byId))
        .toEqual([first, empty, later, kept].toSorted(byId));
    for (const id of [first, later, kept]) {
      const history = await loadAllChatHistory(before => ws.getChatHistory(id, before));
      expect(history.map(message => message.type)).toEqual(["message"]);
      expect(history[0]).toMatchObject({ author: { type: "user" } });
    }
    expect((await loadAllChatHistory(before => ws.getChatHistory(empty, before))).length).toBeGreaterThan(1);
    expect((await ws.listActions({ filter: "observation" })).entries)
        .toContainEqual(expect.objectContaining({ type: "observation", chatId: first }));
  }
});

it.concurrent("rollback restores worktrees at the cut and keeps accepted gadget changes", async () => {
  const readCode = 'console.log(await env.TEST_THING.readValue(false, false, undefined, ["protected"]));';
  const model = models.script([
    { toolCalls: [
      { id: "create-app", name: "createGadget", arguments: { title: "App", bindingName: "APP" } },
      { id: "write-app", name: "writeFile", arguments: {
        workpiece: "APP", filename: "server.js", content: "export default {};\n",
      } },
      { id: "create-worktree", name: "createWorktree", arguments: { title: "Notes", bindingName: "NOTES" } },
    ] },
    { toolCall: { id: "pending", name: "executeCode", arguments: {
      code: 'export default async function(self, env) { await env.NOTES.writeFile("note.txt", "pre\\n"); }',
    } } },
    { toolCall: { id: "read", name: "executeCode", arguments: {
      code: `export default async function(self, env) { ${readCode} }`,
    } } },
    { toolCall: { id: "post", name: "executeCode", arguments: {
      code: `export default async function(self, env) {
        await env.NOTES.writeFile("note.txt", "post\\n");
        await env.NOTES.commit("after the read");
      }`,
    } } },
    { text: "Done." },
  ]);
  await using session = await openSession(model, "connectionrollback");
  using publicApi = connect(harness.url);
  using api = await logIn(publicApi, session.username);
  using ws = await api.newWorkspace();
  const workpieces = new WorkpieceRecorder();
  using workpiecesStub = stubFor(workpieces);
  using _workpieces = await ws.subscribeToWorkpieces(workpiecesStub);
  await workpieces.loaded;
  const resourceUrl = "https://gadgets-test.example/things/connection-rollback";
  await testControl(harness, "report-subresources", { resourceUrl });
  using connection = await ws.newGatekeeper(session.connectedAccount(TEST_VENDOR_ID).id, resourceUrl);
  if (!connection) throw new Error("Failed to create the test connection");
  const chatId = await ws.newChat("[0] Work, then read the value.", SCRIPTED_MODEL_ID, {capsules: [{
    position: 0, length: 3, vendorId: TEST_VENDOR_ID,
    gatekeeperId: await connection.getId(), description: await connection.describe(),
  }]});
  await waitFor("the whole turn", async () => model.remainingSteps() === 0 || null);
  await waitForIdleChat(ws, chatId);

  const history = await loadAllChatHistory(before => ws.getChatHistory(chatId, before));
  const created = history.flatMap(message => message.type === "changes" ? message.createdWorktrees ?? [] : []);
  const worktreeId = created[0]?.worktreeId;
  if (worktreeId === undefined) throw new Error("The agent did not create a worktree");
  const postRead = history.flatMap(message => message.type === "changes" ? message.worktreeCommits ?? [] : []);
  const atCut = workpieces.summaries.get(worktreeId);
  if (atCut?.type !== "worktree" || postRead.length !== 1) throw new Error("Unexpected worktree state");
  expect(atCut.headCommit).toBe(postRead[0]!.commit);
  // Committing moves the head, not the accepted commit.
  const before = { headCommit: postRead[0]!.previousHead, pinBase: atCut.pinBase };

  // Accept everything, the pre-read pending edit and the committed post-read write included.
  expect(await ws.mergeChanges(chatId)).toEqual({ outcome: "merged" });
  const merged = await waitFor("the accepted worktree", async () => {
    const summary = workpieces.summaries.get(worktreeId);
    return summary?.type === "worktree" && summary.pinBase !== before.pinBase ? summary : null;
  });
  expect(merged.headCommit).not.toBe(before.headCommit);
  const appId = [...workpieces.summaries.values()].find(summary =>
    summary.type === "gadget" && summary.title === "App")?.id;
  if (appId === undefined) throw new Error("The agent did not create the gadget");
  const appCommit = await waitFor("the accepted gadget", async () => {
    const summary = workpieces.summaries.get(appId);
    return summary?.type === "gadget" && summary.commitId !== undefined ? summary.commitId : null;
  });

  const [chat] = await connection.listChatsUsing();
  const readStep = history.find(message => message.type === "message" &&
    message.toolCalls?.some(call => call.toolCallId === "read"));
  expect(chat).toMatchObject({ id: chatId, cutoff: { sequence: readStep?.sequence } });
  await connection.remove([{ chatId, sequence: chat!.cutoff!.sequence }]);

  await waitFor("the rewound worktree", async () => {
    const summary = workpieces.summaries.get(worktreeId);
    return summary?.type === "worktree" && summary.pinBase === before.pinBase &&
      summary.headCommit === before.headCommit || null;
  });
  const app = workpieces.summaries.get(appId);
  expect(app?.type === "gadget" ? app.commitId : undefined).toBe(appCommit);
  const rolledBack = await loadAllChatHistory(before => ws.getChatHistory(chatId, before));
  expect(rolledBack.every(message => message.sequence < readStep!.sequence ||
    message.type === "merge" || message.type === "changes")).toBe(true);
  // The accept stays on record, with the commit it made.
  expect(rolledBack.find(message => message.type === "merge"))
      .toMatchObject({ commits: [{ gadgetId: appId, commitId: appCommit }] });
  // The pending edit was accepted after the read. It is proposed again, from Git, against the
  // restored accepted commit.
  const repin = rolledBack.findLast(message => message.type === "changes");
  const pin = repin?.type === "changes" ? repin.pins?.find(pin => pin.gadgetId === worktreeId) : undefined;
  if (!pin) throw new Error("The rollback did not pin the worktree again");
  expect(pin.mergedCommit).toBe(before.pinBase);
  expect(await ws.readFilesAtCommit(pin.baseCommit, ["note.txt"]))
      .toEqual([["note.txt", { kind: "text", text: "pre\n" }]]);
  const chatAfter = (await ws.listChats()).find(c => c.id === chatId);
  expect(chatAfter).toMatchObject({ historyRevision: 1 });
  expect(chatAfter?.proposedChangeWorkpieces).toContain(worktreeId);
  await expect(connection.listChatsUsing()).rejects.toThrow("No such gatekeeper");

  // And it accepts as it would have at the cut.
  expect(await ws.mergeChanges(chatId)).toEqual({ outcome: "merged" });
  const again = await waitFor("the worktree accepted again", async () => {
    const summary = workpieces.summaries.get(worktreeId);
    return summary?.type === "worktree" && summary.pinBase !== before.pinBase ? summary : null;
  });
  expect(await ws.readFilesAtCommit(again.pinBase, ["note.txt"]))
      .toEqual([["note.txt", { kind: "text", text: "pre\n" }]]);
});

it.concurrent("keeps a connection when a rollback fails or another chat reads during one", async () => {
  const key = "connection-rollback-hook";
  const readCode = 'console.log(await env.TEST_THING.readValue(false, false, undefined, ["protected"]));';
  const model = models.script([
    { toolCall: { id: "read-first", name: "executeCode", arguments: {
      code: `export default async function(self, env) { ${readCode} }`,
    } } },
    { toolCalls: [
      { id: "create", name: "createGadget", arguments: { title: "Draft", bindingName: "DRAFT" } },
      { id: "write", name: "writeFile", arguments: {
        workpiece: "DRAFT", filename: "server.js", content: hookServer("TEST_THING"),
      } },
    ] },
    { toolCall: { id: "watch", name: "executeCode", arguments: {
      code: `import { restore } from "cloudflare:workers";
      export default async function(self, env) {
        await env.TEST_THING.watch(${JSON.stringify(key)}, await env.DRAFT.rpc[restore]({type: "value-hook"}));
      }`,
    } } },
    { text: "Watching." },
    { toolCall: { id: "read", name: "executeCode", arguments: {
      code: `export default async function(self, env) { ${readCode} }`,
    } } },
    { text: "Done." },
  ]);
  await using session = await openSession(model, "connectionrollbackrace");
  using publicApi = connect(harness.url);
  using api = await logIn(publicApi, session.username);
  using ws = await api.newWorkspace();
  const resourceUrl = "https://gadgets-test.example/things/connection-cleanup-race";
  await testControl(harness, "report-subresources", { resourceUrl });
  using connection = await ws.newGatekeeper(session.connectedAccount(TEST_VENDOR_ID).id, resourceUrl);
  if (!connection) throw new Error("Failed to create the test connection");
  const capsule = {
    position: 0, length: 3, vendorId: TEST_VENDOR_ID,
    gatekeeperId: await connection.getId(), description: await connection.describe(),
  };
  const first = await ws.newChat("[0] Read the value and watch for updates.", SCRIPTED_MODEL_ID,
      {capsules: [capsule]});
  const hook = await waitFor("the draft gadget's hook", async () =>
    (await ws.listHooks()).find(hook => hook.description.title === `Test hook ${key}`) ?? null);
  await waitForIdleChat(ws, first);
  await ws.enableHook(hook.id);

  const cut = (chats: { id: number; cutoff?: { sequence: number } }[]) =>
    chats.map(({ id, cutoff }) => ({ chatId: id, sequence: cutoff!.sequence }));
  // Rolling back discards the provisional gadget the removed steps created, and removing that
  // disables its hook. Until it is gone, the connection stays.
  await testControl(harness, "hook-disable-result", { key, result: "fail" });
  await expect(connection.remove(cut(await connection.listChatsUsing())))
      .rejects.toThrow("Connection kept because one chat could not be fully rolled back.");
  // The rollback itself is whole: the chat is back before its read, with nothing left to cut.
  const firstHistory = await loadAllChatHistory(before => ws.getChatHistory(first, before));
  expect(firstHistory.map(message => message.type)).toEqual(["message"]);
  expect(await connection.listChatsUsing()).toEqual([]);

  await testControl(harness, "hook-disable-result", { key, result: "hold" });
  const removal = connection.remove([]).then(() => null, error => error);
  let later: number;
  try {
    await waitFor("the removal to reach the discarded gadget's hook", async () =>
      (await testControl<{ disableCount: number }>(harness, "hook-state", { key })).disableCount === 2 || null);
    await expect(connection.remove([])).rejects.toThrow("already being deleted");
    later = await ws.newChat("[0] Read the value in a new chat.", SCRIPTED_MODEL_ID, {capsules: [capsule]});
    await waitFor("the chat to record its requirement", async () =>
      (await connection.listChatsUsing()).some(chat => chat.id === later) || null);
    await waitForIdleChat(ws, later);
  } finally {
    await testControl(harness, "hook-disable-result", { key, result: "ok" });
  }
  expect(await removal).toMatchObject({ message: expect.stringContaining("The chats using this connection changed") });
  expect(await connection.listChatsUsing()).toMatchObject([{ id: later }]);
  await connection.remove(cut(await connection.listChatsUsing()));
  await expect(connection.listChatsUsing()).rejects.toThrow("No such gatekeeper");
});

it.concurrent("rolling a chat back for one connection clears the reads it removed through another", async () => {
  const read = (id: string, binding: string): ChatCompletionStep => ({
    toolCall: { id, name: "executeCode", arguments: {
      code: `export default async function(self, env) {
        console.log(await env.${binding}.readValue(false, false, undefined, ["protected"]));
      }`,
    } },
  });
  const model = models.script([read("read-a", "TEST_THING"), read("read-b", "TEST_THING_2"), { text: "Done." }]);
  await using session = await openSession(model, "connectionrollbackpair");
  const { id: accountId } = session.connectedAccount(TEST_VENDOR_ID);
  using publicApi = connect(harness.url);
  using api = await logIn(publicApi, session.username);
  using ws = await api.newWorkspace();
  const urls = ["a", "b"].map(name => `https://gadgets-test.example/things/connection-rollback-pair-${name}`);
  for (const resourceUrl of urls) await testControl(harness, "report-subresources", { resourceUrl });
  using a = await ws.newGatekeeper(accountId, urls[0]!);
  using b = await ws.newGatekeeper(accountId, urls[1]!);
  if (!a || !b) throw new Error("Failed to create the test connections");
  const chatId = await ws.newChat("[0] [1] Read both values.", SCRIPTED_MODEL_ID, {capsules: [
    { position: 0, length: 3, vendorId: TEST_VENDOR_ID, gatekeeperId: await a.getId(), description: await a.describe() },
    { position: 4, length: 3, vendorId: TEST_VENDOR_ID, gatekeeperId: await b.getId(), description: await b.describe() },
  ]});
  await waitFor("the whole turn", async () => model.remainingSteps() === 0 || null);
  await waitForIdleChat(ws, chatId);

  const [throughA] = await a.listChatsUsing();
  const [throughB] = await b.listChatsUsing();
  if (!throughA?.cutoff || !throughB?.cutoff) throw new Error("A read has no cutoff");
  expect(throughA.cutoff.sequence).toBeLessThan(throughB.cutoff.sequence);
  await a.remove([{ chatId, sequence: throughA.cutoff.sequence }]);

  // The read through the second connection went with the steps the rollback removed, so the
  // chat no longer holds it and nothing blocks that connection's removal.
  expect(await b.listChatsUsing()).toEqual([]);
  await b.remove([]);
  // Both reads stay in the audit log.
  expect((await ws.listActions({ filter: "observation" })).entries
      .filter(entry => entry.type === "observation" && entry.chatId === chatId)).toHaveLength(2);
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
  await connection.remove([]);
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
