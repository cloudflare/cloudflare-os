// The admin connection's action (admin-gatekeeper-actions.ts): the action set over a journal and a
// recording host, what its card says, that no rule may approve it, and what applying it does and
// fails as; then the facet, made by a real Overseer as newAdminGatekeeper() makes it, queuing it
// through its sessions and applying it on the real AdminApiImpl.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env, RpcStub, RpcTarget } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  ActionApplyError, ActionJournal, ActionOutcomeUnknownError, type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import {
  ADMIN_ACCESS_ERROR_CODES, createAdminAccessError,
} from "@gadgets/workshop-shared/api";
import type { ActionDescription } from "@gadgets/workshop-shared/gatekeeper";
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
    let api = {writeWorkspace: call("writeWorkspace")} as unknown as ActionAdminApi;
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
    expect(bound.autoApprovableKinds()).toEqual([]);
  }));

  it("makes an approved action's one call, claimed first, and never again", () =>
      withActions(async ({submit, apply, state, host}) => {
    let write = await submit("workspaceWriteRequest", WRITE);
    await apply(write);
    await apply(write);

    expect(host.calls).toEqual([
      {name: "writeWorkspace", args: [TARGET, "stopAgent", {chatId: 3}, REASON], state: "claimed"},
    ]);
    expect(state(write)).toBeUndefined();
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
    let id = await submit("workspaceWriteRequest", WRITE);
    host.failWith = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    expect((await rejection(apply(id))).message).toBe(NOT_ADMIN);
    expect(state(id)).toBe("pending");
  }));

  it("counts as final the refusals the Admin API makes before it writes anything", () => {
    expect([...TERMINAL_REFUSALS].toSorted()).toEqual([
      ADMIN_ACCESS_ERROR_CODES.writesOff, ADMIN_ACCESS_ERROR_CODES.workspaceNotFound,
    ].toSorted());
  });

  it.each([...TERMINAL_REFUSALS])("fails an action for good on the refusal %s", code =>
      withActions(async ({submit, apply, state, host}) => {
    let id = await submit("workspaceWriteRequest", WRITE);
    host.failWith = createAdminAccessError(code as never);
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
      createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.contentOff)],
  ])("never makes again a call that failed with %s: it may have been done", (_case, failure) =>
      withActions(async ({submit, apply, state, host}) => {
    let id = await submit("workspaceWriteRequest", WRITE);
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

/** Spies on the Admin API's method the action calls, recording the `via` each call was made with. */
function spyOnAdminApi() {
  let calls: {name: string, via: unknown, args: unknown[]}[] = [];
  for (let name of ["writeWorkspace"] as const) {
    vi.spyOn(AdminApiImpl.prototype, name).mockImplementation(async function (
        this: AdminApiImpl, ...args: unknown[]) {
      calls.push({name, via: (this as unknown as {via: unknown}).via, args});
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
    using session = await facet.startSession(new RpcStub(queue));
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
    using session = await facet.startSession(new RpcStub(queue));
    for (let refused of [
      session.writeWorkspace(TARGET, "stopAgent", {chatId: 3}, "   "),
      session.writeWorkspace(TARGET, "stopAgent", {}, REASON),
      session.writeWorkspace(TARGET, "restartWorkspace", {chatId: 3}, REASON),
      session.writeWorkspace(workspaceId, "restartWorkspace", {}, REASON),
      session.writeWorkspace(workspaceId.toUpperCase(), "restartWorkspace", {}, REASON),
      session.writeWorkspace("Roadmap", "restartWorkspace", {}, REASON),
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
    using session = await facet.startSession(new RpcStub(queue));
    vars.ADMIN_WORKSPACE_WRITES = "off";
    expect((await rejection(session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON)))
        .message).toBe(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.writesOff).message);
    expect(queue.submitted).toEqual([]);
  }));

  it("makes an approved action on the Admin API as the owner, through the connection", () =>
      withFacet(async facet => {
    let calls = spyOnAdminApi();
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    await session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON);
    let [write] = queue.submitted.map(({id}) => id);

    await facet.applyAction(write);
    expect(calls).toEqual([
      {name: "writeWorkspace", via: "gatekeeper", args: [TARGET, "restartWorkspace", {}, REASON]},
    ]);
    expect((await rejection(facet.revertAction(write))).message)
        .toBe("A write made through the admin connection can't be undone.");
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
    await session.writeWorkspace(TARGET, "restartWorkspace", {}, REASON);
    let [id] = queue.submitted.map(({id}) => id);

    await facet.rejectAction(id);
    await rejection(facet.applyAction(id));
    expect(calls).toEqual([]);
  }));
});
