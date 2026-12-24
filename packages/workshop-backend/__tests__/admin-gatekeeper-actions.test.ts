// The admin connection's actions (admin-gatekeeper-actions.ts): the action set over a journal and
// a recording host, what each card says, which a rule may approve, and what applying one does and
// fails as; then the facet, made by a real Overseer as newAdminGatekeeper() makes it,
// queuing them through its sessions and applying them on the real AdminApiImpl.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env, RpcStub, RpcTarget } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { ActionJournal, type TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import {
  ADMIN_ACCESS_ERROR_CODES, FEEDBACK_REPORT_ERROR_CODES, createAdminAccessError,
  createFeedbackReportError, getFeedbackReportErrorCode,
} from "@gadgets/workshop-shared/api";
import type { ActionDescription, ApplyActionsResult } from "@gadgets/workshop-shared/gatekeeper";
import {
  ADMIN_ACTIONS, type ActionAdminApi, type AdminActions, TERMINAL_REFUSALS,
} from "../src/admin-gatekeeper-actions.js";
import { AdminApiImpl } from "../src/admin-settings.js";
import { ADMIN_CONFIG_KEY } from "../src/storage-schema/blueprints-kv.js";
import type { OverseerDurableObject } from "../src/overseer.js";
// Load the whole backend (the pool's `main`) up front, so its slow load does not count against the
// first test's timeout.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

/** The pool's one deployment admin (ADMINS in vitest.config.ts). */
const ADMIN = "deployment-admin@example.test";
const NOT_ADMIN = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin).message;
const CONNECTION_OFF = "The admin connection is turned off for this deployment.";

// The admin config's mirror, which the facets read (readAdminConfig()); a test turns the connection
// off through it. The pool binds no BLUEPRINTS namespace of its own.
let adminConfig: object = {};
const BLUEPRINTS = {
  get: async (key: string) => key === ADMIN_CONFIG_KEY ? JSON.stringify(adminConfig) : null,
};
const OFF = {disabledGatekeepers: ["deployment-admin"]};
let admins: unknown;
const vars = env as unknown as Record<string, unknown>;
beforeAll(() => {
  vars.BLUEPRINTS = BLUEPRINTS;
  vars.ADMIN_WORKSPACE_WRITES = "on";
  admins = vars.ADMINS;
});
afterEach(() => {
  adminConfig = {};
  vars.ADMINS = admins;
  vars.ADMIN_WORKSPACE_WRITES = "on";
  vi.restoreAllMocks();
});
afterAll(() => {
  delete vars.BLUEPRINTS;
  delete vars.ADMIN_WORKSPACE_WRITES;
});

/** The workspace an action names, never the one holding the connection. */
const TARGET = "a".repeat(64);
const REASON = "Its agent loops on one tool call.";

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  return new Error("did not reject");
}

// ---------------------------------------------------------------------------------------------
// The action set

/** What a host's Admin API was asked, and what it answers each call with. */
type Host = {
  calls: {name: string, args: unknown[], state?: string}[];
  // When the action each Admin API was opened for was asked for.
  opened: unknown[];
  refuseOpen?: Error;
  failWith?: unknown;
};

/** The branch a chat's session submits under, and the Workshop applies through. */
const VIEW = {branch: "chat-1"};

/**
 * ADMIN_ACTIONS bound to a journal over a Durable Object's own storage and a host whose Admin API
 * records each call, with the state of the action it was made for (the one the list has claimed).
 * Submissions go through a session on VIEW to a queue that records them; `apply` applies a list as the Workshop
 * does (Gatekeeper.applyActions()).
 */
function withActions(body: (world: {
  submit<K extends keyof AdminActions>(kind: K, payload: AdminActions[K]): Promise<number>,
  apply(...ids: number[]): Promise<ApplyActionsResult>, state(id: number): string | undefined,
  submitted: {id: number, description: ActionDescription}[], host: Host,
  bound: ReturnType<typeof ADMIN_ACTIONS.bind>,
}) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`admin-actions-${crypto.randomUUID()}`);
  return runInDurableObject(stub, async (_instance, state) => {
    let journal = new ActionJournal<TaggedAction<AdminActions>>(
        state.storage.kv, {namespace: "admin"});
    let host: Host = {calls: [], opened: []};
    let call = (name: string) => async (...args: unknown[]) => {
      let claimed = journal.listOutstanding().filter(({record}) => record.state === "claimed");
      host.calls.push({name, args, state: claimed.length === 1 ? "claimed" : undefined});
      if (host.failWith !== undefined) throw host.failWith;
    };
    let api = Object.fromEntries(ACTION_METHODS.map(name => [name, call(name)])) as unknown as
        ActionAdminApi;
    let bound = ADMIN_ACTIONS.bind(journal, {
      openAdminApi: async askedAt => {
        if (host.refuseOpen) throw host.refuseOpen;
        host.opened.push(askedAt);
        return api;
      },
    });
    let submitted: {id: number, description: ActionDescription}[] = [];
    let queue = {submitAction: async (id: number, description: ActionDescription) => {
      submitted.push({id, description});
    }};
    let session = await bound.session(queue as never, VIEW);
    await body({
      submit: (kind, payload) => session.submit(kind, payload),
      apply: (...ids) => bound.applyList(VIEW, ids),
      state: id => journal.get(id)?.state,
      submitted, host, bound,
    });
  });
}

const WRITE = {workspaceId: TARGET, action: "stopAgent", args: {chatId: 3}, reason: REASON} as const;
const REPORT = "8b1f6c3e-2a4d-4e7b-9c1a-5f0e3d2b7a61";
const REPLY = "Which browser are you using?";

/** The Admin API's methods the actions call. */
const ACTION_METHODS = [
  "writeWorkspace", "addFeedbackReportEntry", "setFeedbackReportStatus",
  "claimFeedbackReport", "releaseFeedbackReport",
] as const;

describe("the action set", () => {
  it("describes a write, awaiting its decision, never by a rule",
      () => withActions(async ({submit, submitted, bound}) => {
    await submit("workspaceWriteRequest", WRITE);

    expect(submitted.map(({description}) => description)).toEqual([
      expect.objectContaining({
        title: `Stop an agent in workspace ${TARGET}`,
        actionKind: {tag: "workspace-write-request",
                     label: "Write to a workspace as a deployment admin"},
        autoApprovable: false, awaitDecision: true, implementsRevert: false,
        fields: [
          {label: "Workspace", kind: "inline", value: TARGET},
          {label: "Action", kind: "inline", value: "stopAgent"},
          {label: "Arguments", kind: "json", value: JSON.stringify({chatId: 3}, null, 2)},
          {label: "Reason", kind: "text", value: REASON},
        ],
      }),
    ]);
    expect(bound.autoApprovableKinds().map(kind => kind.tag).toSorted()).toEqual(
        ["feedback-report-assignment", "feedback-report-note", "feedback-report-status"]);
  }));

  it("describes a report's writes from its id and their text, the reply never by a rule",
      () => withActions(async ({submit, submitted}) => {
    await submit("feedbackReportReply", {reportId: REPORT, text: REPLY});
    await submit("feedbackReportNote", {reportId: REPORT, text: "Likely the quota bug."});
    await submit("feedbackReportStatus", {reportId: REPORT, status: "answered"});
    await submit("feedbackReportAssignment", {reportId: REPORT, assignment: "claim"});
    await submit("feedbackReportAssignment", {reportId: REPORT, assignment: "release"});

    expect(submitted.map(({description: {title, autoApprovable, awaitDecision, fields}}) =>
        ({title, autoApprovable, awaitDecision, fields}))).toEqual([
      {title: `Reply to feedback report ${REPORT}`, autoApprovable: false, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT},
                {label: "Text", kind: "text", value: REPLY}]},
      {title: `Add a note to feedback report ${REPORT}`, autoApprovable: true, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT},
                {label: "Text", kind: "text", value: "Likely the quota bug."}]},
      {title: `Set feedback report ${REPORT} to answered`, autoApprovable: true, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT},
                {label: "Status", kind: "inline", value: "answered"}]},
      {title: `Claim feedback report ${REPORT}`, autoApprovable: true, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT}]},
      {title: `Release feedback report ${REPORT}`, autoApprovable: true, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT}]},
    ]);
  }));

  it("says on a card that closes a report that its reporter can then add nothing", () =>
      withActions(async ({submit, submitted}) => {
    await submit("feedbackReportStatus", {reportId: REPORT, status: "closed"});
    await submit("feedbackReportStatus", {reportId: REPORT, status: "answered"});
    let [closing, answering] = submitted.map(({description}) => description.description);
    expect(closing).toContain("A closed report takes no more replies or images from its reporter.");
    expect(answering).not.toContain("closed report");
  }));

  it("makes each report write's one call, claimed first", () =>
      withActions(async ({submit, apply, host}) => {
    for (let id of [
      await submit("feedbackReportReply", {reportId: REPORT, text: REPLY}),
      await submit("feedbackReportNote", {reportId: REPORT, text: "A note."}),
      await submit("feedbackReportStatus", {reportId: REPORT, status: "closed"}),
      await submit("feedbackReportAssignment", {reportId: REPORT, assignment: "claim"}),
      await submit("feedbackReportAssignment", {reportId: REPORT, assignment: "release"}),
    ]) expect(await apply(id)).toEqual({applied: [id]});

    expect(host.calls).toEqual([
      {name: "addFeedbackReportEntry", args: [REPORT, REPLY, "public"], state: "claimed"},
      {name: "addFeedbackReportEntry", args: [REPORT, "A note.", "admins"], state: "claimed"},
      {name: "setFeedbackReportStatus", args: [REPORT, "closed"], state: "claimed"},
      {name: "claimFeedbackReport", args: [REPORT], state: "claimed"},
      {name: "releaseFeedbackReport", args: [REPORT], state: "claimed"},
    ]);
  }));

  it("makes an approved action's one call, claimed first, and never again", () =>
      withActions(async ({submit, apply, state, host}) => {
    let write = await submit("workspaceWriteRequest", WRITE);
    expect(await apply(write)).toEqual({applied: [write]});
    expect((await apply(write)).failed).toBeUndefined();

    expect(host.calls).toEqual([
      {name: "writeWorkspace", args: [TARGET, "stopAgent", {chatId: 3}, REASON], state: "claimed"},
    ]);
    expect(state(write)).toBeUndefined();
  }));

  // A write names what it acts on by an id, which a rollback of its workspace may give to
  // something else while it waits: the workspace is told when it was asked for.
  it("opens the Admin API for a write with when the write was asked for", () =>
      withActions(async ({submit, apply, host}) => {
    let write = await submit("workspaceWriteRequest", {...WRITE, askedAt: 1_800_000_000_000});
    // One queued before writes said when.
    let earlier = await submit("workspaceWriteRequest", WRITE);
    let reply = await submit("feedbackReportReply", {reportId: REPORT, text: REPLY});

    expect(await apply(write, earlier, reply)).toEqual({applied: [write, earlier, reply]});

    expect(host.opened).toEqual([1_800_000_000_000, undefined, undefined]);
  }));

  it("leaves an action pending, calling nothing, while the Admin API does not open, and says it " +
      "can be retried", () => withActions(async ({submit, apply, state, host}) => {
    let id = await submit("workspaceWriteRequest", WRITE);
    host.refuseOpen = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    expect(await apply(id)).toEqual(
        {applied: [], failed: {action: id, message: NOT_ADMIN, retryable: true}});
    host.refuseOpen = new Error(CONNECTION_OFF);
    expect(await apply(id)).toEqual(
        {applied: [], failed: {action: id, message: CONNECTION_OFF, retryable: true}});
    expect(state(id)).toBe("pending");
    expect(host.calls).toEqual([]);

    host.refuseOpen = undefined;
    expect(await apply(id)).toEqual({applied: [id]});
    expect(host.calls).toHaveLength(1);
  }));

  it("leaves an action pending when the Admin API finds the owner no deployment admin, and says " +
      "it can be retried", () => withActions(async ({submit, apply, state, host}) => {
    let id = await submit("workspaceWriteRequest", WRITE);
    host.failWith = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    expect(await apply(id)).toEqual(
        {applied: [], failed: {action: id, message: NOT_ADMIN, retryable: true}});
    expect(state(id)).toBe("pending");
  }));

  // Refused before anything was written, and for a reason that passes: the owner's account
  // could not say when the workspace was rolled back.
  it("leaves an action pending when its workspace cannot tell yet whether it was rolled back",
      () => withActions(async ({submit, apply, state, host}) => {
    let id = await submit("workspaceWriteRequest", WRITE);
    host.failWith = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.rollbackUnknown);
    expect(await apply(id)).toMatchObject(
        {applied: [], failed: {action: id, retryable: true}});
    expect(state(id)).toBe("pending");

    host.failWith = undefined;
    expect(await apply(id)).toEqual({applied: [id]});
  }));

  it("counts as final the refusals the Admin API makes before it writes anything", () => {
    expect([...TERMINAL_REFUSALS].toSorted()).toEqual([
      ADMIN_ACCESS_ERROR_CODES.writesOff, ADMIN_ACCESS_ERROR_CODES.workspaceNotFound,
      ADMIN_ACCESS_ERROR_CODES.superAdminRequired, ADMIN_ACCESS_ERROR_CODES.rolledBackSince,
      FEEDBACK_REPORT_ERROR_CODES.off, FEEDBACK_REPORT_ERROR_CODES.notFound,
      FEEDBACK_REPORT_ERROR_CODES.threadFull, FEEDBACK_REPORT_ERROR_CODES.assigned,
    ].toSorted());
  });

  it.each([...TERMINAL_REFUSALS])("fails an action for good on the refusal %s, as not retryable",
      code => withActions(async ({submit, apply, state, host}) => {
    let id = await submit("workspaceWriteRequest", WRITE);
    host.failWith = code.startsWith("FEEDBACK_REPORT_") ? createFeedbackReportError(code as never)
        : createAdminAccessError(code as never);
    let failed = {action: id, retryable: false, message: `${(host.failWith as Error).message} ` +
        "This action will not run again: reject it, and ask for a new one once nothing refuses it."};
    expect(await apply(id)).toEqual({applied: [], failed});
    expect(state(id)).toBe("failed");
    expect(await apply(id)).toEqual({applied: [], failed});
    expect(host.calls).toHaveLength(1);
  }));

  it("stops at the first action that fails, leaving every later one pending", () =>
      withActions(async ({submit, apply, state, host}) => {
    let first = await submit("workspaceWriteRequest", WRITE);
    let second = await submit("workspaceWriteRequest",
        {...WRITE, action: "restartWorkspace", args: {}});
    host.failWith = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);
    let result = await apply(first, second);
    expect(result.applied).toEqual([]);
    expect(result.failed).toMatchObject({action: first, retryable: false});
    expect(state(second)).toBe("pending");
    expect(host.calls).toHaveLength(1);
  }));

  it.each([
    ["an error with no code", new Error("The connection was lost.")],
    ["a code the list does not hold",
      createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.contentOff)],
  ])("never makes again a call that failed with %s: it may have been done", (_case, failure) =>
      withActions(async ({submit, apply, state, host}) => {
    let id = await submit("workspaceWriteRequest", WRITE);
    host.failWith = failure;
    let failed = {action: id, retryable: false, outcomeUnknown: true,
                  message: expect.stringContaining("Check the target workspace or chat")};
    expect(await apply(id)).toEqual({applied: [], failed});
    expect(state(id)).toBe("failed");
    expect(await apply(id)).toEqual({applied: [], failed});
    expect(host.calls).toHaveLength(1);
  }));
});

// ---------------------------------------------------------------------------------------------
// Through the facet

/** The approval queue a session submits to and observes through. */
class Queue extends RpcTarget {
  submitted: {id: number, description: ActionDescription}[] = [];
  observations = 0;

  async submitAction(id: number, description: ActionDescription): Promise<void> {
    this.submitted.push({id, description});
  }

  async authorizeObservation(): Promise<void> {
    this.observations++;
  }

  [Symbol.dispose](): void {}
}

// A workspace whose owner is ADMIN, holding the admin connection made as newAdminGatekeeper()
// makes it; `fn` gets its facet and the workspace's id.
async function withFacet(fn: (facet: any, workspaceId: string) => Promise<void>) {
  let stub = env.TEST_OVERSEER.getByName(`admin-actions-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject, state) => {
    let impl = (instance as unknown as {impl: any}).impl;
    impl.scheduleAccessRestart = async () => {};
    let workspaceId = state.id.toString();
    let connection = await impl.addGatekeeper(
        impl.ctx.exports.AdminGatekeeper({props: {userId: ADMIN, workspaceId}}), {type: "admin"});
    await fn(await impl.getGatekeeperFacet(await connection.getId()), workspaceId);
  });
}

/** Spies on the Admin API's methods the actions call, recording the `via` each was made with,
 * and when the action it was opened for was asked for. */
function spyOnAdminApi() {
  let calls: {name: string, via: unknown, askedAt?: unknown, args: unknown[]}[] = [];
  for (let name of ACTION_METHODS) {
    vi.spyOn(AdminApiImpl.prototype, name).mockImplementation(async function (
        this: AdminApiImpl, ...args: unknown[]) {
      let {via, askedAt} = this as unknown as {via: unknown, askedAt?: unknown};
      calls.push({name, via, ...askedAt !== undefined && {askedAt}, args});
      return undefined as never;
    });
  }
  return calls;
}

describe("through the facet", () => {
  it("queues a write, checked first, reading nothing", () =>
      withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    await session.writeWorkspace(TARGET, "stopAgent", {chatId: 3}, `  ${REASON}  `);

    expect(queue.submitted.map(({description}) => description.title)).toEqual([
      `Stop an agent in workspace ${TARGET}`,
    ]);
    expect(queue.submitted[0]!.description.fields?.at(-1)).toEqual(
        {label: "Reason", kind: "text", value: REASON});
    expect(queue.observations).toBe(0);
    expect(calls).toEqual([]);
  }));

  it("refuses, queuing nothing, what the Admin API would refuse, and its own workspace", () =>
      withFacet(async (facet, workspaceId) => {
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    for (let refused of [
      session.writeWorkspace(TARGET, "stopAgent", {chatId: 3}, "   "),
      session.writeWorkspace(TARGET, "stopAgent", {}, REASON),
      session.writeWorkspace(TARGET, "restartWorkspace", {chatId: 3}, REASON),
      session.writeWorkspace(workspaceId, "restartWorkspace", {}, REASON),
      session.writeWorkspace(workspaceId.toUpperCase(), "restartWorkspace", {}, REASON),
      session.writeWorkspace("Roadmap", "restartWorkspace", {}, REASON),
      // A rollback is a super admin's own: whoever approved it here need not be one.
      session.writeWorkspace(TARGET, "rollbackWorkspace", {to: "2026-01-31T12:00:00Z"}, REASON),
    ]) {
      expect(await rejection(refused)).toBeInstanceOf(TypeError);
    }
    expect((await rejection(session.writeWorkspace(
        TARGET, "rollbackWorkspace", {to: "2026-01-31T12:00:00Z"}, REASON))).message)
        .toBe("A rollback cannot be asked for, or undone, through the admin connection.");
    expect((await rejection(session.writeWorkspace(TARGET, "undoRollback", {}, REASON))).message)
        .toBe("A rollback cannot be asked for, or undone, through the admin connection.");
    expect((await rejection(session.writeWorkspace(workspaceId, "restartWorkspace", {}, REASON)))
        .message).toBe("The admin connection cannot write to the workspace that holds it.");
    expect(queue.submitted).toEqual([]);
  }));

  it("queues nothing while the owner is no deployment admin or the connection is off", () =>
      withFacet(async facet => {
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    vars.ADMINS = [];
    expect((await rejection(session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON)))
        .message).toBe(NOT_ADMIN);
    vars.ADMINS = admins;
    adminConfig = OFF;
    expect((await rejection(session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON)))
        .message).toBe(CONNECTION_OFF);
    expect(queue.submitted).toEqual([]);
  }));

  it("queues no write while ADMIN_WORKSPACE_WRITES is off", () => withFacet(async facet => {
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    vars.ADMIN_WORKSPACE_WRITES = "off";
    expect((await rejection(session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON)))
        .message).toBe(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.writesOff).message);
    expect(queue.submitted).toEqual([]);
  }));

  it("makes an approved action on the Admin API as the owner, through the connection", () =>
      withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    let before = Date.now();
    await session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON);
    let asked = Date.now();
    let [write] = queue.submitted.map(({id}) => id);

    expect(await facet.applyActions(VIEW, [write])).toEqual({applied: [write]});
    // Saying when the write was asked for, which is when it was queued.
    expect(calls).toEqual([{name: "writeWorkspace", via: "gatekeeper",
        askedAt: expect.any(Number), args: [TARGET, "restartWorkspace", {}, REASON]}]);
    expect(calls[0]!.askedAt).toBeGreaterThanOrEqual(before);
    expect(calls[0]!.askedAt).toBeLessThanOrEqual(asked);
    expect((await rejection(facet.revertAction(write))).message)
        .toBe("An action made through the admin connection can't be undone.");
  }));

  it("leaves an approved action pending while the owner is no admin or the connection is off",
      () => withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    await session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON);
    let [id] = queue.submitted.map(({id}) => id);

    vars.ADMINS = [];
    expect((await facet.applyActions(VIEW, [id])).failed)
        .toEqual({action: id, message: NOT_ADMIN, retryable: true});
    vars.ADMINS = admins;
    adminConfig = OFF;
    expect((await facet.applyActions(VIEW, [id])).failed)
        .toEqual({action: id, message: CONNECTION_OFF, retryable: true});
    expect(calls).toEqual([]);

    adminConfig = {};
    expect(await facet.applyActions(VIEW, [id])).toEqual({applied: [id]});
    expect(calls).toHaveLength(1);
  }));

  it.each([
    ["a write the Admin API refuses for good", "writeWorkspace",
      createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound),
      {retryable: false, message: expect.stringContaining("This action will not run again")}],
    ["a reply to a report that is gone", "addFeedbackReportEntry",
      createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.notFound),
      {retryable: false, message: expect.stringContaining("This action will not run again")}],
    ["a write whose outcome was lost", "writeWorkspace", new Error("The connection was lost."),
      {retryable: false, outcomeUnknown: true}],
  ] as const)("reports %s as final, so that it can only be rejected",
      (_case, method, failure, failed) => withFacet(async facet => {
    vi.spyOn(AdminApiImpl.prototype, method).mockRejectedValue(failure);
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    await (method === "writeWorkspace"
      ? session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON)
      : session.addFeedbackReportEntry(REPORT, REPLY, "public"));
    let [id] = queue.submitted.map(({id}) => id);

    let result = await facet.applyActions(VIEW, [id]);
    expect(result.applied).toEqual([]);
    expect(result.failed).toEqual({action: id, message: expect.any(String), ...failed});
  }));

  it("withdraws a rejected action, which then never applies, and restarts nothing", () =>
      withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    await session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON);
    await session.writeWorkspace(TARGET, "stopAgent", {chatId: 3}, REASON);
    let [id, later] = queue.submitted.map(({id}) => id);

    // A session simulates no pending action, so the one queued after it was built on nothing.
    expect(await facet.rejectAction(id)).toEqual({restart: false, rejected: []});
    expect(await facet.applyActions(VIEW, [id])).toEqual({applied: []});
    expect(calls).toEqual([]);
    expect(await facet.applyActions(VIEW, [later])).toEqual({applied: [later]});
  }));
});

it("finishes a claim another admin's hold makes moot, so that it holds back no later action",
    () => withActions(async ({submit, apply, state, host}) => {
  let id = await submit("feedbackReportAssignment", {reportId: REPORT, assignment: "claim"});
  host.failWith = createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.assigned);
  expect(await apply(id)).toEqual({applied: [id]});
  expect(state(id)).toBeUndefined();
  expect(host.calls).toHaveLength(1);

  // Any other refusal of it still fails it.
  let other = await submit("feedbackReportAssignment", {reportId: REPORT, assignment: "release"});
  host.failWith = createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.notFound);
  expect((await apply(other)).failed).toMatchObject({action: other, retryable: false});
}));

it("tells the approver of a report write whose outcome is unknown to read the report's thread",
    () => withActions(async ({submit, apply, host}) => {
  let id = await submit("feedbackReportReply", {reportId: REPORT, text: REPLY});
  host.failWith = new Error("The connection was lost.");
  expect((await apply(id)).failed).toEqual({action: id, retryable: false, outcomeUnknown: true,
    message: expect.stringContaining("Read the feedback report's thread")});
}));

describe("a feedback report through the facet", () => {
  it("queues a report's writes, checked first, reading nothing, and applies them as the owner",
      () => withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    for (let refused of [
      session.addFeedbackReportEntry(REPORT, "   ", "public"),
      session.addFeedbackReportEntry(REPORT, "x".repeat(2001), "admins"),
      session.addFeedbackReportEntry(REPORT, REPLY, "everyone"),
      session.setFeedbackReportStatus(REPORT, "done"),
      // A report is named by its id as the store mints it.
      session.setFeedbackReportStatus("", "answered"),
      session.claimFeedbackReport("report-1"),
      session.releaseFeedbackReport("x".repeat(10_000)),
      session.addFeedbackReportEntry(`${REPORT}/..`, REPLY, "admins"),
      // Lowercase, as the store looks it up: another spelling would be refused only once approved.
      session.setFeedbackReportStatus(REPORT.toUpperCase(), "answered"),
    ]) {
      expect(await rejection(refused)).toBeInstanceOf(TypeError);
    }
    await session.addFeedbackReportEntry(REPORT, `  ${REPLY}  `, "public");
    await session.setFeedbackReportStatus(REPORT, "answered");
    await session.claimFeedbackReport(REPORT);
    expect(queue.submitted.map(({description}) => description.title)).toEqual([
      `Reply to feedback report ${REPORT}`, `Set feedback report ${REPORT} to answered`,
      `Claim feedback report ${REPORT}`,
    ]);
    expect(queue.observations).toBe(0);
    expect(calls).toEqual([]);

    let ids = queue.submitted.map(({id}) => id);
    expect(await facet.applyActions(VIEW, ids)).toEqual({applied: ids});
    expect(calls).toEqual([
      {name: "addFeedbackReportEntry", via: "gatekeeper", args: [REPORT, REPLY, "public"]},
      {name: "setFeedbackReportStatus", via: "gatekeeper", args: [REPORT, "answered"]},
      {name: "claimFeedbackReport", via: "gatekeeper", args: [REPORT]},
    ]);
  }));

  it("refuses each report write `off` while the deployment takes no feedback reports, queuing " +
      "nothing", () => withFacet(async facet => {
    // The facet runs with the Worker's own environment.
    let vars = env as unknown as Record<string, unknown>;
    let before = vars.FEEDBACK_REPORTS;
    vars.FEEDBACK_REPORTS = "off";
    try {
      let calls = spyOnAdminApi();
      let queue = new Queue();
      using session = await facet.startSession(new RpcStub(queue), VIEW);
      for (let refused of [
        session.addFeedbackReportEntry(REPORT, REPLY, "public"),
        session.addFeedbackReportEntry(REPORT, REPLY, "admins"),
        session.setFeedbackReportStatus(REPORT, "answered"),
        session.claimFeedbackReport(REPORT),
        session.releaseFeedbackReport(REPORT),
      ]) {
        expect(getFeedbackReportErrorCode(await rejection(refused))).toBe(FEEDBACK_REPORT_ERROR_CODES.off);
      }
      expect(queue.submitted).toEqual([]);
      expect(calls).toEqual([]);
    } finally {
      vars.FEEDBACK_REPORTS = before;
    }
  }));

  it("observes each report read as restricted data before it answers", () =>
      withFacet(async facet => {
    let report = {id: REPORT, entries: []};
    vi.spyOn(AdminApiImpl.prototype, "getFeedbackReport").mockResolvedValue(report as never);
    vi.spyOn(AdminApiImpl.prototype, "whoami").mockResolvedValue({id: ADMIN, name: "Ada"});
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue), VIEW);
    expect(await session.getFeedbackReport(REPORT)).toEqual(report);
    expect(await session.whoami()).toEqual({id: ADMIN, name: "Ada"});
    expect(queue.observations).toBe(2);
  }));
});
