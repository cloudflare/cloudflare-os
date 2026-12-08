import { afterAll, beforeAll, expect, it } from "vitest";
import type { RpcStub } from "capnweb";
import type { ActionState, AiChatMessage, Overseer } from "@gadgets/workshop-shared/api";
import type { TestSession } from "../fixtures/gatekeeper-test/src/test-gatekeeper.js";
import { openAgentSession, type WorkshopAgentSession } from "../src/agent-session.js";
import {
  startTestGatekeeperHarness, TEST_VENDOR_ID, testActionState, testControl, type Harness,
} from "../src/harness.js";
import {
  SCRIPTED_MODEL_ID, scriptedModelRouter, type ChatCompletionStep, type RoutedScriptedModel,
} from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  accountLabel, restartWorkspace, streamGeneration, waitFor, withOwnerWorkspace,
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

const control = <T>(route: string, body: object) => testControl<T>(harness, route, body);

const actionState = (label: string) => testActionState(harness, label);
const failNextApply = (label: string, reason: string) =>
  control("fail-next-apply", { label, reason });
const applyAttempts = async (label: string) =>
  (await control<{ attempts: number }>("apply-attempts", { label })).attempts;

// Each write is one writeValue() call's argument list.
const writeValues = (...writes: (number | string)[]): ChatCompletionStep => ({
  toolCall: {
    id: "write-test-value",
    name: "executeCode",
    arguments: {
      code: `export default async function(self, env) { console.log(${
        writes.map(args => `await env.TEST_AMBIENT.writeValue(${args})`).join(", ")}); }`,
    },
  },
});

const openSession = (model: RoutedScriptedModel, usernamePrefix: string) =>
  openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    userModel: model.userModel,
    ambientVendorIds: [TEST_VENDOR_ID],
    usernamePrefix,
  });

const labelOf = (session: WorkshopAgentSession) =>
  accountLabel(session.connectedAccount(TEST_VENDOR_ID));

async function expectIdle(ws: RpcStub<Overseer>) {
  expect((await ws.listChats()).map(chat => chat.activeAgent)).toEqual([undefined]);
}

const SET_VALUE = { tag: "set-value", label: "Set value" };

// Auto-approval applies after its RPC returns, so wait for the turn it resumes to finish.
async function waitForResumedTurn(ws: RpcStub<Overseer>, model: RoutedScriptedModel) {
  await waitFor("the resumed turn to finish", async () =>
    model.remainingSteps() === 0 && !(await ws.listChats())[0]?.activeAgent || null);
}

async function waitForPendingActions(session: WorkshopAgentSession, count: number) {
  return waitFor(`${count} test actions to enter the approval queue`, async () => {
    const { entries } = await session.listActions({ filter: "pending" });
    return entries.length === count ? entries.toSorted((a, b) => a.id - b.id) : null;
  });
}

async function actionStatus(session: WorkshopAgentSession, id: number) {
  const { entries } = await session.listActions({ filter: "action" });
  const entry = entries.find(candidate => candidate.id === id);
  if (entry?.type !== "action") throw new Error(`No action record ${id}`);
  return { state: entry.state, resolvedBy: entry.resolvedBy };
}

const decidedBy = (session: WorkshopAgentSession, state: ActionState) =>
  ({ state, resolvedBy: { type: "user", id: session.username } });

const agentSaid = (history: AiChatMessage[], text: string) => history.filter(message =>
  message.type === "message" && message.author.type === "agent" && message.message === text).length;

it.concurrent("a mismatched connection URL returns an error without ending the turn", async () => {
  const model = models.script([
    { toolCall: { id: "bad-connection", name: "requestConnection", arguments: {
      vendorId: TEST_VENDOR_ID, resourceTypeId: "thing",
      resourceUrl: "https://gadgets-test.example/unrelated", reason: "Read a thing", bindingName: "OTHER",
    } } },
    { text: "I need a matching URL." },
  ]);
  await using session = await openSession(model, "agentbadconnection");
  const { history } = await session.runTurn("Connect this resource.");
  expect(history.filter(message => message.type === "connectionRequest")).toEqual([]);
  expect(agentSaid(history, "I need a matching URL.")).toBe(1);
  expect(model.requests).toHaveLength(2);
  expect(model.requests[1]).toMatchObject({ messages: expect.arrayContaining([
    expect.objectContaining({ role: "tool", tool_call_id: "bad-connection",
      content: expect.stringContaining("does not match") }),
  ]) });
});

it.concurrent("a turn carries a link the user pasted and what they were viewing", async () => {
  const model = models.script([
    { toolCall: { id: "write-thing", name: "executeCode", arguments: {
      code: "export default async function(self, env) { await env.TEST_THING.writeValue(17); }",
    } } },
    { text: "This must not run." },
  ]);
  await using session = await openSession(model, "agentfocus");
  const url = "https://gadgets-test.example/things/budget";
  const thing = await session.connect(TEST_VENDOR_ID, url);
  await session.runTurn(`Set ${url} to 17.`, { message: {
    capsules: [{ position: 4, length: url.length, ...thing }],
    focus: { gadgetId: thing.gatekeeperId, spot: { anchor: "value", label: "Value" } },
  } });

  // The link names the binding it gave the chat, and so does what they were viewing.
  const sent = JSON.stringify(model.requests[0]);
  expect(sent).toContain("Set [Test Thing budget](env.TEST_THING) to 17.");
  expect(sent).toContain("<user-focus gadget=");
  const [action] = await waitForPendingActions(session, 1);
  expect(action).toMatchObject({
    gatekeeperId: thing.gatekeeperId, resourceUrl: url,
    description: { title: "Set the test value to 17" },
  });
});

it.concurrent("rejecting an action discards it and leaves the agent stopped", async () => {
  const model = models.script([writeValues(7), { text: "This must not run." }]);
  await using session = await openSession(model, "agentreject");
  const label = labelOf(session);

  await session.runTurn("Set the test value to 7.");
  const [action] = await waitForPendingActions(session, 1);
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    await ws.rejectAction(action.id);
    await expectIdle(ws);
  });

  expect(await actionState(label)).toEqual({ pending: [], applyCount: 0 });
  expect(await actionStatus(session, action.id)).toMatchObject(decidedBy(session, "rejected"));
  expect(model.requests).toHaveLength(1);
  expect(model.remainingSteps()).toBe(1);
});

it.concurrent("approving every held write applies each and resumes the agent once", async () => {
  const model = models.script([writeValues(7, 8), { text: "Both values are applied." }]);
  await using session = await openSession(model, "agentapprove");
  const label = labelOf(session);

  const firstTurn = await session.runTurn("Set the test values to 7 and 8.");
  const [first, second] = await waitForPendingActions(session, 2);
  expect(firstTurn.outcome).toEqual({ status: "completed" });
  expect([first, second]).toMatchObject([
    { description: { title: "Set the test value to 7" } },
    { description: { title: "Set the test value to 8" } },
  ]);
  expect(await actionState(label)).toEqual({
    pending: [{ id: 1, value: 7 }, { id: 2, value: 8 }],
    applyCount: 0,
  });
  expect(model.requests).toHaveLength(1);

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    await ws.approveAction(first.id);
    await expectIdle(ws);
  });
  expect(await actionState(label)).toEqual({ pending: [{ id: 2, value: 8 }], value: 7, applyCount: 1 });
  expect(model.requests).toHaveLength(1);

  const resumed = await session.approveActionsAndWait([second.id]);
  expect(resumed.outcome).toEqual({ status: "completed" });
  expect(await actionState(label)).toEqual({ pending: [], value: 8, applyCount: 2 });
  for (const { id } of [first, second]) {
    expect(await actionStatus(session, id)).toMatchObject(decidedBy(session, "approved"));
  }
  expect(model.requests).toHaveLength(2);
  expect(model.remainingSteps()).toBe(0);
  expect(agentSaid(resumed.history, "Both values are applied.")).toBe(1);

  await withOwnerWorkspace(harness.url, session.username, ws =>
    expect(ws.approveAction(first.id)).rejects.toThrow("Action is not pending"));
  expect((await actionState(label)).applyCount).toBe(2);
});

it.concurrent("approving a held write while its code runs lets the agent carry on", async () => {
  const model = models.script([
    { toolCall: { id: "write-then-wait", name: "executeCode", arguments: {
      // The wait keeps the tool running while the test approves the write.
      code: "export default async function(self, env) { " +
          "await env.TEST_AMBIENT.writeValue(7); await scheduler.wait(2000); }",
    } } },
    { text: "The value is applied." },
  ]);
  await using session = await openSession(model, "agentmidtool");

  const turn = session.runTurn("Set the test value to 7.");
  const [action] = await waitForPendingActions(session, 1);
  await withOwnerWorkspace(harness.url, session.username, ws => ws.approveAction(action.id));
  expect(agentSaid((await turn).history, "The value is applied.")).toBe(1);
});

// In Review an auto-approvable write waits for the user, and enabling a rule for its kind does not
// stand in for them: rules have no effect.
it.concurrent("an auto-approvable write in Review waits for the user, whatever the rules", async () => {
  const model = models.script([
    { text: "Ready." }, writeValues("7, { autoApprovable: true }"), { text: "The value is applied." },
  ]);
  await using session = await openSession(model, "agentreview");
  const label = labelOf(session);

  await session.runTurn("Get ready.");
  await withOwnerWorkspace(harness.url, session.username, async ws =>
    ws.setChatMode((await ws.listChats())[0].id, "review"));
  await session.runTurn("Set the test value to 7.");
  const [action] = await waitForPendingActions(session, 1);
  expect(model.requests).toHaveLength(2);

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    await ws.setAutoApprovedActionKind(action.gatekeeperId!, SET_VALUE);
    expect(await actionStatus(session, action.id)).toEqual({ state: "pending" });
    await ws.approveAction(action.id);
    await waitForResumedTurn(ws, model);
  });
  expect(await actionState(label)).toEqual({ pending: [], value: 7, applyCount: 1 });
  expect(await actionStatus(session, action.id)).toMatchObject(decidedBy(session, "approved"));
  expect(model.requests).toHaveLength(3);
});

// In Auto an awaited write applies at once only with every earlier write on its chat's branch, and
// deciding the held one applies nothing after it: approving the queued write applies the held one
// first, and rejecting the held one leaves the queued one for the user.
it.concurrent.each(["approve", "reject"] as const)(
    "an auto-approvable write queued behind a held one applies once the user approves it (%s)",
    async decision => {
  const model = models.script([
    writeValues(7), writeValues("8, { autoApprovable: true }"), { text: "The value is applied." },
  ]);
  await using session = await openSession(model, `agentqueued${decision}`);
  const label = labelOf(session);

  await session.runTurn("Set the test value to 7.");
  const [held] = await waitForPendingActions(session, 1);

  await session.runTurn("Set the test value to 8.");
  expect(model.requests).toHaveLength(2);

  const [, queued] = await waitForPendingActions(session, 2);
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    if (decision === "reject") {
      await ws.rejectAction(held.id);
      expect(await actionStatus(session, queued.id)).toEqual({ state: "pending" });
      expect(model.requests).toHaveLength(2);
    }
    await ws.approveAction(queued.id);
    await waitForResumedTurn(ws, model);
  });
  expect(await actionState(label))
      .toEqual({ pending: [], value: 8, applyCount: decision === "approve" ? 2 : 1 });
  expect(model.requests).toHaveLength(3);
});

it.concurrent("approving an older turn's held write leaves a newer finished turn ended", async () => {
  const secondUrl = "https://gadgets-test.example/things/second";
  const model = models.script([
    writeValues(7),
    { toolCall: { id: "request-second", name: "requestConnection", arguments: {
      vendorId: TEST_VENDOR_ID, resourceUrl: secondUrl, reason: "Set the second value.",
      bindingName: "SECOND",
    } } },
    { toolCall: { id: "write-second", name: "executeCode", arguments: {
      code: "export default async function(self, env) { " +
          "await env.SECOND.writeValue(8, { autoApprovable: true }); }",
    } } },
    { text: "The second value is applied." },
  ]);
  await using session = await openSession(model, "agentolder");

  await session.runTurn("Set the test value to 7.");
  const [held] = await waitForPendingActions(session, 1);
  const { history } = await session.runTurn("Set the second value to 8.");
  const request = history.find(message => message.type === "connectionRequest");
  if (request?.type !== "connectionRequest") throw new Error("The agent did not request a connection");

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    using second = await ws.newGatekeeper(session.connectedAccount(TEST_VENDOR_ID).id, secondUrl);
    if (!second) throw new Error("Failed to create the second connection");
    const secondId = await second.getId();
    await ws.acceptConnectionRequest(request.requestId, { gatekeeperId: secondId });
    await waitForResumedTurn(ws, model);

    await ws.approveAction(held.id);
    await expectIdle(ws);
  });
  expect(model.requests).toHaveLength(4);
});

it.concurrent.each(["retry", "reject"] as const)(
    "a failed apply stays pending until the user chooses %s", async choice => {
  const model = models.script([writeValues(9), { text: "The retried value is applied." }]);
  await using session = await openSession(model, `agentfail${choice}`);
  const label = labelOf(session);

  await session.runTurn("Set the test value to 9.");
  const [action] = await waitForPendingActions(session, 1);
  await failNextApply(label, "Test apply failed");
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    await expect(ws.approveAction(action.id)).rejects.toThrow("Test apply failed");
    await expectIdle(ws);
  });
  expect(await actionStatus(session, action.id)).toEqual({ state: "pending" });
  expect(await actionState(label)).toEqual({ pending: [{ id: 1, value: 9 }], applyCount: 0 });
  expect(model.requests).toHaveLength(1);

  if (choice === "retry") {
    const resumed = await session.approveActionsAndWait([action.id]);
    expect(resumed.outcome).toEqual({ status: "completed" });
    expect(await actionState(label)).toEqual({ pending: [], value: 9, applyCount: 1 });
    expect(await actionStatus(session, action.id)).toMatchObject(decidedBy(session, "approved"));
    expect(model.requests).toHaveLength(2);
    expect(agentSaid(resumed.history, "The retried value is applied.")).toBe(1);
  } else {
    await withOwnerWorkspace(harness.url, session.username, async ws => {
      await ws.rejectAction(action.id);
      await expectIdle(ws);
    });
    expect(await actionState(label)).toEqual({ pending: [], applyCount: 0 });
    expect(await actionStatus(session, action.id)).toMatchObject(decidedBy(session, "rejected"));
    expect(model.requests).toHaveLength(1);
    expect(model.remainingSteps()).toBe(1);
  }
});

// Overseer.approveAction checks `pending`, then awaits the gatekeeper before marking the action
// approved, so without a claim on the action two concurrent approvals (separate approval surfaces,
// tabs, or a retry after a dropped WebSocket) both dispatch the apply, and a non-idempotent
// gatekeeper writes twice.
it.concurrent("approving one action twice at once applies it once", async () => {
  await using session = await openSession(models.script([{ text: "Ready." }]), "agentdoubleapprove");
  const label = labelOf(session);
  // A workspace is listed, so withOwnerWorkspace can open it, once it has seen activity.
  await session.runTurn("Get ready.");

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    using connection = await ws.newGatekeeper(session.connectedAccount(TEST_VENDOR_ID).id,
        "https://gadgets-test.example/things/double-approval");
    if (!connection) throw new Error("Failed to create the test connection");
    using testSession = await connection.openSession() as RpcStub<TestSession>;
    // Outside any chat the write would apply at once; staging holds it once the workspace has
    // read restricted data.
    await testSession.readValue(true);
    expect(await testSession.writeValue(23)).toBe(1);
    const [action] = await waitForPendingActions(session, 1);

    await control("hold-next-apply", { label });
    const first = ws.approveAction(action.id);
    try {
      await waitFor("the first apply to be held", async () => await applyAttempts(label) === 1 || null);
      await expect(() => ws.approveAction(action.id)).rejects.toThrow(`Action is not pending: ${action.id}`);
    } finally {
      await control("release-apply", { label });
      await Promise.allSettled([first]);
    }
    await first;

    expect(await applyAttempts(label)).toBe(1);
    expect(await actionState(label)).toEqual({ pending: [], value: 23, applyCount: 1 });
    expect(await actionStatus(session, action.id)).toMatchObject(decidedBy(session, "approved"));
  });
});

// The drain is a decision like any other, and nothing on the wire says it has started: until its
// apply returns, the action still reads as pending to every client.
it.concurrent("an action the drain is applying refuses a manual decision", async () => {
  await using session = await openSession(models.script([{ text: "Ready." }]), "agentdrainrace");
  const label = labelOf(session);
  await session.runTurn("Get ready.");

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    using connection = await ws.newGatekeeper(session.connectedAccount(TEST_VENDOR_ID).id,
        "https://gadgets-test.example/things/drain-race");
    if (!connection) throw new Error("Failed to create the test connection");
    using testSession = await connection.openSession() as RpcStub<TestSession>;

    await control("hold-next-apply", { label });
    const write = testSession.writeValue(31, { autoApprovable: true });
    let actionId: number | undefined;
    try {
      await waitFor("the drain's apply to be held", async () => await applyAttempts(label) === 1 || null);
      const [action] = await waitForPendingActions(session, 1);
      actionId = action.id;
      // Approving it again would reach the gatekeeper a second time. Rejecting it would be recorded
      // as rejected and then overwritten as approved when the apply returns.
      await expect(() => ws.approveAction(action.id)).rejects.toThrow(`Action is not pending: ${action.id}`);
      await expect(() => ws.rejectAction(action.id)).rejects.toThrow(`Action is not pending: ${action.id}`);
    } finally {
      await control("release-apply", { label });
      await Promise.allSettled([write]);
    }
    await write;

    await waitFor("the drain's apply to land", async () =>
      await actionState(label).then(state => state.applyCount === 1) || null);
    expect(await applyAttempts(label)).toBe(1);
    expect(await actionState(label)).toEqual({ pending: [], value: 31, applyCount: 1 });
    expect(await actionStatus(session, actionId!)).toMatchObject(decidedBy(session, "approved"));
  });
});

it.concurrent("approving after a workspace restart applies and resumes once", async () => {
  const model = models.script([writeValues(11), { text: "The restarted approval is applied." }]);
  await using session = await openSession(model, "agentrestart");
  const label = labelOf(session);

  await session.runTurn("Set the test value to 11.");
  const [action] = await waitForPendingActions(session, 1);
  const held = { pending: [{ id: 1, value: 11 }], applyCount: 0 };
  expect(await actionState(label)).toEqual(held);
  expect(model.requests).toHaveLength(1);

  await withOwnerWorkspace(harness.url, session.username, ws => restartWorkspace(harness.url, ws));
  await waitFor("the restart to drop the session", async () => session.connectionDrops > 0 || null);

  expect((await session.listActions({ filter: "pending" })).entries.map(e => e.id))
      .toEqual([action.id]);
  expect(await actionState(label)).toEqual(held);
  expect(model.requests).toHaveLength(1);

  const resumed = await session.approveActionsAndWait([action.id]);
  expect(resumed.outcome).toEqual({ status: "completed" });
  expect(await actionState(label)).toEqual({ pending: [], value: 11, applyCount: 1 });
  expect(await actionStatus(session, action.id)).toMatchObject(decidedBy(session, "approved"));
  expect(model.requests).toHaveLength(2);
  expect(model.remainingSteps()).toBe(0);
  expect(agentSaid(resumed.history, "The restarted approval is applied.")).toBe(1);
});

it.concurrent("a turn interrupted by a workspace restart resumes and completes", async () => {
  const model = models.script([
    {
      toolCall: {
        id: "compute",
        name: "executeCode",
        arguments: { code: "export default async function() { return 6 * 7; }" },
      },
    },
    { pending: true },
    { text: "The answer is 42." },
  ]);
  await using session = await openSession(model, "agentrecovery");

  const turning = session.runTurn("What is 6 times 7?");
  await waitFor("the pending model request", async () => model.requests.length === 2 || null);
  const before = await withOwnerWorkspace(harness.url, session.username, async ws => {
    const generation = await streamGeneration(ws);
    await restartWorkspace(harness.url, ws);
    return generation;
  });

  expect((await turning).outcome).toEqual({ status: "completed" });
  expect(model.requests).toHaveLength(3);
  expect(model.remainingSteps()).toBe(0);
  expect(model.requests[2]).toEqual(model.requests[1]);
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    await expectIdle(ws);
    expect(await streamGeneration(ws)).not.toBe(before);
  });
});
