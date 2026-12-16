import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcStub } from "cloudflare:workers";
import type {
  ActionKind, ApplyActionsResult, ApprovalQueue, BranchView, GitCache, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { runBranchHarness } from "@gadgets/gatekeeper-kit/testing";
import type { GoogleTasksGatekeeperImplProps } from "../../src/tasks";
import type { Cursor, GoogleTask, GoogleTaskInfo, GoogleTaskList, GoogleTaskListInfo } from "../../src/task-list-types";
import type { GoogleTasksSession } from "../../src/tasks-types";
import { TasksConfiguratorUI } from "../../src/google-configurators";
import type { UserAccount } from "../../src/google";
import type { TestHooks as TestHooksImpl } from "./worker";

async function drainCursor<T>(cursor: Cursor<T>): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    const page = await cursor.next();
    if (page === null) return out;
    out.push(...page);
  }
}

type TestHooks = {
  tasksStartSession(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
    queueId: string, rejection?: string,
  ): Promise<void>;
  openTasksAccountSession(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps, queueId: string,
  ): Promise<GoogleTasksSession>;
  openTaskListSession(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps, queueId: string,
  ): Promise<GoogleTaskList>;
  tasksDescribe(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
  ): Promise<ResourceDescription>;
  tasksMintBinding(
    facetName: string, id: string, userObjectId: string, url: string, queueId: string,
  ): Promise<void>;
  openMintedTaskListSession(
    facetName: string, queueId: string,
  ): Promise<GoogleTaskList>;
  tasksGetTypes(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
  ): Promise<string>;
  tasksGetAutoApprovableActions(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
  ): Promise<ActionKind[]>;
  tasksApplyAction(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps, actionId: number,
  ): Promise<void>;
  tasksRejectAction(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps, actionId: number,
  ): Promise<void>;
  tasksStartBranchSession(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
    queue: RpcStub<ApprovalQueue>, branch: BranchView,
  ): Promise<GoogleTasksSession>;
  tasksApplyActions(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
    branch: BranchView, actions: number[], cache: RpcStub<GitCache>,
  ): Promise<ApplyActionsResult>;
  tasksVerifyObserverAccess(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
    observers: Array<{ id: string; userObjectId: string }>, subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }>;
  failNextObservation(queueId: string, title: string): void;
  pauseActionSubmission(queueId: string): void;
  waitForPausedActionSubmission(queueId: string): Promise<void>;
  releasePausedActionSubmission(queueId: string): void;
  pauseObservation(queueId: string, title: string, skipCount?: number): void;
  waitForPausedObservation(queueId: string): Promise<void>;
  releasePausedObservation(queueId: string): void;
  tasksGetHistoricalSubresources(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
  ): Promise<string[]>;
  readQueue(queueId: string): Promise<{
    submissions: Array<{
      actionId: number;
      description: {
        title: string;
        description?: string;
        autoApprovable?: boolean;
        actionKind?: ActionKind;
      };
    }>;
    observations: Array<{
      title: string;
      subresources?: string[];
      containsRestrictedData?: boolean;
    }>;
  }>;
};

const testEnv = env as unknown as {
  UserAccount: DurableObjectNamespace<UserAccount>;
  TestHooks: DurableObjectNamespace<TestHooksImpl>;
};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

async function seedAccount(
  name: string,
  token: string,
  requestedResources: string[] = [
    "https://tasks.google.com/#",
    "https://tasks.google.com/#list/:listId",
  ],
): Promise<string> {
  const id = testEnv.UserAccount.idFromName(name);
  await runInDurableObject(testEnv.UserAccount.get(id), async (_inst, state) => {
    state.storage.kv.put("refreshToken", `refresh-${name}`);
    state.storage.kv.put("accessToken", {
      token,
      expires: new Date(Date.now() + 3_600_000),
    });
    state.storage.kv.put("credentialsId", `cred-${name}`);
    state.storage.kv.put("grantedScopes", ["https://www.googleapis.com/auth/tasks"]);
    state.storage.kv.put("grantedResources", requestedResources);
  });
  return id.toString();
}

type FakeTask = {
  id: string;
  title: string;
  notes?: string;
  status: "needsAction" | "completed";
  due?: string;
  completed?: string;
  updated: string;
  parent?: string;
  position: string;
  hidden?: boolean;
  etag: string;
  assignmentInfo?: {
    surfaceType?: string;
    linkToTask?: string;
    driveResourceInfo?: { driveFileId?: string };
    spaceInfo?: { space?: string };
  };
};

type FakeList = {
  id: string;
  title: string;
  updated: string;
  etag: string;
  tasks: FakeTask[];
};

function createFakeTasksServer(opts: {
  profilesByToken: Record<string, { sub: string; email: string }>;
  lists: FakeList[];
  defaultListId: string;
  taskPageSize?: number;
  listPageSize?: number;
  failClearWith?: number;
  failPatchWith?: number;
  failCreateListWith?: number;
  failListTaskListsByToken?: Record<string, { status: number; rpcStatus?: string; reason?: string }>;
  refreshedTokenByRefreshToken?: Record<string, string>;
  failPatchUnauthorizedForToken?: string;
  failTokenRefreshRemaining?: Record<string, number>;
  failTokenRefreshPolicyBlocked?: Record<string, string>;
  onTasksListFetch?: (pageToken: string | null) => Promise<void> | void;
  onTaskGet?: (taskId: string) => Promise<void> | void;
  dropResponseAfterDelete?: boolean;
  dropResponseAfterListPatch?: boolean;
  bumpEtagAfterGetForTaskId?: string;
  filterDue?: boolean;
  /** Answers every Tasks write with a 403 for this rate-limit reason, before changing anything. */
  rateLimitWritesWith?: string;
}) {
  let etagCounter = 1;
  let idCounter = 100;
  const requests: Array<{ method: string; path: string; search: string; ifMatch: string | null; body?: unknown }> = [];

  const nextEtag = () => `"etag-${etagCounter++}"`;
  const resolveList = (id: string) =>
    opts.lists.find(list => list.id === (id === "@default" ? opts.defaultListId : id));

  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const auth = headers.get("Authorization")?.replace(/^Bearer\s+/, "") ?? "";
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const refreshToken = params.get("refresh_token") ?? "";
      const policyDetail = opts.failTokenRefreshPolicyBlocked?.[refreshToken];
      if (policyDetail !== undefined) {
        return json({ error: "admin_policy_enforced", error_description: policyDetail }, 400);
      }
      const remaining = opts.failTokenRefreshRemaining?.[refreshToken] ?? 0;
      if (remaining > 0) {
        opts.failTokenRefreshRemaining![refreshToken] = remaining - 1;
        return json({ error: "temporarily_unavailable", error_description: "SECRET_OAUTH_BODY_TEXT" }, 503);
      }
      const nextToken = opts.refreshedTokenByRefreshToken?.[refreshToken];
      if (!nextToken) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: nextToken, expires_in: 3600, token_type: "Bearer" });
    }
    if (url.hostname === "www.googleapis.com" && url.pathname === "/oauth2/v3/userinfo") {
      const profile = opts.profilesByToken[auth];
      if (!profile) return json({ error: "unauthorized" }, 401);
      return json(profile);
    }

    const rawBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.hostname !== "tasks.googleapis.com") {
      return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
    }
    if (method === "PATCH" && opts.failPatchUnauthorizedForToken && auth === opts.failPatchUnauthorizedForToken) {
      return json({ error: { code: 401, status: "UNAUTHENTICATED" } }, 401);
    }
    if (method !== "GET" && opts.rateLimitWritesWith !== undefined) {
      return json({
        error: { code: 403, status: "PERMISSION_DENIED", errors: [{ domain: "usageLimits", reason: opts.rateLimitWritesWith }] },
      }, 403);
    }

    requests.push({
      method,
      path: url.pathname,
      search: url.search,
      ifMatch: headers.get("If-Match"),
      body: rawBody,
    });

    // /tasks/v1/users/@me/lists
    if (url.pathname === "/tasks/v1/users/@me/lists") {
      if (method === "GET") {
        const failure = opts.failListTaskListsByToken?.[auth];
        if (failure) {
          return json({
            error: {
              code: failure.status,
              ...(failure.rpcStatus ? { status: failure.rpcStatus } : {}),
              ...(failure.reason ? { details: [{ reason: failure.reason }] } : {}),
            },
          }, failure.status);
        }
        const all = opts.lists.map(({ id, title, updated, etag }) => ({ id, title, updated, etag }));
        if (opts.listPageSize !== undefined) {
          const start = Number(url.searchParams.get("pageToken") ?? "0");
          const slice = all.slice(start, start + opts.listPageSize);
          const next = start + opts.listPageSize < all.length ? String(start + opts.listPageSize) : undefined;
          return json({ items: slice, ...(next ? { nextPageToken: next } : {}) });
        }
        return json({ items: all });
      }
      if (method === "POST") {
        if (opts.failCreateListWith !== undefined) {
          return json({ error: { code: opts.failCreateListWith, status: "INVALID_ARGUMENT" } }, opts.failCreateListWith);
        }
        const list: FakeList = {
          id: `created-list-${idCounter++}`,
          title: rawBody.title,
          updated: "2026-12-08T12:00:00.000Z",
          etag: nextEtag(),
          tasks: [],
        };
        opts.lists.push(list);
        return json({ id: list.id, title: list.title, updated: list.updated, etag: list.etag });
      }
    }
    // /tasks/v1/users/@me/lists/:listId
    const listMatch = /^\/tasks\/v1\/users\/@me\/lists\/([^/]+)$/.exec(url.pathname);
    if (listMatch) {
      const listId = decodeURIComponent(listMatch[1]!);
      const list = resolveList(listId);
      if (!list) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
      if (method === "GET") {
        return json({ id: list.id, title: list.title, updated: list.updated, etag: list.etag });
      }
      if (method === "PATCH") {
        list.title = rawBody.title ?? list.title;
        list.etag = nextEtag();
        if (opts.dropResponseAfterListPatch) {
          throw new TypeError("Simulated lost network response after list PATCH");
        }
        return json({ id: list.id, title: list.title, updated: list.updated, etag: list.etag });
      }
      if (method === "DELETE") {
        if (list.id === opts.defaultListId) {
          return json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, 400);
        }
        opts.lists = opts.lists.filter(l => l.id !== list.id);
        if (opts.dropResponseAfterDelete) {
          throw new TypeError("Simulated lost network response after list DELETE");
        }
        return new Response(null, { status: 204 });
      }
    }

    // /tasks/v1/lists/:listId/clear
    const clearMatch = /^\/tasks\/v1\/lists\/([^/]+)\/clear$/.exec(url.pathname);
    if (clearMatch && method === "POST") {
      const list = resolveList(decodeURIComponent(clearMatch[1]!));
      if (!list) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
      for (const task of list.tasks) {
        if (task.status === "completed") task.hidden = true;
      }
      if (opts.failClearWith !== undefined) {
        return json({ error: { code: opts.failClearWith, status: "INTERNAL" } }, opts.failClearWith);
      }
      return new Response(null, { status: 204 });
    }

    // /tasks/v1/lists/:listId/tasks
    const tasksMatch = /^\/tasks\/v1\/lists\/([^/]+)\/tasks$/.exec(url.pathname);
    if (tasksMatch) {
      const list = resolveList(decodeURIComponent(tasksMatch[1]!));
      if (!list) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
      if (method === "GET") {
        await opts.onTasksListFetch?.(url.searchParams.get("pageToken"));
        const showCompleted = url.searchParams.get("showCompleted") === "true";
        const showHidden = url.searchParams.get("showHidden") === "true";
        const showAssigned = url.searchParams.get("showAssigned") === "true";
        const updatedMinParam = url.searchParams.get("updatedMin");
        const updatedMinMs = updatedMinParam ? Date.parse(updatedMinParam) : undefined;
        const dueMinParam = opts.filterDue ? url.searchParams.get("dueMin") : null;
        const dueMaxParam = opts.filterDue ? url.searchParams.get("dueMax") : null;
        const dueMinMs = dueMinParam ? Date.parse(dueMinParam) : undefined;
        const dueMaxMs = dueMaxParam ? Date.parse(dueMaxParam) : undefined;
        const items = list.tasks.filter(t => {
          if (t.status === "completed" && !showCompleted) return false;
          if (t.hidden && !showHidden) return false;
          if (t.assignmentInfo && !showAssigned) return false;
          if (updatedMinMs !== undefined && Date.parse(t.updated) < updatedMinMs) return false;
          if (dueMinMs !== undefined && (!t.due || Date.parse(t.due) < dueMinMs)) return false;
          if (dueMaxMs !== undefined && (!t.due || Date.parse(t.due) > dueMaxMs)) return false;
          return true;
        });
        if (opts.taskPageSize !== undefined) {
          const start = Number(url.searchParams.get("pageToken") ?? "0");
          const slice = items.slice(start, start + opts.taskPageSize);
          const next = start + opts.taskPageSize < items.length ? String(start + opts.taskPageSize) : undefined;
          return json({ items: slice, ...(next ? { nextPageToken: next } : {}) });
        }
        return json({ items });
      }
      if (method === "POST") {
        const parent = url.searchParams.get("parent") ?? undefined;
        const created: FakeTask = {
          id: `created-task-${idCounter++}`,
          title: rawBody.title,
          notes: rawBody.notes,
          status: rawBody.status ?? "needsAction",
          due: rawBody.due,
          updated: "2026-12-08T12:00:00.000Z",
          parent,
          position: String(list.tasks.length).padStart(20, "0"),
          etag: nextEtag(),
        };
        list.tasks.push(created);
        return json(created);
      }
    }

    // /tasks/v1/lists/:listId/tasks/:taskId/move
    const moveMatch = /^\/tasks\/v1\/lists\/([^/]+)\/tasks\/([^/]+)\/move$/.exec(url.pathname);
    if (moveMatch && method === "POST") {
      const srcList = resolveList(decodeURIComponent(moveMatch[1]!));
      const taskId = decodeURIComponent(moveMatch[2]!);
      if (!srcList) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
      const task = srcList.tasks.find(t => t.id === taskId);
      if (!task) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
      const ifMatch = headers.get("If-Match");
      if (ifMatch && ifMatch !== task.etag) {
        return json({ error: { code: 412, status: "FAILED_PRECONDITION" } }, 412);
      }
      const destId = url.searchParams.get("destinationTasklist");
      const destList = destId ? resolveList(destId) : srcList;
      if (!destList) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
      if (destList !== srcList) {
        const carried = srcList.tasks.filter(t => t.id === taskId || t.parent === taskId);
        srcList.tasks = srcList.tasks.filter(t => t.id !== taskId && t.parent !== taskId);
        destList.tasks.push(...carried);
      }
      task.parent = url.searchParams.get("parent") ?? undefined;
      task.etag = nextEtag();
      return json(task);
    }

    // /tasks/v1/lists/:listId/tasks/:taskId
    const taskMatch = /^\/tasks\/v1\/lists\/([^/]+)\/tasks\/([^/]+)$/.exec(url.pathname);
    if (taskMatch) {
      const list = resolveList(decodeURIComponent(taskMatch[1]!));
      const taskId = decodeURIComponent(taskMatch[2]!);
      if (!list) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
      const task = list.tasks.find(t => t.id === taskId);
      if (!task) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
      if (method === "GET") {
        const snapshot = { ...task };
        if (opts.onTaskGet) {
          await opts.onTaskGet(task.id);
        }
        if (opts.bumpEtagAfterGetForTaskId === task.id) {
          task.etag = nextEtag();
        }
        return json(snapshot);
      }
      const ifMatch = headers.get("If-Match");
      if (ifMatch && ifMatch !== task.etag) {
        return json({ error: { code: 412, status: "FAILED_PRECONDITION" } }, 412);
      }
      if (method === "PATCH") {
        if (rawBody.title !== undefined) task.title = rawBody.title;
        if (rawBody.notes === null) delete task.notes;
        else if (rawBody.notes !== undefined) task.notes = rawBody.notes;
        if (rawBody.due === null) delete task.due;
        else if (rawBody.due !== undefined) task.due = rawBody.due;
        if (rawBody.status !== undefined) {
          task.status = rawBody.status;
          if (rawBody.status === "completed") {
            task.completed = "2026-12-08T12:00:00.000Z";
          } else {
            delete task.completed;
            task.hidden = false;
          }
        }
        task.etag = nextEtag();
        if (opts.failPatchWith !== undefined) {
          return json({ error: { code: opts.failPatchWith, status: "INTERNAL" } }, opts.failPatchWith);
        }
        return json(task);
      }
      if (method === "DELETE") {
        list.tasks = list.tasks.filter(t => t.id !== taskId && t.parent !== taskId);
        if (opts.dropResponseAfterDelete) {
          throw new TypeError("Simulated lost network response after task DELETE");
        }
        return new Response(null, { status: 204 });
      }
    }

    return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
  });

  return { requests, fetchMock, getLists: () => opts.lists };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

describe("GoogleTasksGatekeeperImpl", () => {
  it("describes bindings generically without provider reads, emits self-contained types, and scopes auto-approvable kinds", async () => {
    const ownerId = await seedAccount("owner-desc", "tok-owner");
    const server = createFakeTasksServer({
      profilesByToken: { "tok-owner": { sub: "sub-owner", email: "owner@example.com" } },
      defaultListId: "list-default",
      lists: [{ id: "list-default", title: "Private List Title", updated: "2026-12-08T00:00:00.000Z", etag: "\"e0\"", tasks: [] }],
    });

    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-desc")) as unknown as TestHooks;
    const acctProps: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-owner" };
    const listProps: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-owner", listId: "list-default" };

    const acctDesc = await hooks.tasksDescribe("acct", "acct-1", acctProps);
    expect(acctDesc.url).toBe("https://tasks.google.com/#");
    expect(acctDesc.tsType).toBe("GoogleTasksSession");
    expect(acctDesc.title).toBe("Google Tasks");

    const listDesc = await hooks.tasksDescribe("list", "list-1", listProps);
    expect(listDesc.url).toBe("https://tasks.google.com/#list/list-default");
    expect(listDesc.tsType).toBe("GoogleTaskList");
    expect(listDesc.title).not.toContain("Private List Title");

    // describe() must never call Google Tasks API (zero pre-observation leakage)
    expect(server.requests).toHaveLength(0);

    const acctTypes = await hooks.tasksGetTypes("acct", "acct-1", acctProps);
    expect(acctTypes).toContain("interface GoogleTasksSession");
    expect(acctTypes).toContain("interface GoogleTaskList");

    const listTypes = await hooks.tasksGetTypes("list", "list-1", listProps);
    expect(listTypes).toContain("interface GoogleTaskList");
    expect(listTypes).not.toContain("interface GoogleTasksSession");

    const acctKinds = (await hooks.tasksGetAutoApprovableActions("acct", "acct-1", acctProps)).map(k => k.tag);
    expect(acctKinds).toEqual(["createTaskLists", "renameTaskLists", "manageTasks", "clearCompletedTasks"]);

    const listKinds = (await hooks.tasksGetAutoApprovableActions("list", "list-1", listProps)).map(k => k.tag);
    expect(listKinds).toEqual(["renameTaskLists", "manageTasks", "clearCompletedTasks"]);
  });

  it("reports tasks/user/<sub> on reads (including empty pages), enforces Strategy A observer verification, and pins subject across reconnects", async () => {
    const ownerId = await seedAccount("owner-obs", "tok-owner");
    const otherId = await seedAccount("other-obs", "tok-other");
    createFakeTasksServer({
      profilesByToken: {
        "tok-owner": { sub: "sub-owner", email: "owner@example.com" },
        "tok-other": { sub: "sub-other", email: "other@example.com" },
      },
      defaultListId: "list-1",
      lists: [{ id: "list-1", title: "My Tasks", updated: "2026-12-08T00:00:00.000Z", etag: "\"e1\"", tasks: [] }],
    });

    const hooksStub = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-obs"));
    const hooks = hooksStub as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-owner", listId: "list-1" };
    await hooks.tasksStartSession("tasks-obs", "tasks-obs-1", props, "q-obs");

    {
      using list = await hooks.openTaskListSession("tasks-obs", "tasks-obs-1", props, "q-obs") as GoogleTaskList & Disposable;
      using cursor = await list.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
      const firstPage = await cursor.next();
      expect(firstPage).toBeNull();
    }

    const { observations } = await runInDurableObject(hooksStub, inst => (inst as unknown as TestHooks).readQueue("q-obs"));
    expect(observations.length).toBeGreaterThanOrEqual(1);
    for (const obs of observations) {
      expect(obs.subresources).toEqual(["tasks/user/sub-owner"]);
      expect(obs.containsRestrictedData).toBeUndefined();
    }

    // Observer verification admits same sub, denies different sub, throws on unknown namespace
    const verified = await hooks.tasksVerifyObserverAccess(
      "tasks-obs", "tasks-obs-1", props,
      [
        { id: "obs-owner", userObjectId: ownerId },
        { id: "obs-other", userObjectId: otherId },
      ],
      ["tasks/user/sub-owner"],
    );
    expect(verified).toEqual({ allowedObserverIds: ["obs-owner"] });

    await expect(Promise.resolve(hooks.tasksVerifyObserverAccess(
      "tasks-obs", "tasks-obs-1", props,
      [{ id: "obs-owner", userObjectId: ownerId }],
      ["gmail/user/sub-owner"],
    ))).rejects.toThrow(/Google Tasks subresource/);

    expect(await hooks.tasksGetHistoricalSubresources("tasks-obs", "tasks-obs-1", props)).toEqual([]);

    // Simulate reconnect swapping the UserAccount to a different Google account's token!
    await runInDurableObject(testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)), async (_inst, state) => {
      state.storage.kv.put("accessToken", {
        token: "tok-other",
        expires: new Date(Date.now() + 3_600_000),
      });
      state.storage.kv.put("credentialsId", "cred-swapped");
    });

    {
      using list = await hooks.openTaskListSession("tasks-obs", "tasks-obs-1", props, "q-obs") as GoogleTaskList & Disposable;
      await expect(Promise.resolve(list.getMetadata())).rejects.toThrow(/different Google account/);
    }
  });

  it("pins subject at mint time so a reconnect before first read cannot retarget the binding, and enforces recorded grants", async () => {
    const listOnlyUserId = await seedAccount("mint-list-only", "tok-owner", [
      "https://tasks.google.com/#list/:listId",
    ]);
    const server = createFakeTasksServer({
      profilesByToken: {
        "tok-owner": { sub: "sub-owner", email: "owner@example.com" },
        "tok-other": { sub: "sub-other", email: "other@example.com" },
      },
      defaultListId: "list-1",
      lists: [{ id: "list-1", title: "My Tasks", updated: "2026-12-08T00:00:00.000Z", etag: "\"e1\"", tasks: [] }],
    });

    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-mint")) as unknown as TestHooks;

    // Exact grant enforcement: list-only cannot mint account, account-only cannot mint list.
    await expect(Promise.resolve(
      hooks.tasksMintBinding("mint-denied", "mint-denied-1", listOnlyUserId, "https://tasks.google.com/#", "q-denied"),
    )).rejects.toThrow(/has not granted access/);

    const accountOnlyUserId = await seedAccount("mint-account-only", "tok-owner", [
      "https://tasks.google.com/#",
    ]);
    await expect(Promise.resolve(
      hooks.tasksMintBinding("mint-list-denied", "mint-list-denied-1", accountOnlyUserId, "https://tasks.google.com/#list/list-1", "q-list-denied"),
    )).rejects.toThrow(/has not granted access/);

    // Mint a task-list binding while connected as sub-owner (no reads performed on the facet yet!).
    await hooks.tasksMintBinding(
      "mint-swap", "mint-swap-1", listOnlyUserId, "https://tasks.google.com/#list/list-1", "q-mint-swap",
    );
    expect(server.requests).toHaveLength(0);

    // Reconnect UserAccount to a different Google account BEFORE the binding's first read.
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(listOnlyUserId)),
      async (_inst, state) => {
        state.storage.kv.put("accessToken", {
          token: "tok-other",
          expires: new Date(Date.now() + 3_600_000),
        });
        state.storage.kv.put("credentialsId", "cred-swapped-before-read");
      },
    );

    // First read MUST fail closed without retargeting or contacting Google Tasks API.
    using list = await hooks.openMintedTaskListSession("mint-swap", "q-mint-swap") as GoogleTaskList & Disposable;
    await expect(Promise.resolve(list.getMetadata())).rejects.toThrow(/different Google account/);
    expect(server.requests).toHaveLength(0);
  });

  it("enforces auto-approval verdicts, ETag TOCTOU checks, note-clearing/assigned rules, clearCompleted, and cross-list moveTask", async () => {
    const ownerId = await seedAccount("owner-act", "tok-owner");
    const server = createFakeTasksServer({
      profilesByToken: { "tok-owner": { sub: "sub-owner", email: "owner@example.com" } },
      defaultListId: "list-default",
      lists: [
        {
          id: "list-default",
          title: "My Tasks",
          updated: "2026-12-08T00:00:00.000Z",
          etag: "\"el1\"",
          tasks: [
            {
              id: "task-personal",
              title: "Buy milk",
              notes: "2% organic",
              status: "needsAction",
              updated: "2026-12-08T00:00:00.000Z",
              position: "00000000000000000001",
              etag: "\"et1\"",
            },
            {
              id: "task-assigned",
              title: "Review Q4 Doc",
              status: "needsAction",
              updated: "2026-12-08T00:00:00.000Z",
              position: "00000000000000000002",
              etag: "\"et2\"",
              assignmentInfo: {
                surfaceType: "DOCUMENT",
                linkToTask: "https://docs.google.com/document/d/doc-99/edit",
                driveResourceInfo: { driveFileId: "doc-99" },
              },
            },
            {
              id: "task-child",
              title: "Subtask",
              status: "needsAction",
              parent: "task-personal",
              updated: "2026-12-08T00:00:00.000Z",
              position: "00000000000000000003",
              etag: "\"et3\"",
            },
          ],
        },
        {
          id: "list-work",
          title: "Work",
          updated: "2026-12-08T00:00:00.000Z",
          etag: "\"el2\"",
          tasks: [],
        },
      ],
    });

    const hooksStub = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-act"));
    const hooks = hooksStub as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-owner" };
    await hooks.tasksStartSession("tasks-act", "tasks-act-1", props, "q-act");

    using session = await hooks.openTasksAccountSession("tasks-act", "tasks-act-1", props, "q-act") as GoogleTasksSession & Disposable;

    // 1. Personal task non-note-clearing update -> autoApprovable: true
    using defList = await session.getDefaultList() as GoogleTaskList & Disposable;
    using personalTask = await defList.getTask("task-personal") as GoogleTask & Disposable;
    await personalTask.update({ title: "Buy oat milk" });

    // 2. Clearing non-empty notes -> autoApprovable: false (Rule 1)
    await personalTask.update({ notes: null });

    // 3. Assigned task completion -> autoApprovable: false (Rule 2)
    using assignedTask = await defList.getTask("task-assigned") as GoogleTask & Disposable;
    await assignedTask.complete();

    // 4. clearCompleted -> autoApprovable: true
    await defList.clearCompleted();

    // 5. move with empty target rejected; move({ afterTaskId: null }) preserves parentId
    using childTask = await defList.getTask("task-child") as GoogleTask & Disposable;
    await expect(Promise.resolve(childTask.move({}))).rejects.toThrow(/parentId.*afterTaskId/);
    await childTask.move({ afterTaskId: null });
    // 6. Another personal update on task-child that we will race into an assigned task before apply (TOCTOU test)
    await childTask.update({ title: "Should fail TOCTOU" });

    // 7. Same-list moveTask rejected; cross-list moveTask queues move without returning a premature handle
    await expect(Promise.resolve(
      session.moveTask("list-default", "task-personal", "list-default"),
    )).rejects.toThrow(/different lists/);
    await session.moveTask("list-default", "task-personal", "list-work");
    // 8. Both deleteList("@default") and concrete default list ID are rejected before staging
    await expect(Promise.resolve(session.deleteList("@default"))).rejects.toThrow(/@default/);
    await expect(Promise.resolve(session.deleteList("list-default"))).rejects.toThrow(/default Google Tasks list/);

    const { submissions } = await runInDurableObject(hooksStub, inst => (inst as unknown as TestHooks).readQueue("q-act"));
    expect(submissions).toHaveLength(7);

    // Verify exact autoApprovable verdicts and neutral previews (no provider facts or resolved default list ID)
    expect(submissions[0]!.description.autoApprovable).toBe(true);
    expect(submissions[0]!.description.actionKind?.tag).toBe("manageTasks");
    expect(submissions[0]!.description.description).not.toContain("2% organic");
    expect(submissions[0]!.description.description).toContain("the default list");
    expect(submissions[0]!.description.description).not.toContain("list-default");

    expect(submissions[1]!.description.autoApprovable).toBe(false); // clearing notes (statically manual)
    expect(submissions[1]!.description.description).not.toContain("existing notes");
    expect(submissions[2]!.description.autoApprovable).toBe(false); // assigned task
    expect(submissions[2]!.description.description).not.toContain("shared Google Workspace");
    expect(submissions[3]!.description.autoApprovable).toBe(true); // clearCompleted
    expect(submissions[4]!.description.autoApprovable).toBe(true);  // personal move
    expect(submissions[5]!.description.autoApprovable).toBe(true);  // personal update (pre-race)
    expect(submissions[6]!.description.autoApprovable).toBe(true);  // personal cross-list move

    // Apply action 0 (personal title update) -> sends If-Match header and updates title
    await hooks.tasksApplyAction("tasks-act", "tasks-act-1", props, submissions[0]!.actionId);
    const patchReq = server.requests.find(r => r.method === "PATCH" && r.path.endsWith("/tasks/task-personal"));
    expect(patchReq?.ifMatch).toBe("\"et1\"");
    expect(server.getLists()[0]!.tasks.find(t => t.id === "task-personal")?.title).toBe("Buy oat milk");

    // Reject actions 1..3 (note-clear, assigned edit, clearCompleted) so the rest apply in order.
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[1]!.actionId);
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[2]!.actionId);
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[3]!.actionId);

    // Apply action 4 (child move with omitted parentId) -> preserves parent=task-personal in query
    await hooks.tasksApplyAction("tasks-act", "tasks-act-1", props, submissions[4]!.actionId);
    const childMoveReq = server.requests.find(r => r.method === "POST" && r.path.endsWith("/tasks/task-child/move"));
    expect(new URLSearchParams(childMoveReq?.search).get("parent")).toBe("task-personal");

    // Race task-child into an assigned task before applying auto-approved action 5 -> MUST fail closed
    const liveChild = server.getLists()[0]!.tasks.find(t => t.id === "task-child")!;
    liveChild.assignmentInfo = { surfaceType: "DOCUMENT", driveResourceInfo: { driveFileId: "doc-race" } };
    const patchCountBefore = server.requests.filter(r => r.method === "PATCH").length;
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-act", "tasks-act-1", props, submissions[5]!.actionId),
    )).rejects.toThrow(/explicit approval/);
    expect(server.requests.filter(r => r.method === "PATCH")).toHaveLength(patchCountBefore);

    // Once the failed action 5 is rejected, action 6 (cross-list moveTask) moves task-personal
    // along with its subtask task-child to list-work.
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[5]!.actionId);
    await hooks.tasksApplyAction("tasks-act", "tasks-act-1", props, submissions[6]!.actionId);
    await using workList = await session.getList("list-work") as GoogleTaskList & Disposable;
    await using movedHandle = await workList.getTask("task-personal") as GoogleTask & Disposable;
    const movedMeta: GoogleTaskInfo = await movedHandle.getMetadata();
    expect(movedMeta.listId).toBe("list-work");
    expect(movedMeta.id).toBe("task-personal");
    expect(movedMeta.title).toBe("Buy oat milk");
    await using movedChild = await workList.getTask("task-child") as GoogleTask & Disposable;
    const movedChildMeta: GoogleTaskInfo = await movedChild.getMetadata();
    expect(movedChildMeta.listId).toBe("list-work");
    expect(movedChildMeta.parentId).toBe("task-personal");
    await expect(Promise.resolve(defList.getTask("task-child"))).rejects.toThrow();
    // Reject remaining unapplied action cleanly
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[5]!.actionId);
  });

  it("fences open cursors and queued actions against reconnects, requires live Tasks scope for observers, retries denied cursor pages, handles 412 races, and marks ambiguous clearCompleted unknown", async () => {
    const ownerId = await seedAccount("owner-edge", "tok-owner");
    const identityOnlySameSubId = await seedAccount("owner-identity-only", "tok-owner-id-only", []);
    // Drop Tasks OAuth scope on the same-subject identity-only observer account.
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(identityOnlySameSubId)),
      async (_inst, state) => {
        state.storage.kv.put("grantedScopes", ["openid", "email"]);
      },
    );

    const server = createFakeTasksServer({
      profilesByToken: {
        "tok-owner": { sub: "sub-owner", email: "owner@example.com" },
        "tok-owner-2": { sub: "sub-owner", email: "owner@example.com" },
        "tok-owner-id-only": { sub: "sub-owner", email: "owner@example.com" },
      },
      defaultListId: "list-edge",
      taskPageSize: 1,
      failClearWith: 500,
      bumpEtagAfterGetForTaskId: "t-race",
      lists: [{
        id: "list-edge",
        title: "Edge List",
        updated: "2026-12-08T00:00:00.000Z",
        etag: "\"le1\"",
        tasks: [
          {
            id: "t-1", title: "Page 1 task", status: "needsAction",
            updated: "2026-12-08T00:00:00.000Z", position: "00000000000000000001", etag: "\"e1\"",
          },
          {
            id: "t-race", title: "Page 2 task", status: "needsAction",
            updated: "2026-12-08T00:00:00.000Z", position: "00000000000000000002", etag: "\"e2\"",
          },
        ],
      }],
    });

    const hooksStub = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-edge"));
    const hooks = hooksStub as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = {
      userObjectId: ownerId, accountSubject: "sub-owner", listId: "list-edge",
    };
    await hooks.tasksStartSession("tasks-edge", "tasks-edge-1", props, "q-edge");

    // 1. Same-subject observer without live Tasks OAuth scope MUST be denied.
    const verified = await hooks.tasksVerifyObserverAccess(
      "tasks-edge", "tasks-edge-1", props,
      [
        { id: "owner-full", userObjectId: ownerId },
        { id: "owner-id-only", userObjectId: identityOnlySameSubId },
      ],
      ["tasks/user/sub-owner"],
    );
    expect(verified).toEqual({ allowedObserverIds: ["owner-full"] });

    using list = await hooks.openTaskListSession("tasks-edge", "tasks-edge-1", props, "q-edge") as GoogleTaskList & Disposable;

    // 2. Denied observation on cursor page 1 must NOT advance past page 1; retry returns page 1.
    using cursor = await list.listTasks({ maxResults: 1 }) as Cursor<GoogleTaskInfo> & Disposable;
    await runInDurableObject(hooksStub, inst => (inst as unknown as TestHooks).failNextObservation("q-edge", "List Google tasks"));
    await expect(Promise.resolve(cursor.next())).rejects.toThrow(/denied by the test/);
    const page1 = await cursor.next();
    expect(page1?.map(t => t.id)).toEqual(["t-1"]);

    // 3. Submit a 412-raced update and an ambiguous 500 clearCompleted, plus a fenced rename before reconnect.
    using raceTask = await list.getTask("t-race") as GoogleTask & Disposable;
    await raceTask.update({ title: "Will hit 412" });
    await list.clearCompleted();
    await list.rename("Queued before reconnect");

    const { submissions } = await runInDurableObject(hooksStub, inst => (inst as unknown as TestHooks).readQueue("q-edge"));
    expect(submissions).toHaveLength(3);

    // 3a. Actual 412 Precondition Failed between apply-time GET and PATCH fails terminally.
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-edge", "tasks-edge-1", props, submissions[0]!.actionId),
    )).rejects.toThrow(/changed before this action could apply/);
    await hooks.tasksRejectAction("tasks-edge", "tasks-edge-1", props, submissions[0]!.actionId);

    // 3b. clearCompleted returns 500 after applying on server -> ActionOutcomeUnknownError and refuses replay.
    const clearCallsBefore = server.requests.filter(r => r.path.endsWith("/clear")).length;
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-edge", "tasks-edge-1", props, submissions[1]!.actionId),
    )).rejects.toThrow(/uncertain outcome/);
    expect(server.requests.filter(r => r.path.endsWith("/clear"))).toHaveLength(clearCallsBefore + 1);
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-edge", "tasks-edge-1", props, submissions[1]!.actionId),
    )).rejects.toThrow(/failed|uncertain|Reject/i);
    expect(server.requests.filter(r => r.path.endsWith("/clear"))).toHaveLength(clearCallsBefore + 1);
    await hooks.tasksRejectAction("tasks-edge", "tasks-edge-1", props, submissions[1]!.actionId);

    // 4. Reconnect UserAccount (same sub, new credentialsId, still has grant) -> fenced queued rename MUST fail!
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("accessToken", { token: "tok-owner-2", expires: new Date(Date.now() + 3_600_000) });
        state.storage.kv.put("credentialsId", "cred-reconnected");
      },
    );
    const patchListsBefore = server.requests.filter(r => r.method === "PATCH" && r.path.includes("/users/@me/lists/")).length;
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-edge", "tasks-edge-1", props, submissions[2]!.actionId),
    )).rejects.toThrow(/replaced/);
    expect(server.requests.filter(r => r.method === "PATCH" && r.path.includes("/users/@me/lists/"))).toHaveLength(patchListsBefore);
    await hooks.tasksRejectAction("tasks-edge", "tasks-edge-1", props, submissions[2]!.actionId);

    // 5. Drop Tasks grant on same-subject reconnect while cursor is ALREADY open -> next page MUST fail without hitting Google!
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("grantedResources", []);
        state.storage.kv.put("credentialsId", "cred-dropped-grant");
      },
    );
    const tasksGetsBefore = server.requests.filter(r => r.method === "GET" && r.path.endsWith("/tasks")).length;
    await expect(Promise.resolve(cursor.next())).rejects.toThrow(/has not granted access/);
    expect(server.requests.filter(r => r.method === "GET" && r.path.endsWith("/tasks"))).toHaveLength(tasksGetsBefore);
  });

  it("rechecks credential generation after paused observation authorization before returning data or advancing a cursor", async () => {
    const listPattern = "https://tasks.google.com/#list/:listId";
    const ownerId = await seedAccount("owner-pause", "tok-pause-1", [listPattern]);
    createFakeTasksServer({
      profilesByToken: {
        "tok-pause-1": { sub: "sub-owner", email: "owner@example.com" },
        "tok-pause-2": { sub: "sub-owner", email: "owner@example.com" },
      },
      defaultListId: "list-1",
      taskPageSize: 1,
      lists: [
        {
          id: "list-1",
          title: "Paused Fence List",
          updated: "2026-12-08T00:00:00.000Z",
          etag: "\"l1\"",
          tasks: [
            {
              id: "t1",
              title: "First task",
              status: "needsAction",
              updated: "2026-12-08T00:00:00.000Z",
              position: "00000000000000000001",
              etag: "\"e1\"",
            },
            {
              id: "t2",
              title: "Second task",
              status: "needsAction",
              updated: "2026-12-08T00:00:00.000Z",
              position: "00000000000000000002",
              etag: "\"e2\"",
            },
          ],
        },
      ],
    });

    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-pause")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = {
      userObjectId: ownerId,
      accountSubject: "sub-owner",
      listId: "list-1",
    };
    await hooks.tasksStartSession("tasks-pause", "tasks-pause-1", props, "q-pause");
    await using list = await hooks.openTaskListSession("tasks-pause", "tasks-pause-1", props, "q-pause") as GoogleTaskList & Disposable;

    // 1. Pause getMetadata() during observation authorization, drop the grant, then release -> must reject.
    await hooks.pauseObservation("q-pause", "Read Google task list metadata");
    const metaPromise = Promise.resolve(list.getMetadata());
    await hooks.waitForPausedObservation("q-pause");
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("grantedResources", []);
        state.storage.kv.put("credentialsId", "cred-pause-revoked-1");
      },
    );
    await hooks.releasePausedObservation("q-pause");
    await expect(metaPromise).rejects.toThrow(/has not granted access/);

    // Restore grant under a fresh credential generation so we can open a cursor and test cursor fencing.
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("grantedResources", [listPattern]);
        state.storage.kv.put("accessToken", { token: "tok-pause-2", expires: new Date(Date.now() + 3_600_000) });
        state.storage.kv.put("credentialsId", "cred-pause-restored-1");
      },
    );

    // 2. Pause cursor.next() during observation authorization, drop the grant, then release ->
    // must reject without returning the page AND without advancing the cursor.
    await using cursor = await list.listTasks({ maxResults: 1 }) as Cursor<GoogleTaskInfo> & Disposable;
    await hooks.pauseObservation("q-pause", "List Google tasks");
    const pagePromise = Promise.resolve(cursor.next());
    await hooks.waitForPausedObservation("q-pause");
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("grantedResources", []);
        state.storage.kv.put("credentialsId", "cred-pause-revoked-2");
      },
    );
    await hooks.releasePausedObservation("q-pause");
    await expect(pagePromise).rejects.toThrow(/has not granted access/);

    // Restore grant under a new credential generation: the old cursor stays pinned/closed so it
    // cannot disclose rows buffered under the prior generation, and a fresh cursor starts at "t1".
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("grantedResources", [listPattern]);
        state.storage.kv.put("credentialsId", "cred-pause-restored-2");
      },
    );
    await expect(Promise.resolve(cursor.next())).rejects.toThrow(/credentials changed/);

    await using freshCursor = await list.listTasks({ maxResults: 1 }) as Cursor<GoogleTaskInfo> & Disposable;
    expect((await freshCursor.next())?.map(t => t.id)).toEqual(["t1"]);

    // 3. Same-grant reconnect (new credentialsId) during paused observation authorization ->
    // rejects with credential-change error and closes the walk without disclosing buffered "t2".
    await hooks.pauseObservation("q-pause", "List Google tasks");
    const page2Promise = Promise.resolve(freshCursor.next());
    await hooks.waitForPausedObservation("q-pause");
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("credentialsId", "cred-pause-reconnected-3");
      },
    );
    await hooks.releasePausedObservation("q-pause");
    await expect(page2Promise).rejects.toThrow(/credentials changed/);
    await expect(Promise.resolve(freshCursor.next())).rejects.toThrow(/credentials changed/);
  });

  it("probes Google Tasks live for observers, inspects resolved provisional handles, prevents PATCH replay on ambiguous failure, covers provisional lifecycle + cascade, and fences multi-page cursor reconnects", async () => {
    const ownerId = await seedAccount("owner-p2", "tok-p2-ok");
    const revokedTokenId = await seedAccount("owner-p2-revoked-scope", "tok-p2-403");
    const outageTokenId = await seedAccount("owner-p2-outage", "tok-p2-503");
    const otherOutageTokenId = await seedAccount("owner-p2-other-outage", "tok-p2-other-503");

    let triggerReconnectAfterPage1 = false;
    const lists: FakeList[] = [
      {
        id: "list-main",
        title: "Main",
        updated: "2026-12-08T00:00:00.000Z",
        etag: "\"m0\"",
        tasks: [
          {
            id: "t-old",
            title: "Filtered out on page 1",
            status: "needsAction",
            due: "2026-01-01T00:00:00.000Z",
            updated: "2026-12-08T00:00:00.000Z",
            position: "00000000000000000001",
            etag: "\"e-old\"",
          },
          {
            id: "t-match",
            title: "Matches on page 2",
            status: "needsAction",
            due: "2026-12-20T00:00:00.000Z",
            updated: "2026-12-08T00:00:00.000Z",
            position: "00000000000000000002",
            etag: "\"e-match\"",
          },
          {
            id: "t-patch",
            title: "Task to patch",
            status: "needsAction",
            due: "2026-01-02T00:00:00.000Z",
            updated: "2026-12-08T00:00:00.000Z",
            position: "00000000000000000003",
            etag: "\"e-patch\"",
          },
        ],
      },
    ];
    let failPatchWith: number | undefined;
    let failCreateListWith: number | undefined;
    const server = createFakeTasksServer({
      profilesByToken: {
        "tok-p2-ok": { sub: "sub-p2", email: "p2@example.com" },
        "tok-p2-403": { sub: "sub-p2", email: "p2@example.com" },
        "tok-p2-503": { sub: "sub-p2", email: "p2@example.com" },
        "tok-p2-other-503": { sub: "sub-other", email: "other@example.com" },
      },
      defaultListId: "list-main",
      taskPageSize: 1,
      lists,
      failListTaskListsByToken: {
        "tok-p2-403": { status: 403, rpcStatus: "PERMISSION_DENIED", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" },
        "tok-p2-503": { status: 503, rpcStatus: "UNAVAILABLE" },
        "tok-p2-other-503": { status: 503, rpcStatus: "UNAVAILABLE" },
      },
      get failPatchWith() { return failPatchWith; },
      get failCreateListWith() { return failCreateListWith; },
      onTasksListFetch: async pageToken => {
        if (triggerReconnectAfterPage1 && pageToken === "1") {
          triggerReconnectAfterPage1 = false;
          await runInDurableObject(
            testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
            async (_inst, state) => {
              state.storage.kv.put("credentialsId", "cred-p2-mid-cursor-reconnect");
            },
          );
        }
      },
    });

    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-p2")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-p2" };
    await hooks.tasksStartSession("tasks-p2", "tasks-p2-1", props, "q-p2");

    // 1. Live Tasks observer probe: 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT denies even when UserInfo succeeds.
    const deniedScope = await hooks.tasksVerifyObserverAccess(
      "tasks-p2", "tasks-p2-1", props,
      [
        { id: "ok", userObjectId: ownerId },
        { id: "scope-revoked", userObjectId: revokedTokenId },
      ],
      ["tasks/user/sub-p2"],
    );
    expect(deniedScope.allowedObserverIds).toEqual(["ok"]);
    // Indeterminate 503 propagates instead of caching a false denial.
    await expect(Promise.resolve(hooks.tasksVerifyObserverAccess(
      "tasks-p2", "tasks-p2-1", props,
      [{ id: "outage", userObjectId: outageTokenId }],
      ["tasks/user/sub-p2"],
    ))).rejects.toThrow(/503/);
    // Another Google account is denied on UserInfo alone, so a Tasks outage cannot hold up its denial.
    const deniedOther = await hooks.tasksVerifyObserverAccess(
      "tasks-p2", "tasks-p2-1", props,
      [{ id: "other", userObjectId: otherOutageTokenId }],
      ["tasks/user/sub-p2"],
    );
    expect(deniedOther.allowedObserverIds).toEqual([]);

    await using session = await hooks.openTasksAccountSession("tasks-p2", "tasks-p2-1", props, "q-p2") as GoogleTasksSession & Disposable;

    // 2. Provisional lifecycle: createList -> createTask -> createSubtask -> cross-list moveTask.
    await using newList = await session.createList("Sprint List") as GoogleTaskList & Disposable;
    await using createdTask = await newList.createTask({ title: "Parent Task" }) as GoogleTask & Disposable;
    await using createdSubtask = await createdTask.createSubtask({ title: "Child Task" }) as GoogleTask & Disposable;
    expect(createdSubtask).toBeDefined();
    const { submissions: s1 } = await hooks.readQueue("q-p2");
    expect(s1).toHaveLength(3);
    for (const sub of s1) {
      await hooks.tasksApplyAction("tasks-p2", "tasks-p2-1", props, sub.actionId);
    }
    const createdListId = lists.find(l => l.title === "Sprint List")!.id;
    const parentTask = lists.find(l => l.id === createdListId)!.tasks.find(t => t.title === "Parent Task")!;
    const childTask = lists.find(l => l.id === createdListId)!.tasks.find(t => t.title === "Child Task")!;
    expect(childTask.parent).toBe(parentTask.id);

    // 3. Resolved provisional list handle MUST still inspect a live assigned task before choosing verdict.
    lists.find(l => l.id === createdListId)!.tasks.push({
      id: "task-assigned-in-new-list",
      title: "Shared Doc Action Item",
      status: "needsAction",
      updated: "2026-12-08T00:00:00.000Z",
      position: "00000000000000000009",
      etag: "\"e-asgn\"",
      assignmentInfo: { surfaceType: "DOCUMENT", linkToTask: "https://docs.google.com/document/d/d1/edit" },
    });
    await using assignedViaProvisionalList = await newList.getTask("task-assigned-in-new-list") as GoogleTask & Disposable;
    await assignedViaProvisionalList.complete();
    // 4. Cross-list moveTask from newly created list back to list-main.
    await session.moveTask(createdListId, parentTask.id, "list-main");

    const { submissions: s2 } = await hooks.readQueue("q-p2");
    expect(s2[3]!.description.autoApprovable).toBe(false);
    expect(s2[4]!.description.autoApprovable).toBe(true);
    await hooks.tasksRejectAction("tasks-p2", "tasks-p2-1", props, s2[3]!.actionId);
    await hooks.tasksApplyAction("tasks-p2", "tasks-p2-1", props, s2[4]!.actionId);
    expect(lists.find(l => l.id === "list-main")!.tasks.some(t => t.id === parentTask.id)).toBe(true);
    expect(lists.find(l => l.id === "list-main")!.tasks.some(t => t.id === childTask.id)).toBe(true);
    // 5. PATCH returning 500 after applying on server -> ActionOutcomeUnknownError and refuses replay.
    failPatchWith = 500;
    await using mainList = await session.getList("list-main") as GoogleTaskList & Disposable;
    await using patchTask = await mainList.getTask("t-patch") as GoogleTask & Disposable;
    await patchTask.complete();
    const { submissions: s3 } = await hooks.readQueue("q-p2");
    const patchActionId = s3[s3.length - 1]!.actionId;
    const patchesBefore = server.requests.filter(r => r.method === "PATCH" && r.path.endsWith("/t-patch")).length;
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-p2", "tasks-p2-1", props, patchActionId),
    )).rejects.toThrow(/uncertain outcome/);
    expect(server.requests.filter(r => r.method === "PATCH" && r.path.endsWith("/t-patch"))).toHaveLength(patchesBefore + 1);
    // Retry MUST NOT send a second PATCH with a fresh ETag.
    failPatchWith = undefined;
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-p2", "tasks-p2-1", props, patchActionId),
    )).rejects.toThrow(/failed|uncertain|Reject/i);
    expect(server.requests.filter(r => r.method === "PATCH" && r.path.endsWith("/t-patch"))).toHaveLength(patchesBefore + 1);
    await hooks.tasksRejectAction("tasks-p2", "tasks-p2-1", props, patchActionId);

    // 6. Failed createList strands its dependent createTask (rejection cascade).
    failCreateListWith = 400;
    await using doomedList = await session.createList("Bad List") as GoogleTaskList & Disposable;
    await using doomedTask = await doomedList.createTask({ title: "Dependent Task" }) as GoogleTask & Disposable;
    expect(doomedTask).toBeDefined();
    const { submissions: s4 } = await hooks.readQueue("q-p2");
    const createListId = s4[s4.length - 2]!.actionId;
    const depTaskId = s4[s4.length - 1]!.actionId;
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-p2", "tasks-p2-1", props, createListId),
    )).rejects.toThrow(/rejected/);
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-p2", "tasks-p2-1", props, depTaskId),
    )).rejects.toThrow(/needed action|did not complete/i);
    await hooks.tasksRejectAction("tasks-p2", "tasks-p2-1", props, depTaskId);
    await hooks.tasksRejectAction("tasks-p2", "tasks-p2-1", props, createListId);
    failCreateListWith = undefined;

    // 7. Reconnect between page 1 (filtered empty by dueMin) and page 2 inside ONE cursor.next() rejects
    // and keeps the pinned walk closed; opening a fresh cursor under the new generation returns t-match.
    await using filteredCursor = await mainList.listTasks({ dueMin: "2026-12-01" }) as Cursor<GoogleTaskInfo> & Disposable;
    triggerReconnectAfterPage1 = true;
    await expect(Promise.resolve(filteredCursor.next())).rejects.toThrow(/credentials changed/);
    await expect(Promise.resolve(filteredCursor.next())).rejects.toThrow(/credentials changed/);
    await using freshFiltered = await mainList.listTasks({ dueMin: "2026-12-01" }) as Cursor<GoogleTaskInfo> & Disposable;
    expect((await freshFiltered.next())?.map(t => t.id)).toEqual(["t-match"]);
    expect(await freshFiltered.next()).toBeNull();
  });

  it("supports TasksConfiguratorUI listing across all pages, generation invalidation, and grant gating", async () => {
    const manyLists: FakeList[] = [
      { id: "list-def", title: "My Tasks", updated: "2026-12-08T00:00:00.000Z", etag: "\"c0\"", tasks: [] },
      { id: "list-proj", title: "Project Alpha", updated: "2026-12-08T00:00:00.000Z", etag: "\"c1\"", tasks: [] },
      { id: "list-tail", title: "Zeta Backlog", updated: "2026-12-08T00:00:00.000Z", etag: "\"c2\"", tasks: [] },
    ];
    const server = createFakeTasksServer({
      profilesByToken: { "tok-cfg": { sub: "sub-cfg", email: "cfg@example.com" } },
      defaultListId: "list-def",
      listPageSize: 1,
      lists: manyLists,
    });

    let currentCredId: string | undefined = "cred-1";
    let granted = true;
    const ui = new TasksConfiguratorUI(
      async () => {
        if (!granted || !currentCredId) throw new Error("This Google account has not granted access.");
        return {
          token: { token: "tok-cfg", expires: new Date(Date.now() + 3_600_000) },
          credentialsId: currentCredId,
        };
      },
      async () => currentCredId,
    );

    expect(await ui.getDefaultTaskListId()).toBe("list-def");
    expect(await ui.hasTaskList("list-proj")).toBe(true);
    expect(await ui.hasTaskList("missing")).toBe(false);
    expect(await ui.hasTaskList("@default")).toBe(false);

    // Follows pagination across all pages and searches across the full set.
    const all = await ui.listTaskLists("");
    expect(all).toEqual([
      { value: "list-def", title: "My Tasks", subtitle: "Default list" },
      { value: "list-proj", title: "Project Alpha" },
      { value: "list-tail", title: "Zeta Backlog" },
    ]);
    expect(await ui.listTaskLists("zeta")).toEqual([{ value: "list-tail", title: "Zeta Backlog" }]);

    // Reconnect invalidates cached list titles immediately.
    manyLists[1]!.title = "Renamed After Reconnect";
    currentCredId = "cred-2";
    expect(await ui.listTaskLists("renamed")).toEqual([
      { value: "list-proj", title: "Renamed After Reconnect" },
    ]);

    // Lists with one name show their IDs' tails, or whole IDs where the tails match too, so the
    // user can tell which one they grant.
    manyLists[1]!.title = "Backlog";
    manyLists[2]!.title = "Backlog";
    manyLists.push(
      { id: "a12345678", title: "Notes", updated: "2026-12-08T00:00:00.000Z", etag: "\"c3\"", tasks: [] },
      { id: "b12345678", title: "Notes", updated: "2026-12-08T00:00:00.000Z", etag: "\"c4\"", tasks: [] },
    );
    currentCredId = "cred-3";
    expect(await ui.listTaskLists("")).toEqual([
      { value: "list-def", title: "My Tasks", subtitle: "Default list" },
      { value: "list-proj", title: "Backlog", subtitle: "…ist-proj" },
      { value: "list-tail", title: "Backlog", subtitle: "…ist-tail" },
      { value: "a12345678", title: "Notes", subtitle: "a12345678" },
      { value: "b12345678", title: "Notes", subtitle: "b12345678" },
    ]);

    // Ungranted account cannot enumerate lists.
    granted = false;
    const listCallsBefore = server.requests.filter(r => r.path === "/tasks/v1/users/@me/lists").length;
    await expect(ui.listTaskLists("")).rejects.toThrow(/has not granted access/);
    expect(server.requests.filter(r => r.path === "/tasks/v1/users/@me/lists")).toHaveLength(listCallsBefore);
  });

  it("simulates pending list/task mutations, provisional reads, cross-list moves, reopened filters, and caches @default per generation", async () => {
    const ownerId = await seedAccount("owner-sim", "tok-sim-1");
    const lists: FakeList[] = [
      {
        id: "list-def",
        title: "My Tasks",
        updated: "2026-12-08T00:00:00.000Z",
        etag: "\"l-def\"",
        tasks: [
          {
            id: "t-open",
            title: "Open task",
            notes: "Keep me",
            status: "needsAction",
            updated: "2026-12-08T00:00:00.000Z",
            position: "00000000000000000001",
            etag: "\"et-open\"",
          },
          {
            id: "t-open-child",
            title: "Concrete child of open task",
            status: "needsAction",
            parent: "t-open",
            updated: "2026-12-08T00:00:00.000Z",
            position: "00000000000000000001a",
            etag: "\"et-open-child\"",
          },
          {
            id: "t-done",
            title: "Already done",
            status: "completed",
            completed: "2026-12-07T10:00:00.000Z",
            hidden: true,
            updated: "2026-12-07T10:00:00.000Z",
            position: "00000000000000000002",
            etag: "\"et-done\"",
          },
          {
            id: "t-assigned",
            title: "Assigned doc task",
            status: "needsAction",
            updated: "2026-12-08T00:00:00.000Z",
            position: "00000000000000000003",
            etag: "\"et-assigned\"",
            assignmentInfo: {
              surfaceType: "DOCUMENT",
              linkToTask: "https://docs.google.com/document/d/doc-sim/edit",
              driveResourceInfo: { driveFileId: "doc-sim" },
            },
          },
        ],
      },
      {
        id: "list-work",
        title: "Work",
        updated: "2026-12-08T00:00:00.000Z",
        etag: "\"l-work\"",
        tasks: [],
      },
      {
        id: "list-old",
        title: "Archive",
        updated: "2026-12-08T00:00:00.000Z",
        etag: "\"l-old\"",
        tasks: [],
      },
    ];
    const server = createFakeTasksServer({
      profilesByToken: {
        "tok-sim-1": { sub: "sub-sim", email: "sim@example.com" },
        "tok-sim-2": { sub: "sub-sim", email: "sim@example.com" },
      },
      defaultListId: "list-def",
      lists,
    });

    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-sim")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-sim" };
    await hooks.tasksStartSession("tasks-sim", "tasks-sim-1", props, "q-sim");
    await using session = await hooks.openTasksAccountSession("tasks-sim", "tasks-sim-1", props, "q-sim") as GoogleTasksSession & Disposable;

    // 1. Provisional list + rename + deleteList simulation BEFORE any action is approved.
    await using sprintList = await session.createList("Sprint") as GoogleTaskList & Disposable;
    await sprintList.rename("Sprint v2");
    await using defList = await session.getDefaultList() as GoogleTaskList & Disposable;
    await defList.rename("Inbox");
    await session.deleteList("list-old");

    // Provisional list metadata is readable immediately without hitting Google tasklists.get.
    const sprintMeta = await sprintList.getMetadata();
    expect(sprintMeta.id).toMatch(/^pending:list:/);
    expect(sprintMeta.title).toBe("Sprint v2");

    // listLists() reflects rename on @default, injects provisional Sprint v2, and hides deleted list-old.
    {
      await using listsCursor = await session.listLists() as Cursor<GoogleTaskListInfo> & Disposable;
      const allLists = await drainCursor(listsCursor);
      expect(allLists.map(l => ({ id: l.id, title: l.title }))).toEqual([
        { id: "list-def", title: "Inbox" },
        { id: "list-work", title: "Work" },
        { id: sprintMeta.id, title: "Sprint v2" },
      ]);
    }
    await expect(Promise.resolve(session.getList("list-old"))).rejects.toThrow(/deleted/);

    // 2. Provisional task + subtask + update + complete + clearCompleted + reopen BEFORE approval.
    await using pTask = await sprintList.createTask({
      title: "Ship Phase 2",
      notes: "Wire simulation",
      due: "2026-12-20",
    }) as GoogleTask & Disposable;
    await using pSub = await pTask.createSubtask({ title: "Write tests" }) as GoogleTask & Disposable;
    await pTask.update({ title: "Ship Phase 2!", due: null });
    const pMeta = await pTask.getMetadata();
    expect(pMeta.title).toBe("Ship Phase 2!");
    expect(pMeta.notes).toBe("Wire simulation");
    expect(pMeta.due).toBeUndefined();
    expect(pMeta.listId).toBe(sprintMeta.id);
    const subMeta = await pSub.getMetadata();
    expect(subMeta.parentId).toBe(pMeta.id);

    await pTask.complete();
    await sprintList.clearCompleted();
    {
      await using activeCursor = await sprintList.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
      expect((await drainCursor(activeCursor)).map(t => t.id)).toEqual([subMeta.id]);
      await using allCursor = await sprintList.listTasks({ includeCompleted: true }) as Cursor<GoogleTaskInfo> & Disposable;
      const allItems = await drainCursor(allCursor);
      const cleared = allItems.find(t => t.id === pMeta.id);
      expect(cleared?.status).toBe("completed");
      expect(cleared?.hidden).toBe(true);
    }
    await pTask.reopen();
    expect((await pTask.getMetadata()).status).toBe("needsAction");
    expect((await pTask.getMetadata()).hidden).toBeUndefined();

    // 3. Reopening a hidden completed concrete task makes it appear in default listTasks() immediately.
    await using doneTask = await defList.getTask("t-done") as GoogleTask & Disposable;
    await doneTask.reopen();
    {
      await using defCursor = await defList.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
      const defTasks = await drainCursor(defCursor);
      expect(defTasks.map(t => t.id)).toContain("t-done");
      // No duplicates!
      expect(defTasks.filter(t => t.id === "t-done")).toHaveLength(1);
    }

    // 4. In-list move simulation (promote subtask to top-level before approval) and cross-list
    //    moveTask (stays await-decision; visible in destination after apply).
    await using openChild = await defList.getTask("t-open-child") as GoogleTask & Disposable;
    await openChild.move({ parentId: null });
    expect((await openChild.getMetadata()).parentId).toBeUndefined();
    {
      await using defCursor = await defList.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
      const defTasks = await drainCursor(defCursor);
      expect(defTasks.find(t => t.id === "t-open-child")?.parentId).toBeUndefined();
    }

    // Cross-list move of concrete assigned task still enforces Rule 2 (autoApprovable: false),
    // and creating a subtask under an assigned or hidden task rejects before staging.
    await using assignedTask = await defList.getTask("t-assigned") as GoogleTask & Disposable;
    await expect(Promise.resolve(
      assignedTask.createSubtask({ title: "Should reject assigned parent" }),
    )).rejects.toThrow(/assigned from Google Docs or Chat/);
    await session.moveTask("list-def", "t-assigned", "list-work");
    const { submissions } = await hooks.readQueue("q-sim");
    const moveAssignedSub = submissions[submissions.length - 1]!;
    expect(moveAssignedSub.description.autoApprovable).toBe(false);
    await hooks.tasksApplyAction("tasks-sim", "tasks-sim-1", props, moveAssignedSub.actionId);
    await using workList = await session.getList("list-work") as GoogleTaskList & Disposable;
    await using movedAssigned = await workList.getTask("t-assigned") as GoogleTask & Disposable;
    expect((await movedAssigned.getMetadata()).listId).toBe("list-work");
    await pTask.delete();
    await expect(Promise.resolve(pTask.getMetadata())).rejects.toThrow(/deleted/);
    await expect(Promise.resolve(pSub.getMetadata())).rejects.toThrow(/deleted/);

    // 6. Rejecting pending deleteList("list-old") immediately makes list-old readable again.
    const deleteOldSub = submissions.find(s => s.description.title === "Delete Google task list")!;
    await hooks.tasksRejectAction("tasks-sim", "tasks-sim-1", props, deleteOldSub.actionId);
    await using restoredOld = await session.getList("list-old") as GoogleTaskList & Disposable;
    expect((await restoredOld.getMetadata()).title).toBe("Archive");

    // 7. @default -> concrete list ID cache: only ONE GET /users/@me/lists/@default across all
    //    operations in cred-1, then invalidated and re-fetched after reconnect (new credentialsId).
    //    Also verify replaced-generation pending actions are NOT replayed after reconnect.
    const defaultGetsBefore = server.requests.filter(r => r.path === "/tasks/v1/users/@me/lists/@default").length;
    expect(defaultGetsBefore).toBe(1);
    await defList.getTask("t-done");
    expect(server.requests.filter(r => r.path === "/tasks/v1/users/@me/lists/@default")).toHaveLength(1);

    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("accessToken", { token: "tok-sim-2", expires: new Date(Date.now() + 3_600_000) });
        state.storage.kv.put("credentialsId", "cred-sim-reconnected");
      },
    );
    await defList.getTask("t-done");
    expect(server.requests.filter(r => r.path === "/tasks/v1/users/@me/lists/@default")).toHaveLength(2);
    // Pending rename/createList from cred-1 must NOT project under cred-sim-reconnected.
    expect((await defList.getMetadata()).title).toBe("My Tasks");
    {
      await using listsCursor = await session.listLists() as Cursor<GoogleTaskListInfo> & Disposable;
      const ids = (await drainCursor(listsCursor)).map(l => l.id);
      expect(ids).not.toContain(sprintMeta.id);
    }
  });

  it("handles settled cursor rereads, updatedMin moves, provisional resolution during authorizeRead, and clearCompleted after a queued complete()", async () => {
    const ownerId = await seedAccount("owner-sim2", "tok-sim2-1");
    const server = createFakeTasksServer({
      profilesByToken: {
        "tok-sim2-1": { sub: "sub-owner", email: "owner@example.com" },
      },
      defaultListId: "list-def",
      lists: [{
        id: "list-def",
        title: "My Tasks",
        updated: "2026-12-01T00:00:00.000Z",
        etag: "\"l-def\"",
        tasks: [
          {
            id: "t-open",
            title: "Old title",
            status: "needsAction",
            updated: "2026-12-01T00:00:00.000Z",
            position: "00000000000000000001",
            etag: "\"et-open\"",
          },
          {
            id: "t-child",
            title: "Child task",
            status: "needsAction",
            parent: "t-open",
            updated: "2026-12-01T00:00:00.000Z",
            position: "00000000000000000002",
            etag: "\"et-child\"",
          },
          {
            id: "t-done",
            title: "Done task",
            status: "completed",
            completed: "2026-12-01T00:00:00.000Z",
            updated: "2026-12-01T00:00:00.000Z",
            position: "00000000000000000003",
            etag: "\"et-done\"",
          },
        ],
      }],
    });

    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-sim2")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-owner" };
    await hooks.tasksStartSession("tasks-sim2", "tasks-sim2-1", props, "q-sim2");
    await using session = await hooks.openTasksAccountSession("tasks-sim2", "tasks-sim2-1", props, "q-sim2") as GoogleTasksSession & Disposable;
    await using defList = await session.getDefaultList() as GoogleTaskList & Disposable;

    // 1. Non-membership title edit must NOT trigger extra tasks.get rereads on default listTasks();
    //    fresh provider rows also win over cached rereads both (a) when an external Google Tasks
    //    reopen + retitle lands while our reopen is still pending, and (b) when pending edits settle.
    await using openTask = await defList.getTask("t-open") as GoogleTask & Disposable;
    await using doneTask = await defList.getTask("t-done") as GoogleTask & Disposable;
    await openTask.update({ title: "New title" });
    const taskGetsBeforeTitleList = server.requests.filter(
      r => r.method === "GET" && r.path.includes("/tasks/t-"),
    ).length;
    {
      await using titleOnlyCursor = await defList.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
      const titleRows = await drainCursor(titleOnlyCursor);
      expect(titleRows.find(t => t.id === "t-open")?.title).toBe("New title");
    }
    // Zero per-task GET rereads for a title-only edit on default open-task listing.
    expect(
      server.requests.filter(r => r.method === "GET" && r.path.includes("/tasks/t-")),
    ).toHaveLength(taskGetsBeforeTitleList);

    await doneTask.reopen();
    await using cursorWhilePending = await defList.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
    await using cursorAfterSettle = await defList.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
    // External reopen + retitle in Google Tasks while doneTask.reopen() is STILL pending:
    const liveDone = server.getLists()[0]!.tasks.find(t => t.id === "t-done")!;
    liveDone.status = "needsAction";
    delete liveDone.completed;
    liveDone.title = "Retitled in Google Tasks";
    const rowsPending = await drainCursor(cursorWhilePending);
    expect(rowsPending.filter(t => t.id === "t-done")).toHaveLength(1);
    expect(rowsPending.find(t => t.id === "t-done")?.title).toBe("Retitled in Google Tasks");
    expect(rowsPending.find(t => t.id === "t-open")?.title).toBe("New title");
    // Settled update + reopen BEFORE first cursorAfterSettle.next():
    const { submissions: subs1 } = await hooks.readQueue("q-sim2");
    await hooks.tasksApplyAction("tasks-sim2", "tasks-sim2-1", props, subs1[0]!.actionId);
    await hooks.tasksApplyAction("tasks-sim2", "tasks-sim2-1", props, subs1[1]!.actionId);
    const rowsSettled = await drainCursor(cursorAfterSettle);
    expect(rowsSettled.find(t => t.id === "t-open")?.title).toBe("New title");
    expect(rowsSettled.filter(t => t.id === "t-done")).toHaveLength(1);
    expect(rowsSettled.find(t => t.id === "t-done")?.title).toBe("Retitled in Google Tasks");
    expect(rowsSettled.find(t => t.id === "t-done")?.status).toBe("needsAction");
    // 2. Pending in-list move() appears in listTasks({ updatedMin }) when cutoff > provider updated.
    await using childTask = await defList.getTask("t-child") as GoogleTask & Disposable;
    await childTask.move({ parentId: null });
    const cutoff = new Date("2026-12-02T00:00:00.000Z");
    {
      await using updatedCursor = await defList.listTasks({ updatedMin: cutoff }) as Cursor<GoogleTaskInfo> & Disposable;
      const updatedRows = await drainCursor(updatedCursor);
      expect(updatedRows.some(t => t.id === "t-child")).toBe(true);
    }
    const { submissions: subs2 } = await hooks.readQueue("q-sim2");
    await hooks.tasksRejectAction("tasks-sim2", "tasks-sim2-1", props, subs2[2]!.actionId);

    // 3. complete() -> clearCompleted() applied in order hides the completed task on Google.
    await openTask.complete();
    await defList.clearCompleted();
    // Creating a subtask under a task simulated as hidden by pending clearCompleted rejects before staging.
    await expect(Promise.resolve(
      openTask.createSubtask({ title: "Should reject simulated hidden parent" }),
    )).rejects.toThrow(/hidden/);
    const { submissions: subs3 } = await hooks.readQueue("q-sim2");
    const completeId = subs3[3]!.actionId;
    const clearId = subs3[4]!.actionId;
    await hooks.tasksApplyAction("tasks-sim2", "tasks-sim2-1", props, completeId);
    await hooks.tasksApplyAction("tasks-sim2", "tasks-sim2-1", props, clearId);
    expect(server.getLists()[0]!.tasks.find(t => t.id === "t-open")?.hidden).toBe(true);
    // Creating a subtask under a live hidden task also rejects before staging.
    await expect(Promise.resolve(
      openTask.createSubtask({ title: "Should reject live hidden parent" }),
    )).rejects.toThrow(/hidden/);

    // 4. Provisional list resolves while getMetadata() is paused in authorizeRead -> returns live list, not "deleted".
    await using pendingList = await session.createList("Race List") as GoogleTaskList & Disposable;
    const { submissions: subs4 } = await hooks.readQueue("q-sim2");
    const createListId = subs4[5]!.actionId;
    await hooks.pauseObservation("q-sim2", "Read Google task list metadata");
    const metaPromise = Promise.resolve(pendingList.getMetadata());
    await hooks.waitForPausedObservation("q-sim2");
    await hooks.tasksApplyAction("tasks-sim2", "tasks-sim2-1", props, createListId);
    await hooks.releasePausedObservation("q-sim2");
    const liveMeta = await metaPromise;
    expect(liveMeta.title).toBe("Race List");
    expect(liveMeta.id).not.toMatch(/^pending:/);
  });

  it("refreshes on observer userinfo 401, rejects Docs notes and assigned nesting before staging, and aligns clearCompleted with updatedMin", async () => {
    const ownerId = await seedAccount("owner-r2", "tok-r2-valid");
    const staleObserverId = await seedAccount("observer-r2-stale", "tok-r2-stale");
    createFakeTasksServer({
      profilesByToken: {
        "tok-r2-valid": { sub: "sub-owner", email: "owner@example.com" },
        "tok-r2-refreshed": { sub: "sub-owner", email: "owner@example.com" },
        "tok-owner-refreshed": { sub: "sub-owner", email: "owner@example.com" },
      },
      refreshedTokenByRefreshToken: {
        "refresh-observer-r2-stale": "tok-r2-refreshed",
        "refresh-owner-r2": "tok-owner-refreshed",
      },
      failPatchUnauthorizedForToken: "tok-r2-valid",
      failTokenRefreshRemaining: { "refresh-owner-r2": 1 },
      defaultListId: "list-def",
      lists: [
        {
          id: "list-def",
          title: "My Tasks",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-def\"",
          tasks: [
            {
              id: "t-open-old",
              title: "Old open task",
              status: "needsAction",
              updated: "2026-12-01T00:00:00.000Z",
              position: "00000000000000000001",
              etag: "\"et-open\"",
            },
            {
              id: "t-done-old",
              title: "Old completed task",
              status: "completed",
              completed: "2026-12-01T00:00:00.000Z",
              updated: "2026-12-01T00:00:00.000Z",
              position: "00000000000000000002",
              etag: "\"et-done\"",
            },
            {
              id: "t-docs",
              title: "Docs task",
              status: "needsAction",
              updated: "2026-12-01T00:00:00.000Z",
              position: "00000000000000000003",
              etag: "\"et-docs\"",
              assignmentInfo: {
                surfaceType: "DOCUMENT",
                linkToTask: "https://docs.google.com/document/d/doc1/edit",
                driveResourceInfo: { driveFileId: "doc1" },
              },
            },
            {
              id: "t-chat",
              title: "Chat task",
              status: "needsAction",
              updated: "2026-12-01T00:00:00.000Z",
              position: "00000000000000000004",
              etag: "\"et-chat\"",
              assignmentInfo: {
                surfaceType: "SPACE",
                linkToTask: "https://chat.google.com/room/AAAA/1",
                spaceInfo: { space: "spaces/AAAA" },
              },
            },
          ],
        },
        {
          id: "list-work",
          title: "Work",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-work\"",
          tasks: [
            {
              id: "t-work",
              title: "Work parent",
              status: "needsAction",
              updated: "2026-12-01T00:00:00.000Z",
              position: "00000000000000000001",
              etag: "\"et-work\"",
            },
          ],
        },
      ],
    });

    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-r2")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-owner" };
    await hooks.tasksStartSession("tasks-r2", "tasks-r2-1", props, "q-r2");
    await using session = await hooks.openTasksAccountSession("tasks-r2", "tasks-r2-1", props, "q-r2") as GoogleTasksSession & Disposable;
    await using defList = await session.getDefaultList() as GoogleTaskList & Disposable;

    // 1. Observer with stale access token gets 401 on /oauth2/v3/userinfo, refreshes, and succeeds.
    expect(
      await hooks.tasksVerifyObserverAccess(
        "tasks-r2", "tasks-r2-1", props,
        [{ id: "obs-stale", userObjectId: staleObserverId }],
        ["tasks/user/sub-owner"],
      ),
    ).toEqual({ allowedObserverIds: ["obs-stale"] });

    // 2. Docs-assigned task rejects non-empty notes before staging; Chat-assigned task allows notes (manual).
    await using docsTask = await defList.getTask("t-docs") as GoogleTask & Disposable;
    await using chatTask = await defList.getTask("t-chat") as GoogleTask & Disposable;
    await expect(Promise.resolve(docsTask.update({ notes: "Not supported on Docs" }))).rejects.toThrow(/Google Docs/);
    expect((await hooks.readQueue("q-r2")).submissions).toHaveLength(0);
    await chatTask.update({ notes: "Supported on Chat" });
    const { submissions: afterChatNotes } = await hooks.readQueue("q-r2");
    expect(afterChatNotes).toHaveLength(1);
    expect(afterChatNotes[0]!.description.autoApprovable).toBe(false);
    expect(afterChatNotes[0]!.description.description).toMatch(/Google Docs or Google Chat Spaces/);
    expect(afterChatNotes[0]!.description.description).not.toMatch(/spaces\/AAAA|doc1/);

    // 3. Assigned tasks cannot be nested under a parent, personal tasks cannot be moved under
    //    an assigned task, themselves, or after themselves/hidden siblings.
    await using openTask = await defList.getTask("t-open-old") as GoogleTask & Disposable;
    await expect(Promise.resolve(docsTask.move({ parentId: "t-open-old" }))).rejects.toThrow(/parent/);
    await expect(Promise.resolve(openTask.move({ parentId: "t-docs" }))).rejects.toThrow(/assigned/);
    await expect(Promise.resolve(openTask.move({ parentId: "t-open-old" }))).rejects.toThrow(/itself/);
    await expect(Promise.resolve(openTask.move({ afterTaskId: "t-open-old" }))).rejects.toThrow(/itself/);
    await expect(Promise.resolve(
      session.moveTask("list-def", "t-docs", "list-work", { parentId: "t-work" }),
    )).rejects.toThrow(/parent/);
    expect((await hooks.readQueue("q-r2")).submissions).toHaveLength(1);
    await docsTask.move({ afterTaskId: null });
    expect((await hooks.readQueue("q-r2")).submissions).toHaveLength(2);

    // 4. Pending clearCompleted() keeps listTasks({ includeCompleted: true, updatedMin }) consistent
    //    with getMetadata() even when the fake provider strictly honors `updatedMin`, and rejects
    //    move({ afterTaskId }) targeting a simulated hidden sibling before staging.
    await defList.clearCompleted();
    await expect(Promise.resolve(openTask.move({ afterTaskId: "t-done-old" }))).rejects.toThrow(/hidden/);
    const cutoff = new Date("2026-12-02T00:00:00.000Z");
    await using doneTask = await defList.getTask("t-done-old") as GoogleTask & Disposable;
    const doneMeta = await doneTask.getMetadata();
    expect(doneMeta.hidden).toBe(true);
    expect(doneMeta.updated.getTime()).toBeGreaterThanOrEqual(cutoff.getTime());
    await using updatedCursor = await defList.listTasks({
      includeCompleted: true,
      updatedMin: cutoff,
    }) as Cursor<GoogleTaskInfo> & Disposable;
    const updatedRows = await drainCursor(updatedCursor);
    expect(updatedRows.map(t => t.id)).toContain("t-done-old");
    expect(updatedRows.map(t => t.id)).not.toContain("t-open-old");
    // 4b. Queuing a cross-list move of A into list-work then moving B into list-work after A
    //     succeeds even before A's move is approved, because validation follows pending cross-list moves.
    await session.moveTask("list-def", "t-open-old", "list-work");
    await session.moveTask("list-def", "t-docs", "list-work", { afterTaskId: "t-open-old" });
    // t-docs is now queued to leave list-def, so its list-def handle refuses further edits.
    await expect(Promise.resolve(docsTask.move({ afterTaskId: "t-open-old" }))).rejects.toThrow(/queued to move/);

    // 5. A 401 on PATCH followed by a transient token-refresh error restores the pending claim
    //    (retryable, NOT ActionOutcomeUnknownError) so retrying applyAction succeeds once refresh
    //    recovers; then retrying an already-applied action succeeds even after disconnecting, while
    //    one still to apply fails for good, since reconnecting mints a new connection generation.
    const { submissions: subsBeforeApply } = await hooks.readQueue("q-r2");
    const chatNotesActionId = subsBeforeApply[0]!.actionId;
    const refreshErr = await Promise.resolve(
      hooks.tasksApplyAction("tasks-r2", "tasks-r2-1", props, chatNotesActionId),
    ).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(refreshErr).toMatch(/Failed to refresh Google access token \(temporarily_unavailable\)/);
    expect(refreshErr).not.toMatch(/uncertain outcome|SECRET_OAUTH_BODY_TEXT/);
    await expect(
      Promise.resolve(hooks.tasksApplyAction("tasks-r2", "tasks-r2-1", props, chatNotesActionId)),
    ).resolves.toBeUndefined();
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.delete("refreshToken");
        state.storage.kv.delete("accessToken");
        state.storage.kv.put("grantedResources", []);
      },
    );
    await expect(
      Promise.resolve(hooks.tasksApplyAction("tasks-r2", "tasks-r2-1", props, chatNotesActionId)),
    ).resolves.toBeUndefined();
    await expect(
      Promise.resolve(hooks.tasksApplyAction("tasks-r2", "tasks-r2-1", props, subsBeforeApply[1]!.actionId)),
    ).rejects.toThrow(/connection that has since been replaced/);
  });

  it("rejects nesting/afterTaskId on hidden moved tasks and respects destination clearCompleted after cross-list moves", async () => {
    const ownerId = await seedAccount("owner-hidden-mv", "tok-hidden-mv");
    createFakeTasksServer({
      profilesByToken: { "tok-hidden-mv": { sub: "sub-hidden-mv", email: "owner@example.com" } },
      defaultListId: "list-a",
      lists: [
        {
          id: "list-a",
          title: "List A",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-a\"",
          tasks: [
            { id: "t-done-vis", title: "Done Visible", status: "completed", completed: "2026-12-01T00:00:00.000Z", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-1\"" },
            { id: "t-done-hid", title: "Done Hidden", status: "completed", hidden: true, completed: "2026-12-01T00:00:00.000Z", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000002", etag: "\"e-2\"" },
            { id: "t-open", title: "Open Task", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000003", etag: "\"e-3\"" },
          ],
        },
        {
          id: "list-b",
          title: "List B",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-b\"",
          tasks: [
            { id: "t-b-open", title: "B Open", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-b1\"" },
          ],
        },
      ],
    });

    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-hidden-mv")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-hidden-mv" };
    await hooks.tasksStartSession("tasks-hidden-mv", "tasks-hidden-mv-1", props, "q-hidden-mv");
    await using session = await hooks.openTasksAccountSession("tasks-hidden-mv", "tasks-hidden-mv-1", props, "q-hidden-mv") as GoogleTasksSession & Disposable;
    await using listA = await session.getDefaultList() as GoogleTaskList & Disposable;
    await using listB = await session.getList("list-b") as GoogleTaskList & Disposable;
    await using hiddenTask = await listA.getTask("t-done-hid") as GoogleTask & Disposable;

    // 1. A hidden (cleared) task cannot be nested under a parent or placed after a sibling in
    //    either move() or moveTask(), but moving it to top-level position 0 is allowed.
    await expect(Promise.resolve(hiddenTask.move({ parentId: "t-open" }))).rejects.toThrow(/Hidden \(cleared\)/);
    await expect(Promise.resolve(hiddenTask.move({ afterTaskId: "t-open" }))).rejects.toThrow(/Hidden \(cleared\)/);
    await expect(Promise.resolve(session.moveTask("list-a", "t-done-hid", "list-b", { parentId: "t-b-open" }))).rejects.toThrow(/Hidden \(cleared\)/);
    await expect(Promise.resolve(session.moveTask("list-a", "t-done-hid", "list-b", { afterTaskId: "t-b-open" }))).rejects.toThrow(/Hidden \(cleared\)/);
    await expect(Promise.resolve(hiddenTask.move({ parentId: null, afterTaskId: null }))).resolves.toBeUndefined();

    // 2. Moving a visible completed task A -> B and then calling B.clearCompleted() makes that
    //    task hidden in B, so placing another task after (or under) it in B is rejected.
    await session.moveTask("list-a", "t-done-vis", "list-b");
    await listB.clearCompleted();
    await expect(
      Promise.resolve(session.moveTask("list-a", "t-open", "list-b", { afterTaskId: "t-done-vis" })),
    ).rejects.toThrow(/hidden/);
    await expect(
      Promise.resolve(session.moveTask("list-a", "t-open", "list-b", { parentId: "t-done-vis" })),
    ).rejects.toThrow(/hidden/);

    // 3. Once t-open is queued to move A -> B, its old list-a handle refuses to complete it, so
    //    list-b clearing completed tasks leaves it open there.
    await using openTaskA = await listA.getTask("t-open") as GoogleTask & Disposable;
    await session.moveTask("list-a", "t-open", "list-b");
    await expect(Promise.resolve(openTaskA.complete())).rejects.toThrow(/queued to move/);
    await listB.clearCompleted();
    await expect(
      Promise.resolve(session.moveTask("list-a", "t-done-hid", "list-b")),
    ).resolves.toBeUndefined();
    // t-open is still open in list-b, so moving a visible list-b task after t-open succeeds.
    await using openTaskB = await listB.getTask("t-b-open") as GoogleTask & Disposable;
    await expect(
      Promise.resolve(openTaskB.move({ afterTaskId: "t-open" })),
    ).resolves.toBeUndefined();

    // 4. createTask() and createSubtask() reject cross-list, hidden, and wrong-parent afterTaskId.
    await expect(
      Promise.resolve(listA.createTask({ title: "Wrong list", afterTaskId: "t-b-open" })),
    ).rejects.toThrow(/does not exist in this list/);
    await expect(
      Promise.resolve(listB.createTask({ title: "Hidden sib", afterTaskId: "t-done-vis" })),
    ).rejects.toThrow(/hidden/);
    await expect(
      Promise.resolve(openTaskB.createSubtask({ title: "Wrong parent sib", afterTaskId: "t-b-open" })),
    ).rejects.toThrow(/same parent/);
  });

  it("refuses a parent delete while a subtask its failed rescue move was to take out is still under it", async () => {
    const ownerId = await seedAccount("owner-rescue", "tok-rescue");
    const serverOpts: Parameters<typeof createFakeTasksServer>[0] = {
      profilesByToken: { "tok-rescue": { sub: "sub-rescue", email: "owner@example.com" } },
      defaultListId: "list-def",
      // The child changes between the move's GET and its POST, so the move hits a 412.
      bumpEtagAfterGetForTaskId: "t-c",
      lists: [{
        id: "list-def",
        title: "My Tasks",
        updated: "2026-12-01T00:00:00.000Z",
        etag: "\"l-def\"",
        tasks: [
          { id: "t-p", title: "Parent P", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-p\"" },
          { id: "t-c", title: "Child C", status: "needsAction", parent: "t-p", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-c\"" },
        ],
      }],
    };
    const server = createFakeTasksServer(serverOpts);
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-rescue")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-rescue" };
    const apply = (actionId: number) =>
      Promise.resolve(hooks.tasksApplyAction("tasks-rescue", "tasks-rescue-1", props, actionId));
    await hooks.tasksStartSession("tasks-rescue", "tasks-rescue-1", props, "q-rescue");
    await using session = await hooks.openTasksAccountSession("tasks-rescue", "tasks-rescue-1", props, "q-rescue") as GoogleTasksSession & Disposable;
    await using defList = await session.getDefaultList() as GoogleTaskList & Disposable;
    await using childTask = await defList.getTask("t-c") as GoogleTask & Disposable;
    // The parent through the default list's concrete ID, the child through `@default`.
    await using concreteList = await session.getList("list-def") as GoogleTaskList & Disposable;
    await using parentP = await concreteList.getTask("t-p") as GoogleTask & Disposable;

    // Staged, as code outside any chat queues them: rescue the child, then delete its parent.
    await childTask.move({ parentId: null });
    await parentP.delete();
    const [moveId, deleteId] = (await hooks.readQueue("q-rescue")).submissions.map(s => s.actionId);

    // The rescue fails for good, and the Workshop's staged drainer rejects it and goes on, as the
    // workspace owner, to the delete, which MUST refuse rather than let Google delete the child.
    await expect(apply(moveId!)).rejects.toThrow(/task changed before this action could apply/);
    await hooks.tasksRejectAction("tasks-rescue", "tasks-rescue-1", props, moveId!);
    await expect(apply(deleteId!)).rejects.toThrow(/`t-c` is still a subtask of this task/);
    expect(server.requests.some(r => r.method === "DELETE")).toBe(false);
    expect(server.getLists()[0]!.tasks.map(t => t.id)).toEqual(["t-p", "t-c"]);

    // An unattended move applies at once, so it can fail and be rejected before the delete is even
    // queued: the delete still counts the child, from the session's own moves.
    await hooks.tasksRejectAction("tasks-rescue", "tasks-rescue-1", props, deleteId!);
    await childTask.move({ parentId: null });
    const lateMoveId = (await hooks.readQueue("q-rescue")).submissions.at(-1)!.actionId;
    await expect(apply(lateMoveId)).rejects.toThrow(/task changed before this action could apply/);
    await hooks.tasksRejectAction("tasks-rescue", "tasks-rescue-1", props, lateMoveId);
    await parentP.delete();
    const lateDeleteId = (await hooks.readQueue("q-rescue")).submissions.at(-1)!.actionId;
    await expect(apply(lateDeleteId)).rejects.toThrow(/`t-c` is still a subtask of this task/);
    expect(server.requests.some(r => r.method === "DELETE")).toBe(false);

    // Queued again without the race, the rescue applies first and the delete spares the child.
    serverOpts.bumpEtagAfterGetForTaskId = undefined;
    await hooks.tasksRejectAction("tasks-rescue", "tasks-rescue-1", props, lateDeleteId);
    await childTask.move({ parentId: null });
    await parentP.delete();
    for (const { actionId } of (await hooks.readQueue("q-rescue")).submissions.slice(-2)) {
      await apply(actionId);
    }
    expect(server.getLists()[0]!.tasks.map(t => [t.id, t.parent])).toEqual([["t-c", undefined]]);
  });

  it("refuses a cross-list move that would carry a subtask its failed detach was to leave behind", async () => {
    const ownerId = await seedAccount("owner-carry", "tok-carry");
    const list = (id: string, tasks: FakeList["tasks"]): FakeList =>
      ({ id, title: id, updated: "2026-12-01T00:00:00.000Z", etag: `"l-${id}"`, tasks });
    const server = createFakeTasksServer({
      profilesByToken: { "tok-carry": { sub: "sub-carry", email: "owner@example.com" } },
      defaultListId: "list-def",
      // The child changes between the detach's GET and its POST, so the detach hits a 412.
      bumpEtagAfterGetForTaskId: "t-c",
      lists: [
        list("list-def", [
          { id: "t-p", title: "Parent P", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-p\"" },
          { id: "t-c", title: "Child C", status: "needsAction", parent: "t-p", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-c\"" },
        ]),
        list("list-dst", []),
      ],
    });
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-carry")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-carry" };
    const apply = (actionId: number) =>
      Promise.resolve(hooks.tasksApplyAction("tasks-carry", "tasks-carry-1", props, actionId));
    await hooks.tasksStartSession("tasks-carry", "tasks-carry-1", props, "q-carry");
    await using session = await hooks.openTasksAccountSession("tasks-carry", "tasks-carry-1", props, "q-carry") as GoogleTasksSession & Disposable;
    await using defList = await session.getList("list-def") as GoogleTaskList & Disposable;
    await using childTask = await defList.getTask("t-c") as GoogleTask & Disposable;

    // Staged: keep the child where it is, move its parent away, then delete where the parent went.
    await childTask.move({ parentId: null });
    await session.moveTask("list-def", "t-p", "list-dst");
    await session.deleteList("list-dst");
    const [detachId, transferId, deleteId] = (await hooks.readQueue("q-carry")).submissions.map(s => s.actionId);

    await expect(apply(detachId!)).rejects.toThrow(/task changed before this action could apply/);
    await hooks.tasksRejectAction("tasks-carry", "tasks-carry-1", props, detachId!);
    await expect(apply(transferId!)).rejects.toThrow(/`t-c` is still a subtask of this task, so Google would move it too/);
    await hooks.tasksRejectAction("tasks-carry", "tasks-carry-1", props, transferId!);
    await apply(deleteId!);
    expect(server.getLists().map(l => [l.id, l.tasks.map(t => t.id)])).toEqual([["list-def", ["t-p", "t-c"]]]);
  });

  it("counts a detach queued by `@default` while a cross-list move from the concrete ID waits on Google", async () => {
    const ownerId = await seedAccount("owner-carryalias", "tok-carryalias");
    const list = (id: string, tasks: FakeList["tasks"]): FakeList =>
      ({ id, title: id, updated: "2026-12-01T00:00:00.000Z", etag: `"l-${id}"`, tasks });
    let armed = true, paused = false, released = false;
    const server = createFakeTasksServer({
      profilesByToken: { "tok-carryalias": { sub: "sub-carryalias", email: "owner@example.com" } },
      defaultListId: "list-def",
      // The child changes between the detach's GET and its POST, so the detach hits a 412.
      bumpEtagAfterGetForTaskId: "t-c",
      lists: [
        list("list-def", [
          { id: "t-p", title: "Parent P", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-p\"" },
          { id: "t-c", title: "Child C", status: "needsAction", parent: "t-p", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-c\"" },
        ]),
        list("list-dst", []),
      ],
      onTaskGet: async taskId => {
        if (!armed || taskId !== "t-p") return;
        armed = false;
        paused = true;
        // Waits on a flag, not a promise: this runs in the facet's I/O context, which cannot settle
        // this test's promises.
        await vi.waitFor(() => expect(released).toBe(true));
      },
    });
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-carryalias")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-carryalias" };
    const apply = (actionId: number) =>
      Promise.resolve(hooks.tasksApplyAction("tasks-carryalias", "tasks-carryalias-1", props, actionId));
    await hooks.tasksStartSession("tasks-carryalias", "tasks-carryalias-1", props, "q-carryalias");
    await using session = await hooks.openTasksAccountSession("tasks-carryalias", "tasks-carryalias-1", props, "q-carryalias") as GoogleTasksSession & Disposable;
    await using defaultList = await session.getDefaultList() as GoogleTaskList & Disposable;
    await using childByAlias = await defaultList.getTask("t-c") as GoogleTask & Disposable;

    // Staged: the detach is queued by `@default` while the transfer, from the list's concrete ID,
    // waits on Google for its task.
    const transferring = session.moveTask("list-def", "t-p", "list-dst");
    await vi.waitFor(() => expect(paused).toBe(true));
    await childByAlias.move({ parentId: null });
    released = true;
    await transferring;
    await session.deleteList("list-dst");
    const [detachId, transferId, deleteId] = (await hooks.readQueue("q-carryalias")).submissions.map(s => s.actionId);

    await expect(apply(detachId!)).rejects.toThrow(/task changed before this action could apply/);
    await hooks.tasksRejectAction("tasks-carryalias", "tasks-carryalias-1", props, detachId!);
    await expect(apply(transferId!)).rejects.toThrow(/`t-c` is still a subtask of this task, so Google would move it too/);
    await hooks.tasksRejectAction("tasks-carryalias", "tasks-carryalias-1", props, transferId!);
    await apply(deleteId!);
    expect(server.getLists().map(l => [l.id, l.tasks.map(t => t.id)])).toEqual([["list-def", ["t-p", "t-c"]]]);
  });

  it("refuses at submit a cross-list move to a list that no longer exists", async () => {
    const ownerId = await seedAccount("owner-stale", "tok-stale");
    const list = (id: string, tasks: FakeList["tasks"]): FakeList =>
      ({ id, title: id, updated: "2026-12-01T00:00:00.000Z", etag: `"l-${id}"`, tasks });
    const server = createFakeTasksServer({
      profilesByToken: { "tok-stale": { sub: "sub-stale", email: "owner@example.com" } },
      defaultListId: "list-def",
      lists: [
        list("list-def", []),
        list("list-old", [{ id: "t-keep", title: "Keep me", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-keep\"" }]),
      ],
    });
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-stale")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-stale" };
    await hooks.tasksStartSession("tasks-stale", "tasks-stale-1", props, "q-stale");
    await using session = await hooks.openTasksAccountSession("tasks-stale", "tasks-stale-1", props, "q-stale") as GoogleTasksSession & Disposable;

    // A stored ID of a list the user has since deleted: queued, the move would fail only at apply,
    // and a later session's delete of the source list, which sees no record of it, would take the task.
    await expect(Promise.resolve(session.moveTask("list-old", "t-keep", "list-gone")))
      .rejects.toThrow(/destination Google task list does not exist/);
    expect((await hooks.readQueue("q-stale")).submissions).toHaveLength(0);
    expect(server.getLists().find(l => l.id === "list-old")?.tasks.map(t => t.id)).toEqual(["t-keep"]);
  });

  it("sends the previous sibling to Google for a positioned create, reorder and cross-list move", async () => {
    const ownerId = await seedAccount("owner-prev", "tok-prev");
    const task = (id: string, position: string): FakeList["tasks"][number] =>
      ({ id, title: id, status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position, etag: `"e-${id}"` });
    const list = (id: string, tasks: FakeList["tasks"]): FakeList =>
      ({ id, title: id, updated: "2026-12-01T00:00:00.000Z", etag: `"l-${id}"`, tasks });
    const server = createFakeTasksServer({
      profilesByToken: { "tok-prev": { sub: "sub-prev", email: "owner@example.com" } },
      defaultListId: "list-a",
      lists: [
        list("list-a", [task("t-a1", "00000000000000000001"), task("t-a2", "00000000000000000002"), task("t-a3", "00000000000000000003")]),
        list("list-b", [task("t-b1", "00000000000000000001")]),
      ],
    });
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-prev")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-prev" };
    await hooks.tasksStartSession("tasks-prev", "tasks-prev-1", props, "q-prev");
    await using session = await hooks.openTasksAccountSession("tasks-prev", "tasks-prev-1", props, "q-prev") as GoogleTasksSession & Disposable;
    await using listA = await session.getList("list-a") as GoogleTaskList & Disposable;

    // The reorder goes after the still-pending insert, so it also covers resolving a provisional sibling.
    using created = await listA.createTask({ title: "Inserted", afterTaskId: "t-a1" }) as GoogleTask & Disposable;
    using reordered = await listA.getTask("t-a3") as GoogleTask & Disposable;
    await reordered.move({ afterTaskId: (await created.getMetadata()).id });
    await session.moveTask("list-a", "t-a2", "list-b", { afterTaskId: "t-b1" });
    for (const { actionId } of (await hooks.readQueue("q-prev")).submissions) {
      await hooks.tasksApplyAction("tasks-prev", "tasks-prev-1", props, actionId);
    }

    const query = (method: string, path: string) =>
      new URLSearchParams(server.requests.find(r => r.method === method && r.path.endsWith(path))?.search);
    const insertedId = server.getLists().find(l => l.id === "list-a")!.tasks.find(t => t.title === "Inserted")!.id;
    expect(query("POST", "/lists/list-a/tasks").get("previous")).toBe("t-a1");
    expect(query("POST", "/tasks/t-a3/move").get("previous")).toBe(insertedId);
    expect(query("POST", "/tasks/t-a2/move").get("previous")).toBe("t-b1");
    expect(query("POST", "/tasks/t-a2/move").get("destinationTasklist")).toBe("list-b");
  });

  it("refuses a list delete while a task its failed cross-list move was to take out is still in it", async () => {
    const ownerId = await seedAccount("owner-listrescue", "tok-listrescue");
    const list = (id: string, tasks: FakeList["tasks"]): FakeList =>
      ({ id, title: id, updated: "2026-12-01T00:00:00.000Z", etag: `"l-${id}"`, tasks });
    const serverOpts: Parameters<typeof createFakeTasksServer>[0] = {
      profilesByToken: { "tok-listrescue": { sub: "sub-listrescue", email: "owner@example.com" } },
      defaultListId: "list-def",
      // The task changes between the move's GET and its POST, so the move hits a 412.
      bumpEtagAfterGetForTaskId: "t-keep",
      lists: [
        list("list-def", []),
        list("list-old", [{ id: "t-keep", title: "Keep me", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-keep\"" }]),
        list("list-new", []),
      ],
    };
    const server = createFakeTasksServer(serverOpts);
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-listrescue")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-listrescue" };
    const apply = (actionId: number) =>
      Promise.resolve(hooks.tasksApplyAction("tasks-listrescue", "tasks-listrescue-1", props, actionId));
    await hooks.tasksStartSession("tasks-listrescue", "tasks-listrescue-1", props, "q-listrescue");
    await using session = await hooks.openTasksAccountSession("tasks-listrescue", "tasks-listrescue-1", props, "q-listrescue") as GoogleTasksSession & Disposable;
    const listDeletes = () => server.requests.filter(r => r.method === "DELETE" && r.path.endsWith("/lists/list-old"));

    // Staged, as code outside any chat queues them: an awaited submit returns before the move
    // applies, so the list delete is queued behind it.
    await session.moveTask("list-old", "t-keep", "list-new");
    await session.deleteList("list-old");
    const [moveId, deleteId] = (await hooks.readQueue("q-listrescue")).submissions.map(s => s.actionId);

    await expect(apply(moveId!)).rejects.toThrow(/task changed before this action could apply/);
    await hooks.tasksRejectAction("tasks-listrescue", "tasks-listrescue-1", props, moveId!);
    await expect(apply(deleteId!)).rejects.toThrow(/`t-keep` is still in this list/);
    expect(listDeletes()).toHaveLength(0);
    expect(server.getLists().find(l => l.id === "list-old")?.tasks.map(t => t.id)).toEqual(["t-keep"]);

    // An unattended move applies at once, so it can fail and be rejected before the delete is even
    // queued: the delete still counts the task, from the session's own moves.
    await hooks.tasksRejectAction("tasks-listrescue", "tasks-listrescue-1", props, deleteId!);
    await session.moveTask("list-old", "t-keep", "list-new");
    const lateMoveId = (await hooks.readQueue("q-listrescue")).submissions.at(-1)!.actionId;
    await expect(apply(lateMoveId)).rejects.toThrow(/task changed before this action could apply/);
    await hooks.tasksRejectAction("tasks-listrescue", "tasks-listrescue-1", props, lateMoveId);
    await session.deleteList("list-old");
    const lateDeleteId = (await hooks.readQueue("q-listrescue")).submissions.at(-1)!.actionId;
    await expect(apply(lateDeleteId)).rejects.toThrow(/`t-keep` is still in this list/);
    expect(listDeletes()).toHaveLength(0);

    // Queued again without the race, the move applies first and the list goes without the task.
    serverOpts.bumpEtagAfterGetForTaskId = undefined;
    await hooks.tasksRejectAction("tasks-listrescue", "tasks-listrescue-1", props, lateDeleteId);
    await session.moveTask("list-old", "t-keep", "list-new");
    await session.deleteList("list-old");
    for (const { actionId } of (await hooks.readQueue("q-listrescue")).submissions.slice(-2)) {
      await apply(actionId);
    }
    expect(listDeletes()).toHaveLength(1);
    expect(server.getLists().find(l => l.id === "list-new")?.tasks.map(t => t.id)).toEqual(["t-keep"]);
  });

  it("counts a move whose submission has yet to return when a list delete is queued alongside it", async () => {
    const ownerId = await seedAccount("owner-parallel", "tok-parallel");
    const list = (id: string, tasks: FakeList["tasks"]): FakeList =>
      ({ id, title: id, updated: "2026-12-01T00:00:00.000Z", etag: `"l-${id}"`, tasks });
    const server = createFakeTasksServer({
      profilesByToken: { "tok-parallel": { sub: "sub-parallel", email: "owner@example.com" } },
      defaultListId: "list-def",
      // The task changes between the move's GET and its POST, so the move hits a 412.
      bumpEtagAfterGetForTaskId: "t-keep",
      lists: [
        list("list-def", []),
        list("list-old", [{ id: "t-keep", title: "Keep me", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-keep\"" }]),
        list("list-new", []),
      ],
    });
    const hooksStub = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-parallel"));
    const hooks = hooksStub as unknown as TestHooks;
    const onHooks = <T>(callback: (instance: TestHooks) => T | Promise<T>) =>
      runInDurableObject(hooksStub, callback as never) as Promise<T>;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-parallel" };
    const apply = (actionId: number) =>
      Promise.resolve(hooks.tasksApplyAction("tasks-parallel", "tasks-parallel-1", props, actionId));
    await hooks.tasksStartSession("tasks-parallel", "tasks-parallel-1", props, "q-parallel");
    await using session = await hooks.openTasksAccountSession("tasks-parallel", "tasks-parallel-1", props, "q-parallel") as GoogleTasksSession & Disposable;

    // Called together: the delete is queued while the move's submission has yet to return, when
    // neither the view nor the move's ID shows the move.
    await onHooks(instance => instance.pauseActionSubmission("q-parallel"));
    // The kit clones a payload synchronously as `submit` is called, so seeing the delete's clone
    // shows its moved-out set was computed with the move's submission still paused. A flag, not a
    // promise: the clone runs in the facet's I/O context, which cannot settle this test's promises.
    let deleteSubmitted = false;
    const clone = globalThis.structuredClone;
    vi.spyOn(globalThis, "structuredClone").mockImplementation((value, options) => {
      const payload = value as { listId?: unknown; taskId?: unknown } | null;
      if (payload?.listId === "list-old" && payload.taskId === undefined) deleteSubmitted = true;
      return clone(value, options);
    });
    const moving = session.moveTask("list-old", "t-keep", "list-new");
    await onHooks(instance => instance.waitForPausedActionSubmission("q-parallel"));
    const deleting = session.deleteList("list-old");
    await vi.waitFor(() => expect(deleteSubmitted).toBe(true));
    await onHooks(instance => instance.releasePausedActionSubmission("q-parallel"));
    await Promise.all([moving, deleting]);
    const [moveId, deleteId] = (await hooks.readQueue("q-parallel")).submissions.map(s => s.actionId);

    await expect(apply(moveId!)).rejects.toThrow(/task changed before this action could apply/);
    await hooks.tasksRejectAction("tasks-parallel", "tasks-parallel-1", props, moveId!);
    await expect(apply(deleteId!)).rejects.toThrow(/`t-keep` is still in this list/);
    expect(server.requests.some(r => r.method === "DELETE")).toBe(false);
  });

  it("keeps writes Google rate-limited with a 403 pending, and applies them once the limit lifts", async () => {
    const ownerId = await seedAccount("owner-ratelimit", "tok-ratelimit");
    const serverOpts: Parameters<typeof createFakeTasksServer>[0] = {
      profilesByToken: { "tok-ratelimit": { sub: "sub-ratelimit", email: "owner@example.com" } },
      defaultListId: "list-def",
      lists: [{
        id: "list-def",
        title: "My Tasks",
        updated: "2026-12-01T00:00:00.000Z",
        etag: "\"l-def\"",
        tasks: [
          { id: "t-1", title: "Before", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-1\"" },
        ],
      }],
    };
    const server = createFakeTasksServer(serverOpts);
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-ratelimit")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-ratelimit" };
    const apply = (actionId: number) =>
      Promise.resolve(hooks.tasksApplyAction("tasks-ratelimit", "tasks-ratelimit-1", props, actionId));
    await hooks.tasksStartSession("tasks-ratelimit", "tasks-ratelimit-1", props, "q-ratelimit");
    await using session = await hooks.openTasksAccountSession("tasks-ratelimit", "tasks-ratelimit-1", props, "q-ratelimit") as GoogleTasksSession & Disposable;
    await using defList = await session.getDefaultList() as GoogleTaskList & Disposable;
    await using task = await defList.getTask("t-1") as GoogleTask & Disposable;
    await task.update({ title: "After" });
    await using _created = await defList.createTask({ title: "New" }) as GoogleTask & Disposable;
    const [updateId, createId] = (await hooks.readQueue("q-ratelimit")).submissions.map(s => s.actionId);

    // A PATCH, and an insert, which has no idempotency key: each is limited, then applies.
    for (const actionId of [updateId!, createId!]) {
      serverOpts.rateLimitWritesWith = "userRateLimitExceeded";
      await expect(apply(actionId)).rejects.toThrow(/userRateLimitExceeded/);
      serverOpts.rateLimitWritesWith = undefined;
      await apply(actionId);
    }
    expect(server.getLists()[0]!.tasks.map(t => t.title).toSorted()).toEqual(["After", "New"]);
  });

  it("marks lost DELETE responses as uncertain outcome instead of retrying into a false 404 failure", async () => {
    const ownerId = await seedAccount("owner-deldrop", "tok-deldrop");
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-deldrop")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-deldrop" };

    const server = createFakeTasksServer({
      profilesByToken: { "tok-deldrop": { sub: "sub-deldrop", email: "owner@example.com" } },
      defaultListId: "list-def",
      dropResponseAfterDelete: true,
      lists: [
        {
          id: "list-def",
          title: "My Tasks",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-def\"",
          tasks: [
            { id: "t-del", title: "Delete Me", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-del\"" },
          ],
        },
        {
          id: "list-extra",
          title: "Extra List",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-extra\"",
          tasks: [],
        },
      ],
    });

    await hooks.tasksStartSession("tasks-deldrop", "tasks-deldrop-1", props, "q-deldrop");
    await using session = await hooks.openTasksAccountSession("tasks-deldrop", "tasks-deldrop-1", props, "q-deldrop") as GoogleTasksSession & Disposable;
    await using defList = await session.getDefaultList() as GoogleTaskList & Disposable;
    await using targetTask = await defList.getTask("t-del") as GoogleTask & Disposable;

    await targetTask.delete();
    await session.deleteList("list-extra");
    const { submissions } = await hooks.readQueue("q-deldrop");
    const deleteTaskId = submissions[0]!.actionId;
    const deleteListId = submissions[1]!.actionId;

    // First apply executes DELETE on Google and drops the response -> ActionOutcomeUnknownError.
    await expect(
      Promise.resolve(hooks.tasksApplyAction("tasks-deldrop", "tasks-deldrop-1", props, deleteTaskId)),
    ).rejects.toThrow(/uncertain outcome/);
    // Retrying does NOT replay DELETE into a false 404 failure; it keeps reporting uncertain outcome.
    const taskDeletesBeforeRetry = server.requests.filter(r => r.method === "DELETE" && r.path.includes("t-del")).length;
    await expect(
      Promise.resolve(hooks.tasksApplyAction("tasks-deldrop", "tasks-deldrop-1", props, deleteTaskId)),
    ).rejects.toThrow(/uncertain outcome/);
    expect(server.requests.filter(r => r.method === "DELETE" && r.path.includes("t-del")).length).toBe(taskDeletesBeforeRetry);

    await expect(
      Promise.resolve(hooks.tasksApplyAction("tasks-deldrop", "tasks-deldrop-1", props, deleteListId)),
    ).rejects.toThrow(/uncertain outcome/);
    const listDeletesBeforeRetry = server.requests.filter(r => r.method === "DELETE" && r.path.includes("list-extra")).length;
    await expect(
      Promise.resolve(hooks.tasksApplyAction("tasks-deldrop", "tasks-deldrop-1", props, deleteListId)),
    ).rejects.toThrow(/uncertain outcome/);
    expect(server.requests.filter(r => r.method === "DELETE" && r.path.includes("list-extra")).length).toBe(listDeletesBeforeRetry);
  });

  it("keeps filter reread candidates until served and validates preserved parent on subtask reorder", async () => {
    const ownerId = await seedAccount("owner-reread-parent", "tok-reread-parent");
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-reread-parent")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-reread-parent" };

    createFakeTasksServer({
      profilesByToken: { "tok-reread-parent": { sub: "sub-reread-parent", email: "owner@example.com" } },
      defaultListId: "list-def",
      lists: [
        {
          id: "list-def",
          title: "My Tasks",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-def\"",
          tasks: [
            { id: "t-done", title: "Completed Task", status: "completed", completed: "2026-12-01T00:00:00.000Z", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-done\"" },
            { id: "t-due-clear", title: "Completed With Due", status: "completed", due: "2026-12-10T00:00:00.000Z", completed: "2026-12-01T00:00:00.000Z", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000002", etag: "\"e-dc\"" },
            { id: "t-hidden-parent", title: "Cleared Parent", status: "completed", hidden: true, completed: "2026-12-01T00:00:00.000Z", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000003", etag: "\"e-hp\"" },
            { id: "t-child", title: "Child Under Cleared Parent", status: "needsAction", parent: "t-hidden-parent", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-ch\"" },
          ],
        },
      ],
    });

    await hooks.tasksStartSession("tasks-rp", "tasks-rp-1", props, "q-rp");
    await using session = await hooks.openTasksAccountSession("tasks-rp", "tasks-rp-1", props, "q-rp") as GoogleTasksSession & Disposable;
    await using defList = await session.getDefaultList() as GoogleTaskList & Disposable;
    await using doneTask = await defList.getTask("t-done") as GoogleTask & Disposable;
    await using dueClearTask = await defList.getTask("t-due-clear") as GoogleTask & Disposable;
    await using childTask = await defList.getTask("t-child") as GoogleTask & Disposable;

    // 1. Queue reopen() followed by complete() on a completed task, open an open-only cursor,
    //    then reject complete() before calling next(): the cursor must still yield t-done.
    await doneTask.reopen();
    await doneTask.complete();
    await using openCursor = await defList.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
    const { submissions: subs1 } = await hooks.readQueue("q-rp");
    const completeActionId = subs1[1]!.actionId;
    await hooks.tasksRejectAction("tasks-rp", "tasks-rp-1", props, completeActionId);
    const openTasks = await drainCursor(openCursor);
    expect(openTasks.map(t => t.id)).toContain("t-done");

    // 2. Completed task with due matching dueMax: queue update({ due: null }) + reopen(), open
    //    dueMax cursor, approve due: null before next() -> refresh() reloads the live due-less row
    //    so t-due-clear is NOT falsely returned.
    await dueClearTask.update({ due: null });
    await dueClearTask.reopen();
    await using dueCursor = await defList.listTasks({ dueMax: "2026-12-15" }) as Cursor<GoogleTaskInfo> & Disposable;
    const { submissions: subs2 } = await hooks.readQueue("q-rp");
    const clearDueActionId = subs2[2]!.actionId;
    await hooks.tasksApplyAction("tasks-rp", "tasks-rp-1", props, clearDueActionId);
    const dueTasks = await drainCursor(dueCursor);
    expect(dueTasks.map(t => t.id)).not.toContain("t-due-clear");

    // 3. Reordering a subtask while preserving a hidden (cleared) parent must reject before staging,
    //    while promoting it to top-level (`parentId: null`) succeeds.
    await expect(
      Promise.resolve(childTask.move({ afterTaskId: null })),
    ).rejects.toThrow(/hidden/);
    await expect(
      Promise.resolve(childTask.move({ parentId: null })),
    ).resolves.toBeUndefined();
  });

  it("stages saved-child note-clear and delete without provider GETs", async () => {
    const ownerId = await seedAccount("owner-ua", "tok-ua");
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-ua")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-ua" };
    const server = createFakeTasksServer({
      profilesByToken: { "tok-ua": { sub: "sub-ua", email: "ua@example.com" } },
      defaultListId: "list-a",
      lists: [
        {
          id: "list-a",
          title: "List A",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-a\"",
          tasks: [
            { id: "t-parent", title: "Parent", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-p\"" },
            { id: "t-child", title: "Saved Child", notes: "Keep me", status: "needsAction", parent: "t-parent", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-c\"" },
          ],
        },
      ],
    });

    await hooks.tasksStartSession("tasks-ua", "tasks-ua-1", props, "q-ua");
    await using session = await hooks.openTasksAccountSession("tasks-ua", "tasks-ua-1", props, "q-ua") as GoogleTasksSession & Disposable;
    await using listA = await session.getList("list-a") as GoogleTaskList & Disposable;
    await using childTask = await listA.getTask("t-child") as GoogleTask & Disposable;

    // Saved child note-clear and delete perform zero GETs at staging time.
    const getsBefore = server.requests.filter(r => r.method === "GET").length;
    await childTask.update({ notes: null });
    await childTask.delete();
    expect(server.requests.filter(r => r.method === "GET")).toHaveLength(getsBefore);
  });

  it("rejects mutations on pending-deleted lists, keeps initially filtered-out provisional tasks in open cursors, and stages a child reorder behind a queued hidden-parent reopen", async () => {
    const ownerId = await seedAccount("owner-r2c2", "tok-r2c2");
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-r2c2")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-r2c2" };
    createFakeTasksServer({
      profilesByToken: { "tok-r2c2": { sub: "sub-r2c2", email: "r2c2@example.com" } },
      defaultListId: "list-def",
      lists: [
        {
          id: "list-def",
          title: "My Tasks",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-def\"",
          tasks: [
            { id: "t-hid-p", title: "Hidden Parent", status: "completed", hidden: true, completed: "2026-12-01T00:00:00.000Z", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-hp\"" },
            { id: "t-vis-c", title: "Visible Child", status: "needsAction", parent: "t-hid-p", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-vc\"" },
          ],
        },
        {
          id: "list-del",
          title: "To Delete",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-del\"",
          tasks: [
            { id: "t-in-del", title: "In Deleted List", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-in-del\"" },
          ],
        },
      ],
    });

    await hooks.tasksStartSession("tasks-r2c2", "tasks-r2c2-1", props, "q-r2c2");
    await using session = await hooks.openTasksAccountSession("tasks-r2c2", "tasks-r2c2-1", props, "q-r2c2") as GoogleTasksSession & Disposable;
    await using defList = await session.getDefaultList() as GoogleTaskList & Disposable;
    await using delList = await session.getList("list-del") as GoogleTaskList & Disposable;
    await using heldTask = await delList.getTask("t-in-del") as GoogleTask & Disposable;

    // 1. After queueing deleteList(list-del), createTask/rename/clearCompleted on that handle, and
    //    a note clear or delete through a task handle held from before, reject.
    await session.deleteList("list-del");
    await expect(Promise.resolve(delList.createTask({ title: "Follow up" }))).rejects.toThrow(/deleted/);
    await expect(Promise.resolve(delList.rename("Nope"))).rejects.toThrow(/deleted/);
    await expect(Promise.resolve(delList.clearCompleted())).rejects.toThrow(/deleted/);
    await expect(Promise.resolve(heldTask.update({ notes: null }))).rejects.toThrow(/deleted/);
    await expect(Promise.resolve(heldTask.delete())).rejects.toThrow(/deleted/);

    // 2. Provisional task completed before opening an open-only cursor still appears if complete()
    //    is rejected before next().
    await using provTask = await defList.createTask({ title: "Provisional Open" }) as GoogleTask & Disposable;
    await provTask.complete();
    await using openCursor = await defList.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
    const { submissions: subs1 } = await hooks.readQueue("q-r2c2");
    const createProvId = subs1[subs1.length - 2]!.actionId;
    const completeProvId = subs1[subs1.length - 1]!.actionId;
    await hooks.tasksRejectAction("tasks-r2c2", "tasks-r2c2-1", props, completeProvId);
    const openRows = await drainCursor(openCursor);
    expect(openRows.map(t => t.title)).toContain("Provisional Open");
    // Settle the pending root create so step 3's actions are the next in order.
    await hooks.tasksRejectAction("tasks-r2c2", "tasks-r2c2-1", props, createProvId);

    // 3. Reopening hidden parent then reordering its child (preserving parentId) stages, and both
    //    apply in submission order.
    await using hidParent = await defList.getTask("t-hid-p") as GoogleTask & Disposable;
    await using visChild = await defList.getTask("t-vis-c") as GoogleTask & Disposable;
    await hidParent.reopen();
    await visChild.move({ afterTaskId: null });
    const { submissions: subs2 } = await hooks.readQueue("q-r2c2");
    const reopenParentId = subs2[subs2.length - 2]!.actionId;
    const reorderChildId = subs2[subs2.length - 1]!.actionId;
    await hooks.tasksApplyAction("tasks-r2c2", "tasks-r2c2-1", props, reopenParentId);
    await hooks.tasksApplyAction("tasks-r2c2", "tasks-r2c2-1", props, reorderChildId);
  });

  it("marks dropped list rename responses unknown, keeps initially matching reread candidates, rejects moveTask into pending-deleted list, and redacts admin_policy_enforced prose", async () => {
    const ownerId = await seedAccount("owner-r3c2", "tok-r3c2");
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-r3c2")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-r3c2" };
    const serverOpts: Parameters<typeof createFakeTasksServer>[0] = {
      profilesByToken: { "tok-r3c2": { sub: "sub-r3c2", email: "r3c2@example.com" } },
      defaultListId: "list-def",
      dropResponseAfterListPatch: true,
      lists: [
        {
          id: "list-def",
          title: "My Tasks",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-def\"",
          tasks: [
            { id: "t-open", title: "Open Task", status: "needsAction", updated: "2026-12-01T00:00:00.000Z", position: "00000000000000000001", etag: "\"e-open\"" },
          ],
        },
        {
          id: "list-b",
          title: "List B",
          updated: "2026-12-01T00:00:00.000Z",
          etag: "\"l-b\"",
          tasks: [],
        },
      ],
    };
    const server = createFakeTasksServer(serverOpts);

    await hooks.tasksStartSession("tasks-r3c2", "tasks-r3c2-1", props, "q-r3c2");
    await using session = await hooks.openTasksAccountSession("tasks-r3c2", "tasks-r3c2-1", props, "q-r3c2") as GoogleTasksSession & Disposable;
    await using defList = await session.getDefaultList() as GoogleTaskList & Disposable;
    await using listB = await session.getList("list-b") as GoogleTaskList & Disposable;
    await using openTask = await defList.getTask("t-open") as GoogleTask & Disposable;

    // 1. Dropped PATCH response on renameList marks outcome unknown and refuses replay so a newer
    //    external rename is not overwritten.
    await listB.rename("Renamed Once");
    const { submissions: s1 } = await hooks.readQueue("q-r3c2");
    const renameId = s1[0]!.actionId;
    await expect(
      Promise.resolve(hooks.tasksApplyAction("tasks-r3c2", "tasks-r3c2-1", props, renameId)),
    ).rejects.toThrow(/uncertain outcome/);
    expect(server.getLists()[1]!.title).toBe("Renamed Once");
    serverOpts.dropResponseAfterListPatch = false;
    server.getLists()[1]!.title = "Newer External Title";
    await expect(
      Promise.resolve(hooks.tasksApplyAction("tasks-r3c2", "tasks-r3c2-1", props, renameId)),
    ).rejects.toThrow(/uncertain outcome|already/i);
    expect(server.getLists()[1]!.title).toBe("Newer External Title");
    await hooks.tasksRejectAction("tasks-r3c2", "tasks-r3c2-1", props, renameId);

    // 2. Open task with complete() then reopen(): open an open-only cursor, approve complete()
    //    before next() -> cursor still surfaces t-open via refreshed reread candidate.
    await openTask.complete();
    await openTask.reopen();
    await using openCursor = await defList.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
    const { submissions: s2 } = await hooks.readQueue("q-r3c2");
    const completeId = s2[1]!.actionId;
    const reopenId = s2[2]!.actionId;
    await hooks.tasksApplyAction("tasks-r3c2", "tasks-r3c2-1", props, completeId);
    const openRows = await drainCursor(openCursor);
    expect(openRows.map(t => t.id)).toContain("t-open");
    expect(openRows.find(t => t.id === "t-open")?.status).toBe("needsAction");
    await hooks.tasksApplyAction("tasks-r3c2", "tasks-r3c2-1", props, reopenId);

    // 2b. External deletion of an initially matching edited task with unchanged pending actions
    //     must NOT resurrect the deleted task from the reread cache.
    serverOpts.lists[0]!.tasks.push({
      id: "t-ext-del",
      title: "Externally deleted",
      status: "needsAction",
      due: "2026-12-10T00:00:00.000Z",
      updated: "2026-12-09T00:00:00.000Z",
      position: "00000000000000000001",
      etag: "\"etag-ext\"",
    });
    await using extTask = await defList.getTask("t-ext-del") as GoogleTask & Disposable;
    await extTask.update({ due: "2026-12-11" });
    await using dueCursor = await defList.listTasks({ dueMin: "2026-12-09" }) as Cursor<GoogleTaskInfo> & Disposable;
    serverOpts.lists[0]!.tasks = serverOpts.lists[0]!.tasks.filter(t => t.id !== "t-ext-del");
    const dueRows = await drainCursor(dueCursor);
    expect(dueRows.map(t => t.id)).not.toContain("t-ext-del");

    // 3. Cross-list moveTask into a list queued for deletion rejects before staging even with no
    //    destination parentId/afterTaskId.
    await session.deleteList("list-b");
    await expect(
      Promise.resolve(session.moveTask("list-def", "t-open", "list-b")),
    ).rejects.toThrow(/deleted/);

    // 4. admin_policy_enforced refresh refusal retains fixed guidance and strips provider prose.
    const policyOwnerId = await seedAccount("owner-pol", "tok-pol-expired");
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(policyOwnerId)),
      async (_inst, state) => {
        state.storage.kv.delete("accessToken");
      },
    );
    serverOpts.failTokenRefreshPolicyBlocked = {
      "refresh-owner-pol": "SECRET_ADMIN_POLICY_PROSE",
    };
    const policyProps: GoogleTasksGatekeeperImplProps = { userObjectId: policyOwnerId, accountSubject: "sub-pol" };
    await hooks.tasksStartSession("tasks-pol", "tasks-pol-1", policyProps, "q-pol");
    await using policySession = await hooks.openTasksAccountSession("tasks-pol", "tasks-pol-1", policyProps, "q-pol") as GoogleTasksSession & Disposable;
    const policyErr = await Promise.resolve(policySession.getDefaultList())
      .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(policyErr).toMatch(/admin_policy_enforced/);
    expect(policyErr).toMatch(/Google Workspace admin/);
    expect(policyErr).not.toMatch(/SECRET_ADMIN_POLICY_PROSE/);
  });

  it("sanitizes OAuth refresh errors in Tasks observer checks, keeps resolved provisional tasks in filtered cursors, and rejects createSubtask under a parent queued to leave the list", async () => {
    const ownerId = await seedAccount("owner-c3r1", "tok-c3r1");
    const observerId = await seedAccount("obs-c3r1", "tok-obs-stale");
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-c3r1")) as unknown as TestHooks;
    const serverOpts: Parameters<typeof createFakeTasksServer>[0] = {
      profilesByToken: {
        "tok-c3r1": { sub: "sub-c3r1", email: "c3r1@example.com" },
      },
      defaultListId: "list-a",
      filterDue: true,
      failTokenRefreshRemaining: { "refresh-obs-c3r1": 1 },
      lists: [
        {
          id: "list-a",
          title: "List A",
          updated: "2026-12-09T00:00:00.000Z",
          etag: "\"etag-a\"",
          tasks: [
            {
              id: "t-parent",
              title: "Parent in A",
              status: "needsAction",
              updated: "2026-12-09T00:00:00.000Z",
              position: "00000000000000000000",
              etag: "\"etag-p\"",
            },
          ],
        },
        {
          id: "list-b",
          title: "List B",
          updated: "2026-12-09T00:00:00.000Z",
          etag: "\"etag-b\"",
          tasks: [],
        },
      ],
    };
    createFakeTasksServer(serverOpts);
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-c3r1" };
    await hooks.tasksStartSession("tasks-c3r1", "tasks-c3r1-1", props, "q-c3r1");
    await using session = await hooks.openTasksAccountSession("tasks-c3r1", "tasks-c3r1-1", props, "q-c3r1") as GoogleTasksSession & Disposable;
    await using listA = await session.getList("list-a") as GoogleTaskList & Disposable;
    await using listB = await session.getList("list-b") as GoogleTaskList & Disposable;

    // 1. Observer probe 401 -> forced refresh 503 with error_description throws sanitized error.
    const obsErr = await Promise.resolve(
      hooks.tasksVerifyObserverAccess(
        "tasks-c3r1", "tasks-c3r1-1", props,
        [{ id: "obs-1", userObjectId: observerId }],
        ["tasks/user/sub-c3r1"],
      ),
    ).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(obsErr).toMatch(/temporarily_unavailable/);
    expect(obsErr).not.toMatch(/SECRET_OAUTH_BODY_TEXT/);

    // 2. Undated provisional task + queued due date: open dueMin cursor, approve ONLY createTask
    //    before next() -> cursor still surfaces the task with its resolved concrete ID and due date.
    await using provTask = await listA.createTask({ title: "Undated then due" }) as GoogleTask & Disposable;
    await provTask.update({ due: "2026-12-15" });
    await using dueCursor = await listA.listTasks({ dueMin: "2026-12-15" }) as Cursor<GoogleTaskInfo> & Disposable;
    const { submissions: subs1 } = await hooks.readQueue("q-c3r1");
    const createTaskId = subs1[0]!.actionId;
    const updateDueId = subs1[1]!.actionId;
    await hooks.tasksApplyAction("tasks-c3r1", "tasks-c3r1-1", props, createTaskId);
    const rows = await drainCursor(dueCursor);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe("Undated then due");
    expect(rows[0]!.due).toBe("2026-12-15");
    expect(rows[0]!.id).not.toMatch(/^pending:/);
    await hooks.tasksApplyAction("tasks-c3r1", "tasks-c3r1-1", props, updateDueId);

    // 3. Reject createSubtask on a parent handle in A once moveTask(A -> B) is queued.
    await using parentInA = await listA.getTask("t-parent") as GoogleTask & Disposable;
    await session.moveTask("list-a", "t-parent", "list-b");
    await expect(
      Promise.resolve(parentInA.createSubtask({ title: "Orphan child in A" })),
    ).rejects.toThrow(/does not exist in this list/i);
    // After the transfer lands, reopening the parent in B allows creating a subtask there.
    const { submissions: subs2 } = await hooks.readQueue("q-c3r1");
    const moveParentId = subs2[subs2.length - 1]!.actionId;
    await hooks.tasksApplyAction("tasks-c3r1", "tasks-c3r1-1", props, moveParentId);
    await using parentInB = await listB.getTask("t-parent") as GoogleTask & Disposable;
    await using childInB = await parentInB.createSubtask({ title: "Child in B" }) as GoogleTask & Disposable;
    const { submissions: subs3 } = await hooks.readQueue("q-c3r1");
    const createChildId = subs3[subs3.length - 1]!.actionId;
    await hooks.tasksApplyAction("tasks-c3r1", "tasks-c3r1-1", props, createChildId);
    const childMeta = await childInB.getMetadata();
    expect(childMeta.listId).toBe("list-b");
    expect(childMeta.parentId).toBe("t-parent");
  });

  it("sanitizes picker refresh errors via getGrantedCredentialSnapshot, captures provisional task seeds before setup rereads, and restores provisional lists when deleteList is rejected before next()", async () => {
    const ownerId = await seedAccount("owner-c3r2", "tok-c3r2");
    const pickerOwnerId = await seedAccount("picker-c3r2", "tok-picker-expired");
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(pickerOwnerId)),
      async (_inst, state) => {
        state.storage.kv.delete("accessToken");
      },
    );
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-c3r2")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-c3r2" };
    let approveDuringReread: (() => Promise<void>) | undefined;
    const serverOpts: Parameters<typeof createFakeTasksServer>[0] = {
      profilesByToken: {
        "tok-c3r2": { sub: "sub-c3r2", email: "c3r2@example.com" },
      },
      defaultListId: "list-a",
      filterDue: true,
      failTokenRefreshRemaining: { "refresh-picker-c3r2": 1 },
      onTaskGet: async taskId => {
        if (taskId === "t-saved" && approveDuringReread) {
          const fn = approveDuringReread;
          approveDuringReread = undefined;
          await fn();
        }
      },
      lists: [
        {
          id: "list-a",
          title: "List A",
          updated: "2026-12-09T00:00:00.000Z",
          etag: "\"etag-a\"",
          tasks: [
            {
              id: "t-saved",
              title: "Saved Undated",
              status: "needsAction",
              updated: "2026-12-09T00:00:00.000Z",
              position: "00000000000000000000",
              etag: "\"etag-s\"",
            },
          ],
        },
      ],
    };
    createFakeTasksServer(serverOpts);

    // 1. TasksConfiguratorUI hitting UserAccount.getGrantedCredentialSnapshot sanitizes 503 prose.
    const pickerAccount = testEnv.UserAccount.get(testEnv.UserAccount.idFromString(pickerOwnerId));
    const ui = new TasksConfiguratorUI(
      opts => pickerAccount.getGrantedCredentialSnapshot(["https://tasks.google.com/#list/:listId"], opts),
      () => pickerAccount.getCredentialsId(),
    );
    const pickerErr = await Promise.resolve(ui.listTaskLists(""))
      .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(pickerErr).toMatch(/temporarily_unavailable/);
    expect(pickerErr).not.toMatch(/SECRET_OAUTH_BODY_TEXT/);

    // 2. Provisional create approved WHILE listTasks({ dueMin }) is rereading another concrete task
    //    still surfaces via its captured provisional seed + refresh reread.
    await hooks.tasksStartSession("tasks-c3r2", "tasks-c3r2-1", props, "q-c3r2");
    await using session = await hooks.openTasksAccountSession("tasks-c3r2", "tasks-c3r2-1", props, "q-c3r2") as GoogleTasksSession & Disposable;
    await using listA = await session.getList("list-a") as GoogleTaskList & Disposable;
    await using savedTask = await listA.getTask("t-saved") as GoogleTask & Disposable;
    await savedTask.update({ due: "2026-12-20" });
    await using provTask = await listA.createTask({ title: "Mid-setup resolved" }) as GoogleTask & Disposable;
    await provTask.update({ due: "2026-12-20" });
    const { submissions: s1 } = await hooks.readQueue("q-c3r2");
    const createProvId = s1[1]!.actionId;
    approveDuringReread = async () => {
      const inCtxHooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-c3r2")) as unknown as TestHooks;
      await inCtxHooks.tasksApplyAction("tasks-c3r2", "tasks-c3r2-1", props, createProvId);
    };
    await using dueCursor = await listA.listTasks({ dueMin: "2026-12-20" }) as Cursor<GoogleTaskInfo> & Disposable;
    const dueRows = await drainCursor(dueCursor);
    expect(dueRows.map(t => t.title)).toContain("Mid-setup resolved");
    expect(dueRows.find(t => t.title === "Mid-setup resolved")?.id).not.toMatch(/^pending:/);

    // 3. Provisional list with pending deleteList: open listLists(), reject only deleteList before
    //    next() -> cursor surfaces the restored provisional list.
    await using provList = await session.createList("Ephemeral List") as GoogleTaskList & Disposable;
    const provListMeta = await provList.getMetadata();
    await session.deleteList(provListMeta.id);
    await using listsCursor = await session.listLists() as Cursor<GoogleTaskListInfo> & Disposable;
    const { submissions: s2 } = await hooks.readQueue("q-c3r2");
    const deleteProvListId = s2[s2.length - 1]!.actionId;
    await hooks.tasksRejectAction("tasks-c3r2", "tasks-c3r2-1", props, deleteProvListId);
    const listRows = await drainCursor(listsCursor);
    expect(listRows.map(l => l.title)).toContain("Ephemeral List");
  });

  it("refuses edits through a handle the task is queued to leave", async () => {
    const ownerId = await seedAccount("owner-c3r3", "tok-c3r3");
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-c3r3")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-c3r3" };
    createFakeTasksServer({
      profilesByToken: { "tok-c3r3": { sub: "sub-c3r3", email: "c3r3@example.com" } },
      defaultListId: "list-a",
      lists: [
        {
          id: "list-a",
          title: "List A",
          updated: "2026-12-09T00:00:00.000Z",
          etag: "\"etag-a\"",
          tasks: [{
            id: "t-1",
            title: "Leaving",
            status: "needsAction",
            updated: "2026-12-09T00:00:00.000Z",
            position: "00000000000000000000",
            etag: "\"etag-t1\"",
          }],
        },
        { id: "list-b", title: "List B", updated: "2026-12-09T00:00:00.000Z", etag: "\"etag-b\"", tasks: [] },
      ],
    });
    await hooks.tasksStartSession("tasks-c3r3", "tasks-c3r3-1", props, "q-c3r3");
    await using session = await hooks.openTasksAccountSession("tasks-c3r3", "tasks-c3r3-1", props, "q-c3r3") as GoogleTasksSession & Disposable;

    // A task queued to move A -> B can no longer be edited through an A handle, whether that list
    // was opened by its concrete ID or as `@default`.
    await using listA = await session.getList("list-a") as GoogleTaskList & Disposable;
    await using leaving = await listA.getTask("t-1") as GoogleTask & Disposable;
    await using defaultList = await session.getDefaultList() as GoogleTaskList & Disposable;
    await using viaDefault = await defaultList.getTask("t-1") as GoogleTask & Disposable;
    await session.moveTask("list-a", "t-1", "list-b");
    await expect(Promise.resolve(leaving.complete())).rejects.toThrow(/queued to move/);
    await expect(Promise.resolve(leaving.update({ notes: null }))).rejects.toThrow(/queued to move/);
    await expect(Promise.resolve(leaving.delete())).rejects.toThrow(/queued to move/);
    await expect(Promise.resolve(viaDefault.delete())).rejects.toThrow(/queued to move/);
    await expect(Promise.resolve(viaDefault.update({ notes: null }))).rejects.toThrow(/queued to move/);
  });

  it("keeps each chat's pending Tasks changes on its own branch", async () => {
    const ownerId = await seedAccount("owner-branches", "tok-branches");
    const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName("hooks-branches")) as unknown as TestHooks;
    const props: GoogleTasksGatekeeperImplProps = { userObjectId: ownerId, accountSubject: "sub-branches" };
    createFakeTasksServer({
      profilesByToken: { "tok-branches": { sub: "sub-branches", email: "branches@example.com" } },
      defaultListId: "list-default",
      lists: [{ id: "list-default", title: "Default", updated: "2026-12-09T00:00:00.000Z", etag: "\"e0\"", tasks: [] }],
    });
    await runBranchHarness<GoogleTasksSession>({
      startSession: (queue, branch) =>
        hooks.tasksStartBranchSession("tasks-branches", "tasks-branches-1", props, queue, branch),
      applyActions: (branch, actions, cache) =>
        hooks.tasksApplyActions("tasks-branches", "tasks-branches-1", props, branch, actions, cache),
      submit: (session, marker) => session.createList(marker),
      reads: async (session, marker) => {
        await using cursor = await session.listLists() as Cursor<GoogleTaskListInfo> & Disposable;
        return (await drainCursor(cursor)).some(list => list.title === marker);
      },
    });
  });
});


