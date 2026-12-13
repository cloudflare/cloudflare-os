// The built-in admin connection (admin-gatekeeper.ts): its facet, made by a real Overseer as
// newAdminGatekeeper() makes it, and the sessions it opens. A session's reads are checked here
// over a recording Admin API and a deployment env whose ADMINS a test can change; the facet's own
// session runs on the real AdminApiImpl.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN_CONFIG_KEY } from "../src/storage-schema/blueprints-kv.js";
import { env, RpcStub, RpcTarget } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { GLOBAL_SUBRESOURCE_ID } from "@gadgets/gatekeeper-kit/subresource-ids";
import {
  ADMIN_ACCESS_ERROR_CODES, FEEDBACK_REPORT_ERROR_CODES, createAdminAccessError,
  getFeedbackReportErrorCode, type AdminBinding,
} from "@gadgets/workshop-shared/api";
import type { ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import { AdminReportHookController, auditReason, openAdminSession } from "../src/admin-gatekeeper.js";
import type { AdminActionSession } from "../src/admin-gatekeeper-actions.js";
import ADMIN_BINDING_TYPES from "../src/generated/admin-binding.txt";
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

// The pool binds no BLUEPRINTS namespace, where the admin config's mirror lives (readAdminConfig()),
// so the suite gives the Worker's env one. The facets read it, since they share that env; it holds
// `adminConfig`, which a test changes to turn the admin connection off.
let adminConfig: object = {};
const BLUEPRINTS = {
  get: async (key: string) => key === ADMIN_CONFIG_KEY ? JSON.stringify(adminConfig) : null,
};
const OFF = {disabledGatekeepers: ["deployment-admin"]};
const CONNECTION_OFF = "The admin connection is turned off for this deployment.";
beforeAll(() => {
  (env as unknown as Record<string, unknown>).BLUEPRINTS = BLUEPRINTS;
});
afterEach(() => { adminConfig = {}; });
afterAll(() => { delete (env as unknown as Record<string, unknown>).BLUEPRINTS; });
/** The workspace holding the connection, as its facet's props name it. */
const WORKSPACE = "f".repeat(64);
const VIEW_EXPIRED = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.viewExpired).message;
const NOT_ADMIN = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin).message;
const REFUSED = "The approval queue refused this observation.";

const ROOT_READS = [
  "getSettings", "listUsers", "listWorkspaces", "inspectWorkspace", "inspectUser",
  "listAdminAudit", "getAdminAuditStats", "getUsageOverview", "getUsagePeople",
  "getUsageBlueprints", "getUsageConnections", "getUsageGadgets", "getUsageWorkspaces",
  "getUsagePerson", "getUsageGadget", "getUsageWorkspace", "getUsageConnection",
  "getUsageBlueprint", "listContentAccessRequests", "getContentAccessRequest",
] as const;
const WORKSPACE_READS = [
  "describe", "listChats", "getChat", "getChatState", "listChatAttachments", "readChatAttachment",
  "listActions", "listFiles", "readFile", "getCommitLog", "listFilesAtCommit", "readFileAtCommit",
  "listChangedPaths", "listPendingChanges", "readPendingFile", "listGatekeepers", "listObservers", "listObserverRequirements", "listShareLinks",
  "listAutoApprovals", "listBlueprints", "getDiagnostics",
];
const USER_READS = [
  "describe", "listWorkspaces", "listConnectedAccounts", "listModels", "listSessions",
  "listBlueprints", "getDiagnostics",
];

/** Arguments every read accepts: what its required parameters take. */
const ARGUMENTS: Record<string, unknown[]> = {
  inspectWorkspace: ["workspace-1", "a check"], inspectUser: ["user-1", "a check"],
  getContentAccessRequest: ["request-1"], getUsagePerson: ["user-1"],
  getUsageGadget: [1], getUsageWorkspace: [1], getUsageConnection: ["github"],
  getUsageBlueprint: [1],
  getChat: [4], getChatState: [4], listChatAttachments: [4], readChatAttachment: [4, "a-1"],
  listFiles: [100], readFile: [100, "a.txt"], getCommitLog: ["c".repeat(40)],
  listFilesAtCommit: ["c".repeat(40)], readFileAtCommit: ["c".repeat(40), "a.txt"],
  listChangedPaths: ["c".repeat(40), "d".repeat(40)], listPendingChanges: [4],
  readPendingFile: [4, 100, "a.txt"],
  listObserverRequirements: ["workspace"],
};

/** What each read is observed as, in the order the lists above name them. */
const TITLES = {
  root: [
    "Read admin settings", "List users", "List workspaces", "Open an admin view of a workspace",
    "Open an admin view of a user's account", "Read the admin audit log",
    "Read admin audit statistics", "Read usage", "Read people's usage", "Read blueprint usage",
    "Read connection usage", "Read gadget usage", "Read workspace usage",
    "Read one person's usage", "Read one gadget's usage", "Read one workspace's usage",
    "Read one connection's usage", "Read one blueprint's usage",
    "List content access requests", "Read a content access request",
  ],
  workspace: [
    "describe the workspace", "list chats", "read a chat", "read a chat's state",
    "list a chat's attachments", "read a chat attachment", "list actions",
    "list a gadget's files", "read a gadget's file", "read a commit log", "list files at a commit",
    "read a file at a commit", "list changed paths", "list a chat's pending changes",
    "read a chat's pending file", "list connections", "list observers",
    "list observer requirements", "list share links", "list auto-approvals", "list blueprints",
    "read diagnostics",
  ].map(phrase => `Admin view: ${phrase}`),
  user: [
    "describe the account", "list the account's workspaces", "list connected accounts",
    "list models", "list sessions", "list the account's blueprints",
    "read the account's diagnostics",
  ].map(phrase => `Admin view: ${phrase}`),
};

type Callable = Record<string, (...args: unknown[]) => Promise<unknown>> & Disposable;

/** Every call made and observed, in order, across a test's fakes. */
let log: string[] = [];

/** The approval queue a session observes through. */
class Queue extends RpcTarget {
  observations: ObservationDescription[] = [];
  refuse = false;
  whileObserving?: () => void;
  disposed = 0;

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    log.push(`observe ${description.title}`);
    this.observations.push(description);
    this.whileObserving?.();
    if (this.refuse) throw new Error(REFUSED);
  }

  [Symbol.dispose](): void {
    this.disposed++;
  }
}

/** A target answering each of `names` with `{answered: name}`, recording the call. */
function recording(service: string, names: readonly string[], failures: Map<string, Error>) {
  class Recording extends RpcTarget {
    calls: {name: string, args: unknown[]}[] = [];
    disposed = 0;
    [Symbol.dispose]() { this.disposed++; }
  }
  for (let name of names) {
    Object.defineProperty(Recording.prototype, name, {
      value: async function (this: Recording, ...args: unknown[]) {
        log.push(`${service}.${name}`);
        this.calls.push({name, args});
        let failure = failures.get(name);
        if (failure) throw failure;
        return {answered: name};
      },
    });
  }
  return Recording;
}

/**
 * A session over a recording Admin API, as ADMIN, with ADMINS a test can change. Each view the API
 * opens is kept in `views`.
 */
function withSession<T>(body: (world: {
  session: Callable, queue: Queue, api: {calls: {name: string, args: unknown[]}[]},
  views: {calls: {name: string, args: unknown[]}[], disposed: number}[],
  deployment: {ADMINS: string[]}, failures: Map<string, Error>,
}) => Promise<T>): Promise<T> {
  log = [];
  let failures = new Map<string, Error>();
  let views: InstanceType<ReturnType<typeof recording>>[] = [];
  let WorkspaceView = recording("AdminWorkspaceView", WORKSPACE_READS, failures);
  let UserView = recording("AdminUserView", USER_READS, failures);
  let Api = recording("AdminApi", ROOT_READS, failures);
  let api = new Api();
  // Each view is a stub, as the real Admin API's are.
  for (let [name, View] of [["inspectWorkspace", WorkspaceView], ["inspectUser", UserView]] as const) {
    let answer = (api as unknown as Callable)[name];
    Object.defineProperty(api, name, {
      value: async (...args: unknown[]) => {
        await answer.apply(api, args);
        let view = new View();
        views.push(view);
        return new RpcStub(view);
      },
    });
  }
  let queue = new Queue();
  let deployment = {ADMINS: [ADMIN], BLUEPRINTS};
  // The reads submit nothing: the queued calls are admin-gatekeeper-actions.test.ts's.
  let session = openAdminSession(new RpcStub(queue) as never,
      deployment as unknown as Cloudflare.Env, ADMIN, WORKSPACE, api as unknown as AdminBinding,
      {} as AdminActionSession,
      () => { throw new Error("No watcher is bound here."); });
  return body({
    session: new RpcStub(session) as unknown as Callable, queue, api, views, deployment, failures,
  });
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  return new Error("did not reject");
}

describe("a session's reads", () => {
  it("are made, then observed, then answered", () => withSession(async ({session, queue, api}) => {
    expect(await session.listUsers({limit: 2})).toEqual({answered: "listUsers"});

    expect(log).toEqual(["AdminApi.listUsers", "observe List users"]);
    expect(api.calls).toEqual([{name: "listUsers", args: [{limit: 2}]}]);
    expect(queue.observations).toEqual([{
      title: "List users",
      description: "List this deployment's users.",
      fields: [{label: "Options", kind: "json", value: JSON.stringify({limit: 2}, null, 2)}],
      subresources: [GLOBAL_SUBRESOURCE_ID],
      containsRestrictedData: true,
    }]);
  }));

  it("show the arguments each was given, and none for a call given none", () =>
      withSession(async ({session, queue}) => {
    await session.getSettings();
    await session.listWorkspaces();
    await session.inspectWorkspace("workspace-1", "a check", {lifetimeSeconds: 60});

    expect(queue.observations.map(observation => observation.fields)).toEqual([
      undefined, undefined,
      [
        {label: "Workspace", kind: "inline", value: "workspace-1"},
        {label: "Reason", kind: "inline", value: "a check"},
        {label: "Options", kind: "json", value: JSON.stringify({lifetimeSeconds: 60}, null, 2)},
      ],
    ]);
  }));

  it("each name the binding's one requirement and mark the workspace, views' included", () =>
      withSession(async ({session, queue, api, views}) => {
    for (let name of ROOT_READS) await session[name](...ARGUMENTS[name] ?? []);
    using workspace = await session.inspectWorkspace("workspace-1", "a check") as Callable;
    for (let name of WORKSPACE_READS) await workspace[name](...ARGUMENTS[name] ?? []);
    using account = await session.inspectUser("user-1", "a check") as Callable;
    for (let name of USER_READS) await account[name](...ARGUMENTS[name] ?? []);

    expect(queue.observations.map(observation => observation.title)).toEqual([
      ...TITLES.root, TITLES.root[3], ...TITLES.workspace, TITLES.root[4], ...TITLES.user,
    ]);
    for (let observation of queue.observations) {
      expect(observation.subresources, observation.title).toEqual([GLOBAL_SUBRESOURCE_ID]);
      expect(observation.containsRestrictedData, observation.title).toBe(true);
    }
    expect(api.calls.map(call => call.name))
        .toEqual([...ROOT_READS, "inspectWorkspace", "inspectUser"]);
    expect(views.at(-2)!.calls.map(call => call.name)).toEqual(WORKSPACE_READS);
    expect(views.at(-1)!.calls.map(call => call.name)).toEqual(USER_READS);
    expect(views.at(-2)!.calls[3]).toEqual({name: "getChatState", args: [4]});
  }));

  it("answer nothing when the observation is refused, and let go of a view one opened", () =>
      withSession(async ({session, queue, views}) => {
    queue.refuse = true;
    expect((await rejection(session.listUsers())).message).toBe(REFUSED);
    expect((await rejection(session.listContentAccessRequests())).message).toBe(REFUSED);
    expect((await rejection(session.getContentAccessRequest("request-1"))).message).toBe(REFUSED);
    expect((await rejection(session.inspectWorkspace("workspace-1", "a check"))).message)
        .toBe(REFUSED);

    await vi.waitFor(() => expect(views[0]!.disposed).toBe(1));
    expect(views[0]!.calls).toEqual([]);
  }));

  it("cancel the image stream a refused read opened", () =>
      withSession(async ({session, queue, api}) => {
    let cancelled: unknown[] = [];
    Object.defineProperty(api, "readFeedbackReportImage", {
      value: async () => new ReadableStream({ cancel: reason => { cancelled.push(reason); } }),
    });
    queue.refuse = true;
    expect((await rejection(session.readFeedbackReportImage("report-1", "image-1"))).message)
        .toBe(REFUSED);
    expect(cancelled).toHaveLength(1);
  }));

  it("observe nothing when the Admin API refuses: a refused call read nothing", () =>
      withSession(async ({session, queue, failures}) => {
    failures.set("listWorkspaces", new Error("The directory is unavailable."));
    expect((await rejection(session.listWorkspaces())).message)
        .toBe("The directory is unavailable.");
    expect(log).toEqual(["AdminApi.listWorkspaces"]);
    expect(queue.observations).toEqual([]);
  }));

  it("stop, on the session and on its views, while the owner is no deployment admin", () =>
      withSession(async ({session, queue, deployment}) => {
    using view = await session.inspectWorkspace("workspace-1", "a check") as Callable;
    let seen = [...log];

    deployment.ADMINS = [];
    expect((await rejection(session.listUsers())).message).toBe(NOT_ADMIN);
    expect((await rejection(view.describe())).message).toBe(NOT_ADMIN);
    expect(log).toEqual(seen);
    expect(queue.observations).toHaveLength(1);

    deployment.ADMINS = [ADMIN];
    expect(await view.describe()).toEqual({answered: "describe"});
    expect(await session.listUsers()).toEqual({answered: "listUsers"});
  }));

  it("stop, on the session and on its views, while the deployment has the connection turned off",
      () => withSession(async ({session, queue}) => {
    using view = await session.inspectWorkspace("workspace-1", "a check") as Callable;
    let seen = [...log];

    adminConfig = OFF;
    expect((await rejection(session.listUsers())).message).toBe(CONNECTION_OFF);
    expect((await rejection(view.describe())).message).toBe(CONNECTION_OFF);
    expect(log).toEqual(seen);
    expect(queue.observations).toHaveLength(1);

    adminConfig = {};
    expect(await view.describe()).toEqual({answered: "describe"});
  }));

  it("answer nothing once the connection is turned off while the observation waits", () =>
      withSession(async ({session, queue, views}) => {
    queue.whileObserving = () => { adminConfig = OFF; };

    expect((await rejection(session.inspectWorkspace("workspace-1", "a check"))).message)
        .toBe(CONNECTION_OFF);
    await vi.waitFor(() => expect(views[0]!.disposed).toBe(1));
  }));

  it("answer nothing once the owner is demoted while the observation waits", () =>
      withSession(async ({session, queue, views, deployment}) => {
    queue.whileObserving = () => { deployment.ADMINS = []; };

    expect((await rejection(session.inspectWorkspace("workspace-1", "a check"))).message)
        .toBe(NOT_ADMIN);
    await vi.waitFor(() => expect(views[0]!.disposed).toBe(1));
    expect((await rejection(session.listUsers())).message).toBe(NOT_ADMIN);
  }));

  it("answer nothing of a view whose deadline passes while the observation waits", () =>
      withSession(async ({session, queue}) => {
    using workspace = await session.inspectWorkspace("workspace-1", "a check",
        {lifetimeSeconds: 60}) as Callable;
    using account = await session.inspectUser("user-1", "a check", {lifetimeSeconds: 60}) as Callable;
    expect(await workspace.describe()).toEqual({answered: "describe"});

    let now = Date.now();
    queue.whileObserving = () => { vi.setSystemTime(now + 61_000); };
    try {
      expect((await rejection(workspace.listChats())).message).toBe(VIEW_EXPIRED);
      expect((await rejection(account.describe())).message).toBe(VIEW_EXPIRED);
    } finally {
      vi.useRealTimers();
    }
  }));

  it("refuse malformed arguments before anything is called or observed", () =>
      withSession(async ({session, queue}) => {
    expect(await rejection(session.listUsers({limit: "many"}))).toBeInstanceOf(TypeError);
    expect(await rejection(session.inspectWorkspace(7, "a check"))).toBeInstanceOf(TypeError);
    using view = await session.inspectWorkspace("workspace-1", "a check") as Callable;
    log = [];
    expect(await rejection(view.getChatState("four"))).toBeInstanceOf(TypeError);
    expect(log).toEqual([]);
    expect(queue.observations).toHaveLength(1);
  }));
});

describe("what a session hands the audit log", () => {
  it("is the kernel's reason for a view, not the agent's, which stays in the observation", () =>
      withSession(async ({session, queue, api}) => {
    await session.inspectWorkspace("workspace-1", "Whatever an agent writes here");
    await session.inspectUser("user-1", "Or here");

    expect(api.calls.map(call => call.args[1])).toEqual([auditReason(WORKSPACE), auditReason(WORKSPACE)]);
    expect(auditReason(WORKSPACE)).toBe(`Opened through the admin connection of workspace ${WORKSPACE}`);
    expect(queue.observations.map(observation =>
        observation.fields?.find(field => field.label === "Reason")?.value))
        .toEqual(["Whatever an agent writes here", "Or here"]);
  }));

  it("holds the agent's reason to the Admin API's rules, and records it trimmed in the workspace",
      () => withSession(async ({session, queue, api}) => {
    for (let reason of ["", "   ", "x".repeat(501)]) {
      expect(await rejection(session.inspectWorkspace("workspace-1", reason))).toBeInstanceOf(TypeError);
      expect(await rejection(session.inspectUser("user-1", reason))).toBeInstanceOf(TypeError);
    }
    expect(api.calls).toEqual([]);
    await session.inspectUser("user-1", "  Looking into a report  ");
    expect(queue.observations[0]!.fields?.find(field => field.label === "Reason")?.value)
        .toBe("Looking into a report");
  }));
});

describe("what a session serves", () => {
  it("is AdminBinding's reads and nothing else", () => withSession(async ({session}) => {
    // Every name on an RPC stub is callable, so only the call's rejection says it is not served.
    for (let name of ["setSiteName", "writeWorkspace", "checkForUpdates", "isBlueprintFeatured",
      "setAdminWorkspaceAccess", "describe"]) {
      expect((await rejection(session[name]("x"))).message, name).not.toBe("did not reject");
    }
    using workspace = await session.inspectWorkspace("workspace-1", "a check") as Callable;
    using account = await session.inspectUser("user-1", "a check") as Callable;
    log = [];
    for (let name of ["listUsers", "inspectWorkspace", "listConnectedAccounts"]) {
      expect((await rejection(workspace[name]("x"))).message, name).not.toBe("did not reject");
    }
    for (let name of ["getChatState", "listFiles", "listUsers"]) {
      expect((await rejection(account[name](1))).message, name).not.toBe("did not reject");
    }
    expect(log).toEqual([]);
  }));
});

describe("disposal", () => {
  it("releases a view's stub and queue with the view, and the session's queue with it", () =>
      withSession(async ({session, queue, views}) => {
    let view = await session.inspectWorkspace("workspace-1", "a check") as Callable;
    await view.describe();

    view[Symbol.dispose]();
    await vi.waitFor(() => expect(views[0]!.disposed).toBe(1));
    expect(queue.disposed).toBe(0);

    session[Symbol.dispose]();
    await vi.waitFor(() => expect(queue.disposed).toBe(1));
  }));
});

// A workspace whose owner is ADMIN or `owner`, holding the admin connection made as
// newAdminGatekeeper() makes it, with its facet.
async function withFacet(fn: (facet: any, impl: any) => Promise<void>, owner = ADMIN) {
  let stub = env.TEST_OVERSEER.getByName(`admin-gatekeeper-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as {impl: any}).impl;
    impl.scheduleAccessRestart = async () => {};
    let connection = await impl.addGatekeeper(
        impl.ctx.exports.AdminGatekeeper({props: {userId: owner, workspaceId: WORKSPACE}}),
        {type: "admin"});
    await fn(await impl.getGatekeeperFacet(await connection.getId()), impl);
  });
}

describe("the facet", () => {
  it("describes the binding and serves the declarations generated from AdminBinding", () =>
      withFacet(async (facet, impl) => {
    expect(await facet.describe()).toEqual({
      url: "http://deployment-admin.local/",
      title: "Deployment admin",
      snippet: "This deployment's Admin API as the workspace's owner: its reads, and the writes " +
          "a person approves.",
      suggestedBindingName: "ADMIN",
      tsType: "AdminBinding",
      hookTsType: "FeedbackReportWatcher",
    });
    expect([...impl.storage.gatekeepers.list()][0]).toMatchObject(
        {resourceTitle: "Deployment admin", creationSpec: {type: "admin"}});
    let types = await facet.getTypeScriptTypes();
    expect(types).toBe(ADMIN_BINDING_TYPES);
    expect(types).toMatch(/^export interface AdminBinding \{$/m);
    expect(types).toMatch(/^export interface AdminWorkspaceView \{$/m);
    expect(types).toMatch(/^export interface AdminUserView \{$/m);
    expect(types).not.toMatch(/^export interface AdminApi \{$/m);
  }));

  it("lets a rule approve only the report writes that stay among admins, and keeps no observer " +
      "state", () => withFacet(async (facet, impl) => {
    expect((await facet.getAutoApprovableActions()).map((kind: {tag: string}) => kind.tag)
        .toSorted()).toEqual(["feedback-report-assignment", "feedback-report-note", "feedback-report-status"]);
    // None while the deployment takes no feedback reports, which refuses all three before asking.
    let vars = env as unknown as Record<string, unknown>;
    let before = vars.FEEDBACK_REPORTS;
    vars.FEEDBACK_REPORTS = "off";
    try {
      expect(await facet.getAutoApprovableActions()).toEqual([]);
    } finally {
      vars.FEEDBACK_REPORTS = before;
    }
    expect(await facet.getHistoricalSubresources()).toEqual([]);
    // Registration keeps nothing, but refuses an observer who is no deployment admin.
    let verifier = (userId: string) => impl.ctx.exports.KernelObserverVerifier({props: {userId}});
    await expect(facet.addObserver("o", verifier(ADMIN))).resolves.toBeUndefined();
    expect((await rejection(facet.addObserver("c", verifier("carol@example.test")))).message)
        .toBe("Only a deployment admin can see what this connection reads.");
    await expect(facet.removeObserver("o")).resolves.toBeUndefined();
  }));

  it("allows the observers the Workshop's verifiers name as deployment admins", () =>
      withFacet(async (facet, impl) => {
    let verifier = (userId: string) => impl.ctx.exports.KernelObserverVerifier({props: {userId}});
    let observers = [
      {id: "admin", verifier: verifier(ADMIN)},
      {id: "carol", verifier: verifier("carol@example.test")},
      {id: "admin-again", verifier: verifier(ADMIN.toUpperCase())},
    ];
    expect(await facet.verifyObserverAccess(observers, [GLOBAL_SUBRESOURCE_ID]))
        .toEqual({allowedObserverIds: ["admin", "admin-again"]});
    for (let ids of [["other"], [GLOBAL_SUBRESOURCE_ID, "other"]]) {
      expect((await rejection(facet.verifyObserverAccess(observers, ids))).message)
          .toBe("This connection was asked about a resource it never reported.");
    }
  }));

  it("opens a session on the real Admin API as the owner", () => withFacet(async facet => {
    log = [];
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    let page = await session.listUsers({limit: 1});
    expect(page).toHaveProperty("users");
    expect(queue.observations.map((observation: ObservationDescription) => observation.title))
        .toEqual(["List users"]);
  }));

  it("opens no session while the deployment has the admin connection turned off", () =>
      withFacet(async facet => {
    let queue = new Queue();
    adminConfig = OFF;
    expect((await rejection(facet.startSession(new RpcStub(queue)))).message).toBe(CONNECTION_OFF);

    adminConfig = {};
    using session = await facet.startSession(new RpcStub(queue));
    expect(await session.listUsers({limit: 1})).toHaveProperty("users");
  }));

  it("refuses every read of a session whose owner is no deployment admin", () =>
      withFacet(async facet => {
    log = [];
    let queue = new Queue();
    using session = await facet.startSession(new RpcStub(queue));
    expect((await rejection(session.listUsers())).message).toBe(NOT_ADMIN);
    expect((await rejection(session.inspectUser("user-1", "a check"))).message).toBe(NOT_ADMIN);
    expect(queue.observations).toEqual([]);
  }, "carol@example.test"));
});

describe("a blueprint of a gadget that reaches the admin connection", () => {
  it("leaves the connection out, whether the gadget binds it or its spawner does", () =>
      withFacet(async (_facet, impl) => {
    let [connection] = [...impl.storage.gatekeepers.list()];
    impl.storage.gatekeepers.put({
      id: 50, resourceTitle: "Helpers", class: {} as never,
      creationSpec: {type: "agentSpawner", config: {displayName: "Helpers", modelId: null}},
      bindings: {ADMIN: {target: connection.id}},
    });
    impl.storage.gadgets.put({
      type: "gadget", id: 60, title: "Triage", created: new Date(0), bindingName: "TRIAGE",
      bindings: {ADMIN: {target: connection.id}, HELPERS: {target: 50}},
    });

    expect(impl.collectBindingMetadata(60)).toEqual({
      HELPERS: expect.objectContaining({type: "agentSpawner", env: {}}),
    });
  }));
});

describe("an agent spawner bound to the admin connection", () => {
  it("may bind it, and seeds it into the env of each agent it spawns", () =>
      withFacet(async (_facet, impl) => {
    let [connection] = [...impl.storage.gatekeepers.list()];
    expect(() => impl.validateSpawnerBinding("ADMIN", connection.id)).not.toThrow();
    impl.ownerId = "owner-user";
    let profile = {type: "user", id: ADMIN, name: "Admin"};
    impl.users = {idFromString: (id: string) => id, get: () => ({
      messageArrived: async () => {}, whoami: async () => profile,
      syncWorkspaceListing: async () => {}, getChatContext: async () => ({profile}),
    })};
    let config = {displayName: "Findings", modelId: null};
    let spawner = await impl.addGatekeeper(
        impl.ctx.exports.AgentSpawnerGatekeeper({props: {config, creatorUserId: "owner-user"}}),
        {type: "agentSpawner", config}, "owner-user", undefined, {ADMIN: {target: connection.id}});
    let binding = await spawner.openSession();

    await binding.spawnCallable("Triage", {
      types: "/** Triages. */\ninterface Triager { triage(): void; }", mainType: "Triager",
    });

    let [meta] = [...impl.storage.chatMeta.list()];
    expect(impl.storage.chatContext.get(meta.id)).toMatchObject({
      spawnerConfig: {env: {ADMIN: connection.id}}, bindings: {ADMIN: connection.id},
    });
  }));
});

describe("background reads of a workspace holding the admin connection", () => {
  it("check what it read since as each collaborator, through the Workshop's verifier", () =>
      withFacet(async (_facet, impl) => {
    let [connection] = [...impl.storage.gatekeepers.list()];
    impl.ownerId = "owner-user";
    impl.ownerProfileId = "owner@example.test";
    let collaborator = (id: string) => impl.storage.collaborators.put({
      profile: {type: "user", id, name: id},
      addedBy: [{type: "user", sharer: "owner@example.test", created: new Date(0), role: "build"}],
    });
    collaborator(ADMIN);
    collaborator("carol@example.test");
    let watermark = impl.storage.nextActionId.get() - 1;
    for (let profileId of [ADMIN, "carol@example.test"]) {
      impl.storage.observers.put({profileId, observerId: `obs-${profileId}`, accountChoices: {
        [connection.id]: {accountId: null, verifiedThroughActionId: watermark},
      }});
    }
    // A read recorded since both were admitted.
    let id = impl.storage.nextActionId.get();
    impl.storage.nextActionId.put(id + 1);
    impl.storage.actions.put({
      id, gatekeeperId: connection.id, caller: {from: "user"}, createdAt: new Date(0),
      state: "approved", type: "observation",
      description: {title: "List users", description: "", subresources: [GLOBAL_SUBRESOURCE_ID]},
    });

    let mayRead = async (profileId: string) => impl.mayReadChatState(`${profileId}-user`,
        profileId, impl.chatStateReaders(await impl.getSharingManager()));
    expect(await mayRead(ADMIN)).toBe(true);
    expect(impl.storage.observers.get(ADMIN).accountChoices[connection.id])
        .toMatchObject({accountId: null, verifiedThroughActionId: id});
    expect(await mayRead("carol@example.test")).toBe(false);
    expect(impl.storage.observers.get("carol@example.test").accountChoices[connection.id])
        .toMatchObject({accountId: null, denied: true});
  }));

  it("are refused to a collaborator no longer a deployment admin, with nothing new to verify", () =>
      withFacet(async (_facet, impl) => {
    let [connection] = [...impl.storage.gatekeepers.list()];
    impl.ownerId = "owner-user";
    impl.ownerProfileId = "owner@example.test";
    impl.storage.collaborators.put({
      profile: {type: "user", id: ADMIN, name: ADMIN},
      addedBy: [{type: "user", sharer: "owner@example.test", created: new Date(0), role: "build"}],
    });
    impl.storage.observers.put({profileId: ADMIN, observerId: "obs", accountChoices: {
      [connection.id]: {accountId: null, verifiedThroughActionId: impl.storage.nextActionId.get() - 1},
    }});
    let mayRead = async () => impl.mayReadChatState("admin-user", ADMIN,
        impl.chatStateReaders(await impl.getSharingManager()));
    expect(await mayRead()).toBe(true);

    impl.env = {...impl.env, ADMINS: []};
    expect(await mayRead()).toBe(false);
  }));
});

describe("a watcher of the deployment's feedback reports", () => {
  /** A queue that records what is bound through it. */
  class BindingQueue extends Queue {
    bound: {description: unknown}[] = [];
    async bindHook(_controller: unknown, _hook: unknown, description: unknown): Promise<void> {
      this.bound.push({description});
    }
  }
  class Watcher extends RpcTarget {
    events: unknown[] = [];
    async feedbackReportEvent(event: unknown): Promise<void> {
      this.events.push(event);
    }
  }
  const EVENT = {kind: "changed", eventId: "e-1", reportId: "r-1", change: "status",
    status: "answered", at: new Date("2026-10-12T10:00:00Z")} as const;

  it("is bound through the session's queue, reading and observing nothing, and only by an " +
      "admin's connection that is on", () => withFacet(async facet => {
    let queue = new BindingQueue();
    using session = await facet.startSession(new RpcStub(queue));
    await session.watchFeedbackReports(new RpcStub(new Watcher()));
    expect(queue.bound).toEqual([{description: expect.objectContaining(
        {title: "Watch this deployment's feedback reports"})}]);
    expect(queue.observations).toEqual([]);

    adminConfig = OFF;
    expect((await rejection(session.watchFeedbackReports(new RpcStub(new Watcher())))).message)
        .toBe(CONNECTION_OFF);
    expect(queue.bound).toHaveLength(1);
  }));

  it("is refused while the deployment takes no feedback reports, binding nothing",
      () => withFacet(async facet => {
    // The facet runs with the Worker's own environment, as BLUEPRINTS above does.
    let vars = env as unknown as Record<string, unknown>;
    let before = vars.FEEDBACK_REPORTS;
    vars.FEEDBACK_REPORTS = "off";
    try {
      let queue = new BindingQueue();
      using session = await facet.startSession(new RpcStub(queue));
      let refusal = await rejection(session.watchFeedbackReports(new RpcStub(new Watcher())));
      expect(getFeedbackReportErrorCode(refusal)).toBe(FEEDBACK_REPORT_ERROR_CODES.off);
      expect(queue.bound).toEqual([]);
    } finally {
      vars.FEEDBACK_REPORTS = before;
    }
  }));

  it("is enabled only as it is bound: refused while feedback reports or the connection are off, or " +
      "for an owner who is no admin, registering nothing", () => withFacet(async (_facet, impl) => {
    let enable = (userId: string) => impl.ctx.exports.AdminReportHookController(
        {props: {key: "k", userId}}).enable(new RpcStub(new RpcTarget()) as never, {workspaceId: WORKSPACE});
    adminConfig = OFF;
    expect((await rejection(enable(ADMIN))).message).toBe(CONNECTION_OFF);
    adminConfig = {};
    expect((await rejection(enable("carol@example.test"))).message).toBe(NOT_ADMIN);
    let vars = env as unknown as Record<string, unknown>;
    let before = vars.FEEDBACK_REPORTS;
    vars.FEEDBACK_REPORTS = "off";
    try {
      expect(getFeedbackReportErrorCode(await rejection(enable(ADMIN)))).toBe(FEEDBACK_REPORT_ERROR_CODES.off);
    } finally {
      vars.FEEDBACK_REPORTS = before;
    }
  }));

  it("delivers an event once it is observed as restricted data, and nothing for an owner who " +
      "is no admin, a connection turned off, feedback reports turned off or a refused observation", () =>
      withFacet(async (_facet, impl) => {
    let deliver = async (userId: string, queue: Queue, watcher: Watcher) => {
      let controller = impl.ctx.exports.AdminReportHookController({props: {key: "k", userId}});
      await controller.deliver(new RpcStub(watcher), new RpcStub(queue), EVENT);
    };
    let queue = new Queue();
    let watcher = new Watcher();
    await deliver(ADMIN, queue, watcher);
    expect(watcher.events).toEqual([EVENT]);
    expect(queue.observations).toEqual([expect.objectContaining({
      title: "Receive a feedback report event", subresources: [GLOBAL_SUBRESOURCE_ID],
      containsRestrictedData: true,
    })]);

    let others = new Watcher();
    await deliver("carol@example.test", new Queue(), others);
    adminConfig = OFF;
    await deliver(ADMIN, new Queue(), others);
    adminConfig = {};
    let vars = env as unknown as Record<string, unknown>;
    let before = vars.FEEDBACK_REPORTS;
    vars.FEEDBACK_REPORTS = "off";
    try {
      await deliver(ADMIN, new Queue(), others);
    } finally {
      vars.FEEDBACK_REPORTS = before;
    }
    let refusing = new Queue();
    refusing.refuse = true;
    expect((await rejection(deliver(ADMIN, refusing, others))).message).toBe(REFUSED);
    // Turned off while the event was observed: asked again before the watcher is called.
    let turning = new Queue();
    turning.whileObserving = () => { adminConfig = OFF; };
    await deliver(ADMIN, turning, others);
    expect(turning.observations).toHaveLength(1);
    expect(others.events).toEqual([]);
  }));

  it("fails a delivery whose authorization has not settled in time, and calls nothing once it " +
      "does", () => withFacet(async (_facet, impl) => {
    let authorized = Promise.withResolvers<void>();
    class Stalling extends Queue {
      async authorizeObservation(description: ObservationDescription): Promise<void> {
        this.observations.push(description);
        await authorized.promise;
      }
    }
    let queue = new Stalling();
    let watcher = new Watcher();
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
    try {
      // Made here rather than through its loopback, so that the faked timer is this context's.
      let controller = new AdminReportHookController(
          {props: {key: "k", userId: ADMIN}} as never, impl.env);
      let delivered = rejection(controller.deliver(new RpcStub(watcher), new RpcStub(queue), EVENT));
      await vi.waitFor(() => expect(queue.observations).toHaveLength(1));
      vi.advanceTimersByTime(10_000);
      expect((await delivered).message).toBe("The feedback report event was not delivered in time.");
    } finally {
      vi.useRealTimers();
    }
    // Settled late: what a missing check would call would arrive within this.
    authorized.resolve();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(watcher.events).toEqual([]);
  }));
});
