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
  ADMIN_ACCESS_ERROR_CODES, createAdminAccessError, type AdminBinding,
} from "@gadgets/workshop-shared/api";
import type { ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import { auditReason, openAdminSession } from "../src/admin-gatekeeper.js";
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
  "listAdminAudit", "getAdminAuditStats",
] as const;
const WORKSPACE_READS = [
  "describe", "listChats", "getChatState", "listChatAttachments", "listActions", "listFiles",
  "getCommitLog", "listFilesAtCommit", "listChangedPaths", "listPendingChanges",
  "listGatekeepers", "listObservers", "listObserverRequirements", "listShareLinks",
  "listAutoApprovals", "listBlueprints", "getDiagnostics",
];
const USER_READS = [
  "describe", "listWorkspaces", "listConnectedAccounts", "listModels", "listSessions",
  "listBlueprints", "getDiagnostics",
];

/** Arguments every read accepts: what its required parameters take. */
const ARGUMENTS: Record<string, unknown[]> = {
  inspectWorkspace: ["workspace-1", "a check"], inspectUser: ["user-1", "a check"],
  getChatState: [4], listChatAttachments: [4], listFiles: [100], getCommitLog: ["c".repeat(40)],
  listFilesAtCommit: ["c".repeat(40)], listChangedPaths: ["c".repeat(40), "d".repeat(40)],
  listPendingChanges: [4],
  listObserverRequirements: ["workspace"],
};

/** What each read is observed as, in the order the lists above name them. */
const TITLES = {
  root: [
    "Read admin settings", "List users", "List workspaces", "Open an admin view of a workspace",
    "Open an admin view of a user's account", "Read the admin audit log",
    "Read admin audit statistics",
  ],
  workspace: [
    "describe the workspace", "list chats", "read a chat's state", "list a chat's attachments",
    "list actions", "list a gadget's files", "read a commit log", "list files at a commit",
    "list changed paths", "list a chat's pending changes", "list connections", "list observers",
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
  let session = openAdminSession(new RpcStub(queue) as never,
      deployment as unknown as Cloudflare.Env, ADMIN, WORKSPACE, api as unknown as AdminBinding);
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
    expect(views.at(-2)!.calls[2]).toEqual({name: "getChatState", args: [4]});
  }));

  it("answer nothing when the observation is refused, and let go of a view one opened", () =>
      withSession(async ({session, queue, views}) => {
    queue.refuse = true;
    expect((await rejection(session.listUsers())).message).toBe(REFUSED);
    expect((await rejection(session.inspectWorkspace("workspace-1", "a check"))).message)
        .toBe(REFUSED);

    await vi.waitFor(() => expect(views[0]!.disposed).toBe(1));
    expect(views[0]!.calls).toEqual([]);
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
      snippet: "This deployment's Admin API, read-only, as the workspace's owner.",
      suggestedBindingName: "ADMIN",
      tsType: "AdminBinding",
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

  it("has no action and keeps no observer state", () => withFacet(async (facet, impl) => {
    expect(await facet.getAutoApprovableActions()).toEqual([]);
    expect(await facet.getHistoricalSubresources()).toEqual([]);
    // Registration keeps nothing, but refuses an observer who is no deployment admin.
    let verifier = (userId: string) => impl.ctx.exports.KernelObserverVerifier({props: {userId}});
    await expect(facet.addObserver("o", verifier(ADMIN))).resolves.toBeUndefined();
    expect((await rejection(facet.addObserver("c", verifier("carol@example.test")))).message)
        .toBe("Only a deployment admin can see what this connection reads.");
    await expect(facet.removeObserver("o")).resolves.toBeUndefined();
    for (let refusal of [facet.applyAction(7), facet.rejectAction(7), facet.revertAction(7)]) {
      expect((await rejection(refusal)).message).toBe("This gatekeeper implements no actions.");
    }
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

describe("a spawned agent's chat", () => {
  it("is never given the admin connection, by a capsule, a request or its acceptance", () =>
      withFacet(async (_facet, impl) => {
    let [connection] = [...impl.storage.gatekeepers.list()];
    impl.storage.chatMeta.put({id: 7, title: "Spawned", started: new Date(1),
      lastActive: new Date(1), spawnerName: "Helpers"});
    impl.storage.chatMeta.put({id: 8, title: "Owner's", started: new Date(2),
      lastActive: new Date(2)});

    expect(() => impl.assertAdminConnectionAllowed(7, connection.id))
        .toThrow("A spawned agent's chat can't be given the admin connection.");
    expect(() => impl.assertAdminConnectionAllowed(8, connection.id)).not.toThrow();

    impl.ownerId = "owner";
    impl.ownerProfileId = ADMIN;
    impl.users = {idFromString: (id: string) => id, get: () => ({
      listGatekeeperVendors: async () => [],
    })};
    let ask = (chatId: number) => impl.requestConnection(chatId,
        {vendorId: "deployment-admin", reason: "Audit", bindingName: "ADMIN"});
    expect(await ask(7)).toMatchObject({requested: false});
    expect(await ask(8)).toMatchObject({requested: true});

    // Nor an agent spawner's agents, whose chats freeze what the spawner binds.
    expect(() => impl.validateSpawnerBinding("ADMIN", connection.id))
        .toThrow("references the admin connection, which an agent spawner's agents can't be given");
  }));

  it("is given to no turn whose initiator is neither the owner nor a deployment admin", () =>
      withFacet(async (_facet, impl) => {
    let [connection] = [...impl.storage.gatekeepers.list()];
    impl.ownerId = "owner";
    impl.ownerProfileId = ADMIN;
    impl.users = {idFromString: (id: string) => id, get: () => ({
      listGatekeeperVendors: async () => [],
    })};
    let turn = (chatId: number, initiatorUserId: string, id: string) => {
      impl.storage.chatMeta.put({id: chatId, title: "Chat", started: new Date(chatId),
        lastActive: new Date(chatId)});
      impl.storage.activeAgents.put({chatId, initiatorUserId, modelId: "m",
        initiator: {type: "user", id, name: id}, callbackInitiated: false});
    };
    turn(1, "owner", ADMIN);
    turn(2, "carol-user", "carol@example.test");
    turn(3, "admin-user", ADMIN);

    expect(() => impl.assertAdminConnectionAllowed(2, connection.id))
        .toThrow("started by someone who is not a deployment admin");
    for (let chatId of [1, 3]) {
      expect(() => impl.assertAdminConnectionAllowed(chatId, connection.id)).not.toThrow();
    }
    // Nor a turn a call through the chat's `self` started, which could not resume with it.
    impl.storage.activeAgents.put({chatId: 4, initiatorUserId: "owner", modelId: "m",
      initiator: {type: "gadget", id: ADMIN, name: "Triage"}, callbackInitiated: true});
    impl.storage.chatMeta.put({id: 4, title: "Chat", started: new Date(4), lastActive: new Date(4)});
    expect(() => impl.assertAdminConnectionAllowed(4, connection.id))
        .toThrow("started by a call through the chat's `self`");
    // A new message's capsule is judged by the turn it starts, its sender's, not the one paused.
    expect(() => impl.assertAdminConnectionAllowed(2, connection.id,
        {initiatorUserId: "owner", initiator: {type: "user", id: ADMIN, name: "Owner"}})).not.toThrow();
    expect(() => impl.assertAdminConnectionAllowed(3, connection.id, {initiatorUserId: "carol-user",
      initiator: {type: "user", id: "carol@example.test", name: "Carol"}}))
        .toThrow("started by someone who is not a deployment admin");
    let ask = (chatId: number, vendorId = "deployment-admin") => impl.requestConnection(chatId,
        {vendorId, reason: "Audit", bindingName: "ADMIN"});
    expect(await ask(2)).toEqual({requested: false, message: "Cannot request the admin " +
        "connection: This turn was started by someone who is not a deployment admin, so it can't " +
        "be given the admin connection. Do not request it again in this turn."});
    expect(await ask(3)).toMatchObject({requested: true});
    // Nor is it listed among the connections the refused turn may request.
    expect((await ask(2, "nope")).message).not.toContain("deployment-admin");
    expect((await ask(3, "nope")).message).toContain("agent-spawner, deployment-admin");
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

describe("a legacy spawned chat", () => {
  it("seeds no admin connection from the workspace's default bindings", () =>
      withFacet(async (_facet, impl) => {
    let [connection] = [...impl.storage.gatekeepers.list()];
    impl.storage.gadgets.put({
      type: "gadget", id: 60, title: "Triage", created: new Date(0), bindingName: "TRIAGE",
      bindings: {ADMIN: {target: connection.id}},
    });
    impl.storage.chatMeta.put({id: 9, title: "Old run", started: new Date(9),
      lastActive: new Date(9), spawnerName: "Helpers"});
    // A config frozen before spawners had an env of their own: the defaults, unrestricted.
    impl.storage.chatContext.put({chatId: 9, spawnerConfig: {displayName: "Helpers", modelId: null}});

    await impl.prepareChatBindings(9, []);

    expect(impl.storage.chatContext.get(9).bindings).toEqual({TRIAGE: 60});
  }));
});
