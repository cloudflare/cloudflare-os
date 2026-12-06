// The admin connection's actions (admin-gatekeeper-actions.ts): the action set over a journal and
// a recording host, what each card says, which a rule may approve, and what applying one does and
// fails as; then the facet, made by a real Overseer as newAdminGatekeeper() makes it,
// queuing them through its sessions and applying them on the real AdminApiImpl.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env, RpcStub, RpcTarget } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  ActionApplyError, ActionJournal, ActionOutcomeUnknownError, type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import {
  ADMIN_ACCESS_ERROR_CODES, ADMIN_GRANT_ERROR_CODES, ISSUE_REPORT_ERROR_CODES,
  createAdminAccessError, createAdminGrantError, createIssueReportError, getIssueReportErrorCode,
} from "@gadgets/workshop-shared/api";
import type { ActionDescription } from "@gadgets/workshop-shared/gatekeeper";
import {
  ADMIN_ACTIONS, type ActionAdminApi, type AdminActions, TERMINAL_REFUSALS,
} from "../src/admin-gatekeeper-actions.js";
import { AdminApiImpl, AdminSettings } from "../src/admin-settings.js";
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
  vars.ADMIN_WORKSPACE_ACCESS_MAX = "content";
  admins = vars.ADMINS;
});
afterEach(() => {
  adminConfig = {};
  committedAccess = "content";
  vars.ADMINS = admins;
  vars.ADMIN_WORKSPACE_WRITES = "on";
  vars.ADMIN_WORKSPACE_ACCESS_MAX = "content";
  vi.restoreAllMocks();
});
// The level the committed config chose, which a content request is checked against before it is
// queued.
let committedAccess = "content";
beforeEach(() => {
  let committed = AdminSettings.prototype.committedAdminConfig;
  vi.spyOn(AdminSettings.prototype, "committedAdminConfig").mockImplementation(
      async function (this: AdminSettings) {
        return {...await committed.call(this), adminWorkspaceAccess: committedAccess as never};
      });
});
afterAll(() => {
  delete vars.BLUEPRINTS;
  delete vars.ADMIN_WORKSPACE_WRITES;
  delete vars.ADMIN_WORKSPACE_ACCESS_MAX;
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
  refuseOpen?: Error;
  failWith?: unknown;
};

/**
 * ADMIN_ACTIONS bound to a journal over a Durable Object's own storage and a host whose Admin API
 * records each call, with the journal state the action had while it was made. Submissions go to a
 * queue that records them.
 */
function withActions(body: (world: {
  submit<K extends keyof AdminActions>(kind: K, payload: AdminActions[K]): Promise<number>,
  apply(id: number): Promise<void>, state(id: number): string | undefined,
  submitted: {id: number, description: ActionDescription}[], host: Host,
  bound: ReturnType<typeof ADMIN_ACTIONS.bind>,
}) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`admin-actions-${crypto.randomUUID()}`);
  return runInDurableObject(stub, async (_instance, state) => {
    let journal = new ActionJournal<TaggedAction<AdminActions>>(
        state.storage.kv, {namespace: "admin"});
    let host: Host = {calls: []};
    // The action being applied, whose journal state each call records.
    let applying = 0;
    let call = (name: string) => async (...args: unknown[]) => {
      host.calls.push({name, args, state: journal.get(applying)?.state});
      if (host.failWith !== undefined) throw host.failWith;
    };
    let api = Object.fromEntries(ACTION_METHODS.map(name => [name, call(name)])) as unknown as
        ActionAdminApi;
    let bound = ADMIN_ACTIONS.bind(journal, {
      openAdminApi: async () => {
        if (host.refuseOpen) throw host.refuseOpen;
        return api;
      },
    });
    let submitted: {id: number, description: ActionDescription}[] = [];
    let queue = {submitAction: async (id: number, description: ActionDescription) => {
      submitted.push({id, description});
    }};
    await body({
      submit: (kind, payload) => bound.submit(queue as never, kind, payload),
      apply: id => {
        applying = id;
        return bound.apply(id);
      },
      state: id => journal.get(id)?.state,
      submitted, host, bound,
    });
  });
}

const WRITE = {workspaceId: TARGET, action: "stopAgent", args: {chatId: 3}, reason: REASON} as const;
const REQUEST = {workspaceId: TARGET, reason: REASON};
const REPORT = "8b1f6c3e-2a4d-4e7b-9c1a-5f0e3d2b7a61";
const REPLY = "Which browser are you using?";

/** The Admin API's methods the actions call. */
const ACTION_METHODS = [
  "writeWorkspace", "requestContentAccess", "addIssueReportEntry", "setIssueReportStatus",
  "claimIssueReport", "releaseIssueReport",
] as const;

describe("the action set", () => {
  it("describes a write and a content request, each awaiting its decision, never by a rule",
      () => withActions(async ({submit, submitted, bound}) => {
    await submit("workspaceWriteRequest", WRITE);
    await submit("contentAccessRequest", REQUEST);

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
      expect.objectContaining({
        title: `Ask for access to the content of workspace ${TARGET}`,
        actionKind: {tag: "content-access-request",
                     label: "Ask the deployment's admins for access to a workspace's content"},
        autoApprovable: false, awaitDecision: true, implementsRevert: false,
        fields: [
          {label: "Workspace", kind: "inline", value: TARGET},
          {label: "Reason", kind: "text", value: REASON},
        ],
      }),
    ]);
    expect(bound.autoApprovableKinds().map(kind => kind.tag).toSorted()).toEqual(
        ["issue-report-assignment", "issue-report-note", "issue-report-status"]);
  }));

  it("describes a report's writes from its id and their text, the reply never by a rule",
      () => withActions(async ({submit, submitted}) => {
    await submit("issueReportReply", {reportId: REPORT, text: REPLY});
    await submit("issueReportNote", {reportId: REPORT, text: "Likely the quota bug."});
    await submit("issueReportStatus", {reportId: REPORT, status: "answered"});
    await submit("issueReportAssignment", {reportId: REPORT, assignment: "claim"});
    await submit("issueReportAssignment", {reportId: REPORT, assignment: "release"});

    expect(submitted.map(({description: {title, autoApprovable, awaitDecision, fields}}) =>
        ({title, autoApprovable, awaitDecision, fields}))).toEqual([
      {title: `Reply to issue report ${REPORT}`, autoApprovable: false, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT},
                {label: "Text", kind: "text", value: REPLY}]},
      {title: `Add a note to issue report ${REPORT}`, autoApprovable: true, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT},
                {label: "Text", kind: "text", value: "Likely the quota bug."}]},
      {title: `Set issue report ${REPORT} to answered`, autoApprovable: true, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT},
                {label: "Status", kind: "inline", value: "answered"}]},
      {title: `Claim issue report ${REPORT}`, autoApprovable: true, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT}]},
      {title: `Release issue report ${REPORT}`, autoApprovable: true, awaitDecision: true,
       fields: [{label: "Report", kind: "inline", value: REPORT}]},
    ]);
  }));

  it("says on a card that closes a report that its reporter can then add nothing", () =>
      withActions(async ({submit, submitted}) => {
    await submit("issueReportStatus", {reportId: REPORT, status: "closed"});
    await submit("issueReportStatus", {reportId: REPORT, status: "answered"});
    let [closing, answering] = submitted.map(({description}) => description.description);
    expect(closing).toContain("A closed report takes no more replies or images from its reporter.");
    expect(answering).not.toContain("closed report");
  }));

  it("makes each report write's one call, claimed first", () =>
      withActions(async ({submit, apply, host}) => {
    for (let id of [
      await submit("issueReportReply", {reportId: REPORT, text: REPLY}),
      await submit("issueReportNote", {reportId: REPORT, text: "A note."}),
      await submit("issueReportStatus", {reportId: REPORT, status: "closed"}),
      await submit("issueReportAssignment", {reportId: REPORT, assignment: "claim"}),
      await submit("issueReportAssignment", {reportId: REPORT, assignment: "release"}),
    ]) await apply(id);

    expect(host.calls).toEqual([
      {name: "addIssueReportEntry", args: [REPORT, REPLY, "public"], state: "claimed"},
      {name: "addIssueReportEntry", args: [REPORT, "A note.", "admins"], state: "claimed"},
      {name: "setIssueReportStatus", args: [REPORT, "closed"], state: "claimed"},
      {name: "claimIssueReport", args: [REPORT], state: "claimed"},
      {name: "releaseIssueReport", args: [REPORT], state: "claimed"},
    ]);
  }));

  it("makes an approved action's one call, claimed first, and never again", () =>
      withActions(async ({submit, apply, state, host}) => {
    let write = await submit("workspaceWriteRequest", WRITE);
    let request = await submit("contentAccessRequest", REQUEST);
    await apply(write);
    await apply(request);
    await apply(write);

    expect(host.calls).toEqual([
      {name: "writeWorkspace", args: [TARGET, "stopAgent", {chatId: 3}, REASON], state: "claimed"},
      {name: "requestContentAccess", args: [TARGET, REASON], state: "claimed"},
    ]);
    expect([state(write), state(request)]).toEqual([undefined, undefined]);
  }));

  it("leaves an action pending, calling nothing, while the Admin API does not open", () =>
      withActions(async ({submit, apply, state, host}) => {
    let id = await submit("workspaceWriteRequest", WRITE);
    host.refuseOpen = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    expect((await rejection(apply(id))).message).toBe(NOT_ADMIN);
    host.refuseOpen = new Error(CONNECTION_OFF);
    expect((await rejection(apply(id))).message).toBe(CONNECTION_OFF);
    expect(state(id)).toBe("pending");
    expect(host.calls).toEqual([]);

    host.refuseOpen = undefined;
    await apply(id);
    expect(host.calls).toHaveLength(1);
  }));

  it("leaves an action pending when the Admin API finds the owner no deployment admin", () =>
      withActions(async ({submit, apply, state, host}) => {
    let id = await submit("contentAccessRequest", REQUEST);
    host.failWith = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    expect((await rejection(apply(id))).message).toBe(NOT_ADMIN);
    expect(state(id)).toBe("pending");
  }));

  it("counts as final the refusals the Admin API makes before it writes or files anything", () => {
    expect([...TERMINAL_REFUSALS].toSorted()).toEqual([
      ADMIN_ACCESS_ERROR_CODES.writesOff, ADMIN_ACCESS_ERROR_CODES.workspaceNotFound,
      ADMIN_ACCESS_ERROR_CODES.contentOff, ADMIN_GRANT_ERROR_CODES.workspaceUnlisted,
      ADMIN_GRANT_ERROR_CODES.requestPending, ADMIN_GRANT_ERROR_CODES.tooManyRequests,
      ISSUE_REPORT_ERROR_CODES.off, ISSUE_REPORT_ERROR_CODES.notFound,
      ISSUE_REPORT_ERROR_CODES.threadFull, ISSUE_REPORT_ERROR_CODES.assigned,
    ].toSorted());
  });

  it.each([...TERMINAL_REFUSALS])("fails an action for good on the refusal %s", code =>
      withActions(async ({submit, apply, state, host}) => {
    let id = await submit("workspaceWriteRequest", WRITE);
    host.failWith = code.startsWith("ADMIN_GRANT_") ? createAdminGrantError(code as never)
        : code.startsWith("ISSUE_REPORT_") ? createIssueReportError(code as never)
        : createAdminAccessError(code as never);
    let error = await rejection(apply(id));
    expect(error).toBeInstanceOf(ActionApplyError);
    expect(error.message).toBe(`${(host.failWith as Error).message} This action will not run ` +
        "again: reject it, and ask for a new one once nothing refuses it.");
    expect(state(id)).toBe("failed");
    expect((await rejection(apply(id))).message).toBe(error.message);
    expect(host.calls).toHaveLength(1);
  }));

  it.each([
    ["an error with no code", new Error("The connection was lost.")],
    ["a code the list does not hold",
      createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestNotPending)],
  ])("never makes again a call that failed with %s: it may have been done", (_case, failure) =>
      withActions(async ({submit, apply, state, host}) => {
    let id = await submit("contentAccessRequest", REQUEST);
    host.failWith = failure;
    expect(await rejection(apply(id))).toBeInstanceOf(ActionOutcomeUnknownError);
    expect(state(id)).toBe("failed");
    await rejection(apply(id));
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

/** Spies on the Admin API's methods the actions call, recording the `via` each was made with. */
function spyOnAdminApi() {
  let calls: {name: string, via: unknown, args: unknown[]}[] = [];
  for (let name of ACTION_METHODS) {
    vi.spyOn(AdminApiImpl.prototype, name).mockImplementation(async function (
        this: AdminApiImpl, ...args: unknown[]) {
      calls.push({name, via: (this as unknown as {via: unknown}).via, args});
      return undefined as never;
    });
  }
  return calls;
}

describe("through the facet", () => {
  it("queues a write and a content request, checked first, reading nothing", () =>
      withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    await session.writeWorkspace(TARGET, "stopAgent", {chatId: 3}, `  ${REASON}  `);
    await session.requestContentAccess(TARGET, REASON);

    expect(queue.submitted.map(({description}) => description.title)).toEqual([
      `Stop an agent in workspace ${TARGET}`, `Ask for access to the content of workspace ${TARGET}`,
    ]);
    expect(queue.submitted[0]!.description.fields?.at(-1)).toEqual(
        {label: "Reason", kind: "text", value: REASON});
    expect(queue.observations).toBe(0);
    expect(calls).toEqual([]);
  }));

  it("refuses, queuing nothing, what the Admin API would refuse, and its own workspace", () =>
      withFacet(async (facet, workspaceId) => {
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    for (let refused of [
      session.writeWorkspace(TARGET, "stopAgent", {chatId: 3}, "   "),
      session.writeWorkspace(TARGET, "stopAgent", {}, REASON),
      session.writeWorkspace(TARGET, "restartWorkspace", {chatId: 3}, REASON),
      session.writeWorkspace(workspaceId, "restartWorkspace", {}, REASON),
      session.writeWorkspace(workspaceId.toUpperCase(), "restartWorkspace", {}, REASON),
      session.requestContentAccess(TARGET, "x".repeat(501)),
      session.writeWorkspace("Roadmap", "restartWorkspace", {}, REASON),
      session.requestContentAccess(`${TARGET}0`, REASON),
    ]) {
      expect(await rejection(refused)).toBeInstanceOf(TypeError);
    }
    expect((await rejection(session.writeWorkspace(workspaceId, "restartWorkspace", {}, REASON)))
        .message).toBe("The admin connection cannot write to the workspace that holds it.");
    expect(queue.submitted).toEqual([]);
  }));

  it("queues nothing while the owner is no deployment admin or the connection is off", () =>
      withFacet(async facet => {
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    vars.ADMINS = [];
    expect((await rejection(session.requestContentAccess(TARGET, REASON))).message)
        .toBe(NOT_ADMIN);
    vars.ADMINS = admins;
    adminConfig = OFF;
    expect((await rejection(session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON)))
        .message).toBe(CONNECTION_OFF);
    expect(queue.submitted).toEqual([]);
  }));

  it("queues no write while ADMIN_WORKSPACE_WRITES is off, and still a content request", () =>
      withFacet(async facet => {
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    vars.ADMIN_WORKSPACE_WRITES = "off";
    expect((await rejection(session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON)))
        .message).toBe(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.writesOff).message);
    await session.requestContentAccess(TARGET, REASON);
    expect(queue.submitted.map(({description}) => description.title)).toEqual(
        [`Ask for access to the content of workspace ${TARGET}`]);
  }));

  it.each([
    ["the admins chose a lower level", () => { committedAccess = "metadata"; }],
    ["ADMIN_WORKSPACE_ACCESS_MAX caps it lower",
      () => { vars.ADMIN_WORKSPACE_ACCESS_MAX = "metadata"; }],
  ])("queues no content request below content access, where %s, and still a write",
      (_case, lower) => withFacet(async facet => {
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    lower();
    expect((await rejection(session.requestContentAccess(TARGET, REASON))).message)
        .toBe(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.contentOff).message);
    await session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON);
    expect(queue.submitted.map(({description}) => description.title)).toEqual(
        [`Restart workspace ${TARGET}`]);
  }));

  it("makes an approved action on the Admin API as the owner, through the connection", () =>
      withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    await session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON);
    await session.requestContentAccess(TARGET, REASON);
    let [write, request] = queue.submitted.map(({id}) => id);

    await facet.applyAction(write);
    await facet.applyAction(request);
    expect(calls).toEqual([
      {name: "writeWorkspace", via: "gatekeeper", args: [TARGET, "restartWorkspace", {}, REASON]},
      {name: "requestContentAccess", via: "gatekeeper", args: [TARGET, REASON]},
    ]);
    expect((await rejection(facet.revertAction(write))).message)
        .toBe("An action made through the admin connection can't be undone.");
  }));

  it("leaves an approved action pending while the owner is no admin or the connection is off",
      () => withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    await session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON);
    let [id] = queue.submitted.map(({id}) => id);

    vars.ADMINS = [];
    expect((await rejection(facet.applyAction(id))).message).toBe(NOT_ADMIN);
    vars.ADMINS = admins;
    adminConfig = OFF;
    expect((await rejection(facet.applyAction(id))).message).toBe(CONNECTION_OFF);
    expect(calls).toEqual([]);

    adminConfig = {};
    await facet.applyAction(id);
    expect(calls).toHaveLength(1);
  }));

  it("withdraws a rejected action, which then never applies", () => withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    await session.requestContentAccess(TARGET, REASON);
    let [id] = queue.submitted.map(({id}) => id);

    await facet.rejectAction(id);
    await rejection(facet.applyAction(id));
    expect(calls).toEqual([]);
  }));
});

it("finishes a claim another admin's hold makes moot, so that it holds back no later action",
    () => withActions(async ({submit, apply, state, host}) => {
  let id = await submit("issueReportAssignment", {reportId: REPORT, assignment: "claim"});
  host.failWith = createIssueReportError(ISSUE_REPORT_ERROR_CODES.assigned);
  await apply(id);
  expect(state(id)).toBeUndefined();
  expect(host.calls).toHaveLength(1);

  // Any other refusal of it still fails it.
  let other = await submit("issueReportAssignment", {reportId: REPORT, assignment: "release"});
  host.failWith = createIssueReportError(ISSUE_REPORT_ERROR_CODES.notFound);
  expect(await rejection(apply(other))).toBeInstanceOf(ActionApplyError);
}));

it("tells the approver of a report write whose outcome is unknown to read the report's thread",
    () => withActions(async ({submit, apply, host}) => {
  let id = await submit("issueReportReply", {reportId: REPORT, text: REPLY});
  host.failWith = new Error("The connection was lost.");
  let error = await rejection(apply(id));
  expect(error).toBeInstanceOf(ActionOutcomeUnknownError);
  expect(error.message).toContain("Read the issue report's thread");
}));

describe("an issue report through the facet", () => {
  it("queues a report's writes, checked first, reading nothing, and applies them as the owner",
      () => withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    for (let refused of [
      session.addIssueReportEntry(REPORT, "   ", "public"),
      session.addIssueReportEntry(REPORT, "x".repeat(2001), "admins"),
      session.addIssueReportEntry(REPORT, REPLY, "everyone"),
      session.setIssueReportStatus(REPORT, "done"),
      // A report is named by its id as the store mints it.
      session.setIssueReportStatus("", "answered"),
      session.claimIssueReport("report-1"),
      session.releaseIssueReport("x".repeat(10_000)),
      session.addIssueReportEntry(`${REPORT}/..`, REPLY, "admins"),
      // Lowercase, as the store looks it up: another spelling would be refused only once approved.
      session.setIssueReportStatus(REPORT.toUpperCase(), "answered"),
    ]) {
      expect(await rejection(refused)).toBeInstanceOf(TypeError);
    }
    await session.addIssueReportEntry(REPORT, `  ${REPLY}  `, "public");
    await session.setIssueReportStatus(REPORT, "answered");
    await session.claimIssueReport(REPORT);
    expect(queue.submitted.map(({description}) => description.title)).toEqual([
      `Reply to issue report ${REPORT}`, `Set issue report ${REPORT} to answered`,
      `Claim issue report ${REPORT}`,
    ]);
    expect(queue.observations).toBe(0);
    expect(calls).toEqual([]);

    for (let {id} of queue.submitted) await facet.applyAction(id);
    expect(calls).toEqual([
      {name: "addIssueReportEntry", via: "gatekeeper", args: [REPORT, REPLY, "public"]},
      {name: "setIssueReportStatus", via: "gatekeeper", args: [REPORT, "answered"]},
      {name: "claimIssueReport", via: "gatekeeper", args: [REPORT]},
    ]);
  }));

  it("refuses each report write `off` while the deployment takes no issue reports, queuing " +
      "nothing", () => withFacet(async facet => {
    // The facet runs with the Worker's own environment.
    let vars = env as unknown as Record<string, unknown>;
    let before = vars.ISSUE_REPORTS;
    vars.ISSUE_REPORTS = "off";
    try {
      let calls = spyOnAdminApi();
      let queue = new Queue();
      using session = await facet.startSession(new RpcStub(queue));
      for (let refused of [
        session.addIssueReportEntry(REPORT, REPLY, "public"),
        session.addIssueReportEntry(REPORT, REPLY, "admins"),
        session.setIssueReportStatus(REPORT, "answered"),
        session.claimIssueReport(REPORT),
        session.releaseIssueReport(REPORT),
      ]) {
        expect(getIssueReportErrorCode(await rejection(refused))).toBe(ISSUE_REPORT_ERROR_CODES.off);
      }
      expect(queue.submitted).toEqual([]);
      expect(calls).toEqual([]);
    } finally {
      vars.ISSUE_REPORTS = before;
    }
  }));

  it("observes each report read as restricted data before it answers", () =>
      withFacet(async facet => {
    let report = {id: REPORT, entries: []};
    vi.spyOn(AdminApiImpl.prototype, "getIssueReport").mockResolvedValue(report as never);
    vi.spyOn(AdminApiImpl.prototype, "whoami").mockResolvedValue({id: ADMIN, name: "Ada"});
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    expect(await session.getIssueReport(REPORT)).toEqual(report);
    expect(await session.whoami()).toEqual({id: ADMIN, name: "Ada"});
    expect(queue.observations).toBe(2);
  }));
});
