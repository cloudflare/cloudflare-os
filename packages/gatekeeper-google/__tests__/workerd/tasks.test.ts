import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionKind, ResourceDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { GoogleTasksGatekeeperImplProps } from "../../src/tasks";
import type { Cursor, GoogleTask, GoogleTaskInfo, GoogleTaskList } from "../../src/task-list-types";
import type { GoogleTasksSession } from "../../src/tasks-types";
import { TasksConfiguratorUI } from "../../src/google-configurators";
import type { TestHooks as TestHooksImpl } from "./worker";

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
  tasksVerifyObserverAccess(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
    observers: Array<{ id: string; userObjectId: string }>, subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }>;
  failNextObservation(queueId: string, title: string): void;
  pauseObservation(queueId: string, title: string): void;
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
  UserAccount: DurableObjectNamespace;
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
  onTasksListFetch?: (pageToken: string | null) => Promise<void> | void;
  bumpEtagAfterGetForTaskId?: string;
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
    const rawBody = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (url.hostname === "www.googleapis.com" && url.pathname === "/oauth2/v3/userinfo") {
      const profile = opts.profilesByToken[auth];
      if (!profile) return json({ error: "unauthorized" }, 401);
      return json(profile);
    }

    if (url.hostname !== "tasks.googleapis.com") {
      return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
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
        return json({ id: list.id, title: list.title, updated: list.updated, etag: list.etag });
      }
      if (method === "DELETE") {
        if (list.id === opts.defaultListId) {
          return json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, 400);
        }
        opts.lists = opts.lists.filter(l => l.id !== list.id);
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
        const items = list.tasks.filter(t => {
          if (t.status === "completed" && !showCompleted) return false;
          if (t.hidden && !showHidden) return false;
          if (t.assignmentInfo && !showAssigned) return false;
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
        srcList.tasks = srcList.tasks.filter(t => t.id !== taskId);
        destList.tasks.push(task);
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
        list.tasks = list.tasks.filter(t => t.id !== taskId);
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
    expect(acctKinds).toEqual(["createTaskLists", "renameTaskLists", "manageTasks"]);

    const listKinds = (await hooks.tasksGetAutoApprovableActions("list", "list-1", listProps)).map(k => k.tag);
    expect(listKinds).toEqual(["renameTaskLists", "manageTasks"]);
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

    // 4. clearCompleted -> autoApprovable: false
    await defList.clearCompleted();

    // 5. deleteList("@default") rejected immediately; concrete default list ID rejected at apply time
    await expect(Promise.resolve(session.deleteList("@default"))).rejects.toThrow(/@default/);
    await session.deleteList("list-default");

    // 6. move with empty target rejected; move({ afterTaskId }) preserves parentId
    using childTask = await defList.getTask("task-child") as GoogleTask & Disposable;
    await expect(Promise.resolve(childTask.move({}))).rejects.toThrow(/parentId.*afterTaskId/);
    await childTask.move({ afterTaskId: "task-assigned" });

    // 7. Same-list moveTask rejected; cross-list moveTask -> moves task to list-work
    await expect(Promise.resolve(
      session.moveTask("list-default", "task-personal", "list-default"),
    )).rejects.toThrow(/different lists/);
    using movedHandle = await session.moveTask("list-default", "task-personal", "list-work") as GoogleTask & Disposable;

    // 8. Another personal update on task-child that we will race into an assigned task before apply (TOCTOU test)
    await childTask.update({ title: "Should fail TOCTOU" });

    const { submissions } = await runInDurableObject(hooksStub, inst => (inst as unknown as TestHooks).readQueue("q-act"));
    expect(submissions).toHaveLength(8);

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
    expect(submissions[3]!.description.autoApprovable).toBe(false); // clearCompleted
    expect(submissions[4]!.description.autoApprovable).toBe(false); // deleteList("list-default")
    expect(submissions[5]!.description.autoApprovable).toBe(true);  // personal move
    expect(submissions[6]!.description.autoApprovable).toBe(true);  // personal cross-list move
    expect(submissions[7]!.description.autoApprovable).toBe(true);  // personal update (pre-race)

    // Apply action 4 (deleteList on concrete default list ID) -> fails at apply time
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-act", "tasks-act-1", props, submissions[4]!.actionId),
    )).rejects.toThrow(/default Google Tasks list/);

    // Apply action 0 (personal title update) -> sends If-Match header and updates title
    await hooks.tasksApplyAction("tasks-act", "tasks-act-1", props, submissions[0]!.actionId);
    const patchReq = server.requests.find(r => r.method === "PATCH" && r.path.endsWith("/tasks/task-personal"));
    expect(patchReq?.ifMatch).toBe("\"et1\"");
    expect(server.getLists()[0]!.tasks.find(t => t.id === "task-personal")?.title).toBe("Buy oat milk");

    // Apply action 5 (child move with omitted parentId) -> preserves parent=task-personal in query
    await hooks.tasksApplyAction("tasks-act", "tasks-act-1", props, submissions[5]!.actionId);
    const childMoveReq = server.requests.find(r => r.method === "POST" && r.path.endsWith("/tasks/task-child/move"));
    expect(new URLSearchParams(childMoveReq?.search).get("parent")).toBe("task-personal");

    // Apply action 6 (cross-list moveTask) -> moves task-personal to list-work, handle reads from list-work
    await hooks.tasksApplyAction("tasks-act", "tasks-act-1", props, submissions[6]!.actionId);
    const movedMeta: GoogleTaskInfo = await movedHandle.getMetadata();
    expect(movedMeta.listId).toBe("list-work");
    expect(movedMeta.id).toBe("task-personal");
    expect(movedMeta.title).toBe("Buy oat milk");

    // Race task-child into an assigned task before applying auto-approved action 7 -> MUST fail closed
    const liveChild = server.getLists()[0]!.tasks.find(t => t.id === "task-child")!;
    liveChild.assignmentInfo = { surfaceType: "DOCUMENT", driveResourceInfo: { driveFileId: "doc-race" } };
    const patchCountBefore = server.requests.filter(r => r.method === "PATCH").length;
    await expect(Promise.resolve(
      hooks.tasksApplyAction("tasks-act", "tasks-act-1", props, submissions[7]!.actionId),
    )).rejects.toThrow(/explicit approval/);
    expect(server.requests.filter(r => r.method === "PATCH")).toHaveLength(patchCountBefore);

    // Reject remaining unapplied actions cleanly
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[1]!.actionId);
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[2]!.actionId);
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[3]!.actionId);
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[4]!.actionId);
    await hooks.tasksRejectAction("tasks-act", "tasks-act-1", props, submissions[7]!.actionId);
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
    using cursor = await list.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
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
    await using cursor = await list.listTasks() as Cursor<GoogleTaskInfo> & Disposable;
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

    // Restore grant again and verify the cursor did NOT advance past page 1 ("t1").
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("grantedResources", [listPattern]);
        state.storage.kv.put("credentialsId", "cred-pause-restored-2");
      },
    );
    expect((await cursor.next())?.map(t => t.id)).toEqual(["t1"]);

    // 3. Same-grant reconnect (new credentialsId) during paused observation authorization ->
    // rejects with credential-change error and still does not advance past "t2".
    await hooks.pauseObservation("q-pause", "List Google tasks");
    const page2Promise = Promise.resolve(cursor.next());
    await hooks.waitForPausedObservation("q-pause");
    await runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ownerId)),
      async (_inst, state) => {
        state.storage.kv.put("credentialsId", "cred-pause-reconnected-3");
      },
    );
    await hooks.releasePausedObservation("q-pause");
    await expect(page2Promise).rejects.toThrow(/credentials changed/);

    expect((await cursor.next())?.map(t => t.id)).toEqual(["t2"]);
    expect(await cursor.next()).toBeNull();
  });

  it("probes Google Tasks live for observers, inspects resolved provisional handles, prevents PATCH replay on ambiguous failure, covers provisional lifecycle + cascade, and fences multi-page cursor reconnects", async () => {
    const ownerId = await seedAccount("owner-p2", "tok-p2-ok");
    const revokedTokenId = await seedAccount("owner-p2-revoked-scope", "tok-p2-403");
    const outageTokenId = await seedAccount("owner-p2-outage", "tok-p2-503");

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
      },
      defaultListId: "list-main",
      taskPageSize: 1,
      lists,
      failListTaskListsByToken: {
        "tok-p2-403": { status: 403, rpcStatus: "PERMISSION_DENIED", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" },
        "tok-p2-503": { status: 503, rpcStatus: "UNAVAILABLE" },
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
    await using movedHandle = await session.moveTask(createdListId, parentTask.id, "list-main") as GoogleTask & Disposable;
    expect(movedHandle).toBeDefined();

    const { submissions: s2 } = await hooks.readQueue("q-p2");
    expect(s2[3]!.description.autoApprovable).toBe(false);
    expect(s2[4]!.description.autoApprovable).toBe(true);
    await hooks.tasksRejectAction("tasks-p2", "tasks-p2-1", props, s2[3]!.actionId);
    await hooks.tasksApplyAction("tasks-p2", "tasks-p2-1", props, s2[4]!.actionId);
    expect(lists.find(l => l.id === "list-main")!.tasks.some(t => t.id === parentTask.id)).toBe(true);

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

    // 7. Reconnect between page 1 (filtered empty by dueMin) and page 2 inside ONE cursor.next() rejects without advancing.
    await using filteredCursor = await mainList.listTasks({ dueMin: "2026-12-01" }) as Cursor<GoogleTaskInfo> & Disposable;
    triggerReconnectAfterPage1 = true;
    await expect(Promise.resolve(filteredCursor.next())).rejects.toThrow(/credentials changed/);
    // Retry after reconnect succeeds from the beginning and returns t-match.
    expect((await filteredCursor.next())?.map(t => t.id)).toEqual(["t-match"]);
    expect(await filteredCursor.next()).toBeNull();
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

    // Ungranted account cannot enumerate lists.
    granted = false;
    const listCallsBefore = server.requests.filter(r => r.path === "/tasks/v1/users/@me/lists").length;
    await expect(ui.listTaskLists("")).rejects.toThrow(/has not granted access/);
    expect(server.requests.filter(r => r.path === "/tasks/v1/users/@me/lists")).toHaveLength(listCallsBefore);
  });
});


