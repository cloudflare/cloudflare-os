// The grant a workspace's owner, or a collaborator who can edit it, gives deployment admins to
// read its content
// (Overseer.getAdminGrant(), grantAdminAccess() and revokeAdminAccess()): who may call them, what
// each stores and returns, that the workspace keeps one such grant and renews it in place, that
// nothing is written to the admin audit log or anywhere else in the workspace, that they never
// read or change a grant a second admin's approval gave, and how a grant given with a feedback
// report reaches the report that shows it.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding) whose impl.env is replaced
// per test, over real sessions opened on it. The deployment-wide log is the real
// AdminAuditDurableObject the Overseer reaches through ctx.exports, read back through the
// TEST_ADMIN_AUDIT binding.

import { afterEach, describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  ADMIN_ACCESS_ERROR_CODES, ADMIN_GRANT_ERROR_CODES, ADMIN_GRANT_LIFETIME_SECONDS,
  FEEDBACK_REPORT_ERROR_CODES, MAX_ADMIN_AUDIT_ARG_LENGTH, OPEN_WORKSPACE_ERROR_CODES,
  getAdminAccessErrorCode, getAdminGrantErrorCode, getFeedbackReportErrorCode,
  getOpenWorkspaceErrorCode,
  type AdminAccessGrant, type AdminWorkspaceAccess, type AiChatAuthorInfo,
  type CollaboratorRole, type Overseer,
} from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { AdminAuditDurableObject } from "../src/admin-audit.js";
import type { FeedbackReportsDurableObject } from "../src/feedback-reports.js";
import { namedUser } from "../src/admin-access.js";
import { ADMIN_CONFIG_KEY } from "../src/storage-schema/blueprints-kv.js";
// Load the whole backend (the pool's `main`) up front, so its slow load does not count against the
// first test's timeout.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_ADMIN_AUDIT: DurableObjectNamespace<AdminAuditDurableObject>;
    TEST_FEEDBACK_REPORTS: DurableObjectNamespace<FeedbackReportsDurableObject>;
  }
}

const OWNER: AiChatAuthorInfo = { type: "user", id: "owner@example.test", name: "Owner" };
const BOB: AiChatAuthorInfo = { type: "user", id: "bob@example.test", name: "Bob" };
const ADMIN = { id: "deployment-admin@example.test", name: "Ada Admin" };
// The pool sets no ADMIN_AUDIT_RETENTION_MIN_DAYS, so retention is at least 90 days.
const RETENTION = 90;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const LIFETIME_MS = ADMIN_GRANT_LIFETIME_SECONDS * 1000;
const OWNER_ONLY = "Only the workspace owner can give admins access to it.";
const USE_ONLY = "Unauthorized: this collaborator only has permission to use the gadget's UI.";
const DELETED = "Workspace has been deleted.";
// The key the workspace stores its owner's grant under, and the prefix of those it stores the
// admins' grants under.
const OWNER_GRANT_KEY = "ownerAdminGrant";
const ADMINS_GRANT_KEYS = "adminGrants:";

// A user object's id, as the fake namespace derives it from the account's name.
function userIdOf(name: string): string {
  return `user-do:${name}`;
}
const OWNER_USER_ID = userIdOf(OWNER.id);

type Workspace = {
  impl: any;
  instance: OverseerDurableObject;
  state: DurableObjectState;
  id: string;
  // The accounts that exist, by name: what whoami() answers.
  accounts: Map<string, AiChatAuthorInfo>;
  // The deployment's stored settings, as the fake KV serves them.
  config: { adminWorkspaceAccess: AdminWorkspaceAccess; adminAuditRetentionDays: number };
  // Replaces the KV read when set, so a test can hold a call at its config read.
  kvGet?: (key: string) => Promise<string | null>;
  // Replaces an account's whoami() when set, so a test can hold a call at its profile read.
  whoami?: (profile: AiChatAuthorInfo) => Promise<AiChatAuthorInfo>;
};

// The fake user objects: each answers what a workspace asks of an account, and nothing is kept.
function fakeUsers(ws: Workspace) {
  let user = (id: string) => ({
    id,
    whoami: async () => {
      let profile = ws.accounts.get(id.slice(userIdOf("").length));
      if (!profile) throw new Error(`No account behind ${id}.`);
      return ws.whoami ? ws.whoami(profile) : profile;
    },
    listGatekeeperVendors: async () => [],
    setWorkspaceLastActive: async () => {},
    recordSharedWorkspaceOpen: async () => {},
    workspaceRemoved: async () => {},
    messageArrived: async () => {},
    getWorkspace: async () => null,
    getGadget: async () => null,
    syncWorkspaceOutputs: async () => {},
  });
  return { idFromString: (id: string) => id, idFromName: userIdOf, get: user };
}

// Sets impl.env to the pool's env with a cap of "content", a fake BLUEPRINTS serving
// `ws.config`, and `vars`.
function setEnv(ws: Workspace, vars: Record<string, unknown> = {}): void {
  ws.impl.env = {
    ...env,
    ADMIN_WORKSPACE_ACCESS_MAX: "content",
    BLUEPRINTS: {
      get: async (key: string) => ws.kvGet ? ws.kvGet(key)
          : key === ADMIN_CONFIG_KEY ? JSON.stringify(ws.config) : null,
    },
    ...vars,
  };
}

// An initialised workspace whose deployment lets content be granted: the level in force is
// "content".
async function withWorkspace(fn: (ws: Workspace) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`admin-owner-grants-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject, state) => {
    let impl = (instance as unknown as { impl: any }).impl;
    let ws: Workspace = {
      impl, instance, state, id: state.id.toString(),
      accounts: new Map([[OWNER.id, OWNER], [BOB.id, BOB]]),
      config: { adminWorkspaceAccess: "content", adminAuditRetentionDays: RETENTION },
    };
    setEnv(ws);
    impl.directories = {
      getByName: () => ({ syncWorkspace: async () => {}, removeWorkspace: async () => {} }),
    };
    impl.users = fakeUsers(ws);
    // The side effects of opening and deleting that reach outside the workspace.
    impl.ensureAmbientCapsules = async () => {};
    impl.markOutputsDirty = () => {};
    impl.scheduleAccessRestart = async () => {};
    impl.ownerId = OWNER_USER_ID;
    impl.ownerProfileId = OWNER.id;
    impl.storage.ownerId.put(OWNER_USER_ID);
    impl.storage.title.put("Quarterly plan");
    await fn(ws);
  });
}

// Runs `fn` over a real owner session on the workspace.
async function asOwner<T>(ws: Workspace, fn: (client: Overseer) => Promise<T>): Promise<T> {
  // Disposed with the session: the session holds a duplicate of the stub until then.
  using notifyClosed = new NativeRpcStub<() => void>(() => {});
  using client = await ws.instance.open(OWNER_USER_ID, OWNER.id, notifyClosed);
  return await fn(client);
}

// Runs `fn` over a real session of BOB's, a collaborator with `role`.
async function asCollaborator<T>(ws: Workspace, role: CollaboratorRole,
                                 fn: (client: Overseer) => Promise<T>): Promise<T> {
  // What open() consults for someone who is not the owner: their access, and the sharing manager,
  // which it reaches to redeem a share key and which a grant asks whether its giver still builds.
  let access = role === "use" ? { role, gadgetIds: "all" } : { role };
  let authorize = vi.spyOn(ws.impl, "authorizeCollaborator").mockResolvedValue(access);
  let sharing = vi.spyOn(ws.impl, "getSharingManager")
      .mockResolvedValue({ getEffectiveAccess: () => access });
  try {
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    using client = await ws.instance.open(userIdOf(BOB.id), BOB.id, notifyClosed);
    return await fn(client);
  } finally {
    authorize.mockRestore();
    sharing.mockRestore();
  }
}

// A grant given an hour ago and live for another, with `overrides`.
function grantOf(overrides: Partial<AdminAccessGrant> = {}): AdminAccessGrant {
  return {
    id: crypto.randomUUID(), level: "content", source: "owner", scope: "workspace",
    grantedBy: namedUser(OWNER),
    grantedAt: new Date(Date.now() - HOUR_MS), expiresAt: new Date(Date.now() + HOUR_MS),
    ...overrides,
  };
}

// A grant a second admin's approval gave, as the workspace stores one.
function approvalGrantOf(overrides: Partial<AdminAccessGrant> = {}): AdminAccessGrant {
  return grantOf({
    source: "admins", grantedBy: ADMIN, requestedBy: "requester-admin@example.test",
    requestId: `request-${crypto.randomUUID()}`, reason: "Asked to look", ...overrides,
  });
}

// Stores `grant` as the owner's grant directly, and returns it.
function putOwn(ws: Workspace, grant: AdminAccessGrant): AdminAccessGrant {
  ws.impl.storage.ownerAdminGrant.put(grant);
  return grant;
}

// The owner's grant as the workspace stores it.
function ownGrant(ws: Workspace): AdminAccessGrant | null {
  return ws.impl.storage.ownerAdminGrant.get();
}

// Puts `grant` among the admins' grants directly, and returns it.
function putApproval(ws: Workspace, grant: AdminAccessGrant): AdminAccessGrant {
  ws.impl.storage.adminGrants.put(grant);
  return grant;
}

// The admins' grants the workspace stores, in no particular order.
function approvalGrants(ws: Workspace): AdminAccessGrant[] {
  return [...ws.impl.storage.adminGrants.list()];
}

// One of the admins' grants exactly as it is kept: the raw value under its key.
function rawApproval(ws: Workspace, id: string): unknown {
  return ws.state.storage.kv.get(`${ADMINS_GRANT_KEYS}${id}`);
}

// A promise a test settles when it chooses.
function held<T>(): { promise: Promise<T>; release: (value: T) => void } {
  let { promise, resolve } = Promise.withResolvers<T>();
  return { promise, release: resolve };
}

// Lets what has been started reach the call it is held at.
async function settle(): Promise<void> {
  await scheduler.wait(20);
}

// Everything the workspace stores but its grants, keys and values.
function storedBesidesGrants(ws: Workspace): [string, unknown][] {
  return [...ws.state.storage.kv.list()]
      .filter(([key]) => key !== OWNER_GRANT_KEY && !key.startsWith(ADMINS_GRANT_KEYS));
}

// The deployment-wide audit log, newest first.
async function auditRecords(): Promise<unknown[]> {
  return (await env.TEST_ADMIN_AUDIT.getByName("").list({ limit: 200 }, RETENTION)).records;
}

// What a call is refused with: its code, when it has one, and its message.
async function refusalOf(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise;
  } catch (err) {
    return {
      code: getAdminAccessErrorCode(err),
      message: err instanceof Error ? err.message : String(err),
    };
  }
  throw new Error("Expected a refusal.");
}

// The three methods, as calls on `client`.
function grantCalls(client: Overseer): (() => Promise<unknown>)[] {
  return [
    () => client.getAdminGrant(), () => client.grantAdminAccess(),
    () => client.revokeAdminAccess(),
  ];
}

afterEach(() => {
  vi.useRealTimers();
});

describe("who may call the grant methods", () => {
  it("lets a collaborator who builds give, renew and end the grant, named as who did",
      () => withWorkspace(async ws => {
    let bob = { id: BOB.id, name: BOB.name };
    let grant = await asCollaborator(ws, "build", client => client.grantAdminAccess());
    expect(grant).toMatchObject({ source: "owner", scope: "workspace", grantedBy: bob });
    expect(ownGrant(ws)).toStrictEqual(grant);

    // A renewal names whoever renewed, under the same id.
    let renewed = await asOwner(ws, client => client.grantAdminAccess());
    expect(renewed).toStrictEqual({
      ...grant, grantedBy: { id: OWNER.id, name: OWNER.name }, expiresAt: expect.any(Date),
    });
    expect(await asCollaborator(ws, "build", client => client.grantAdminAccess()))
        .toStrictEqual({ ...renewed, grantedBy: bob, expiresAt: expect.any(Date) });

    await asCollaborator(ws, "build", async client => {
      await client.revokeAdminAccess();
      expect(await client.getAdminGrant()).toStrictEqual(ownGrant(ws));
    });
    expect(ownGrant(ws)).toMatchObject({ id: grant.id, revokedBy: bob });
    expect(ws.impl.liveAdminGrants()).toStrictEqual([]);
  }));

  it("refuses a collaborator who builds where only the owner adds people, with the owner-only error",
      () => withWorkspace(async ws => {
    ws.impl.storage.ownerInvitesOnly.put(true);
    let live = putOwn(ws, grantOf());
    await asCollaborator(ws, "build", async client => {
      for (let call of grantCalls(client)) {
        expect(await refusalOf(call())).toStrictEqual({ code: undefined, message: OWNER_ONLY });
      }
    });
    expect(ownGrant(ws)).toStrictEqual(live);
    // The owner is not held to it.
    await asOwner(ws, client => client.revokeAdminAccess());
    expect(ownGrant(ws)).toMatchObject({ id: live.id, revokedBy: { id: OWNER.id } });
  }));

  it("refuses a collaborator whose access went while their session stayed open",
      () => withWorkspace(async ws => {
    let live = putOwn(ws, grantOf());
    await asCollaborator(ws, "build", async client => {
      // As after the workspace changed hands without them, until the restart ends the session.
      vi.spyOn(ws.impl, "getSharingManager")
          .mockResolvedValue({ getEffectiveAccess: () => undefined });
      for (let call of grantCalls(client)) {
        expect(await refusalOf(call())).toStrictEqual(
            { code: undefined, message: "You no longer have access to this workspace." });
      }
    });
    expect(ownGrant(ws)).toStrictEqual(live);
  }));

  it("refuses to read the grant for a collaborator whose access went while the policy was read",
      () => withWorkspace(async ws => {
    putOwn(ws, grantOf());
    await asCollaborator(ws, "build", async client => {
      let sharing = await ws.impl.getSharingManager();
      ws.kvGet = async () => {
        sharing.getEffectiveAccess = () => undefined;
        return JSON.stringify(ws.config);
      };
      expect(await refusalOf(client.getAdminGrant())).toStrictEqual(
          { code: undefined, message: "You no longer have access to this workspace." });
    });
  }));

  it("refuses a collaborator who only uses a gadget, with the use-only error",
      () => withWorkspace(async ws => {
    let live = putOwn(ws, grantOf());
    await asCollaborator(ws, "use", async client => {
      for (let call of grantCalls(client)) {
        expect(await refusalOf(call())).toStrictEqual({ code: undefined, message: USE_ONLY });
      }
    });
    expect(ownGrant(ws)).toStrictEqual(live);
  }));
});

describe("giving a grant", () => {
  it("stores a grant for 72 hours and returns it", () => withWorkspace(async ws => {
    await asOwner(ws, async client => {
      expect(await client.getAdminGrant()).toBeNull();

      let before = Date.now();
      let grant = await client.grantAdminAccess();
      let after = Date.now();

      expect(grant).toStrictEqual({
        id: expect.any(String), level: "content", source: "owner", scope: "workspace",
        grantedBy: { id: OWNER.id, name: OWNER.name },
        grantedAt: expect.any(Date), expiresAt: expect.any(Date),
      });
      expect(grant.grantedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(grant.grantedAt.getTime()).toBeLessThanOrEqual(after);
      expect(grant.expiresAt.getTime() - grant.grantedAt.getTime()).toBe(LIFETIME_MS);
      expect(ownGrant(ws)).toStrictEqual(grant);
      expect(await client.getAdminGrant()).toStrictEqual(grant);
      expect(ws.impl.liveAdminGrants()).toStrictEqual([grant]);
      // The owner's grant is its own stored value: nothing joins the admins' grants.
      expect(approvalGrants(ws)).toStrictEqual([]);
    });
  }));

  it("keeps the id and moves the end 72 hours from now when given again, any number of times",
      () => withWorkspace(async ws => {
    await asOwner(ws, async client => {
      let grant = await client.grantAdminAccess();
      // As though given two days ago, with a day left.
      let grantedAt = new Date(Date.now() - 2 * DAY_MS);
      putOwn(ws, { ...grant, grantedAt, expiresAt: new Date(grantedAt.getTime() + LIFETIME_MS) });

      let last = grantedAt.getTime() + LIFETIME_MS;
      for (let i = 0; i < 60; i++) {
        let before = Date.now();
        let renewed = await client.grantAdminAccess();
        let after = Date.now();

        expect(renewed).toStrictEqual({ ...grant, grantedAt, expiresAt: expect.any(Date) });
        expect(renewed.expiresAt.getTime()).toBeGreaterThanOrEqual(before + LIFETIME_MS);
        expect(renewed.expiresAt.getTime()).toBeLessThanOrEqual(after + LIFETIME_MS);
        expect(renewed.expiresAt.getTime()).toBeGreaterThanOrEqual(last);
        expect(ownGrant(ws)).toStrictEqual(renewed);
        expect(ws.impl.liveAdminGrants()).toStrictEqual([renewed]);
        last = renewed.expiresAt.getTime();
      }
    });
  }));

  it("gives a grant with a new id after an end, replacing the ended record",
      () => withWorkspace(async ws => {
    await asOwner(ws, async client => {
      let first = await client.grantAdminAccess();
      await client.revokeAdminAccess();
      expect(await client.getAdminGrant()).toMatchObject({ id: first.id, revokedBy: namedUser(OWNER) });

      let second = await client.grantAdminAccess();
      expect(second.id).not.toBe(first.id);
      expect(second).toStrictEqual({
        id: expect.any(String), level: "content", source: "owner", scope: "workspace",
        grantedBy: namedUser(OWNER), grantedAt: expect.any(Date), expiresAt: expect.any(Date),
      });
      expect(second.expiresAt.getTime() - second.grantedAt.getTime()).toBe(LIFETIME_MS);
      // One record: the ended grant is gone.
      expect(ownGrant(ws)).toStrictEqual(second);
      expect(await client.getAdminGrant()).toStrictEqual(second);
      expect(ws.impl.liveAdminGrants()).toStrictEqual([second]);
    });
  }));

  it("replaces a grant that ran out, or whose end is not a valid time, as one that was ended",
      () => withWorkspace(async ws => {
    await asOwner(ws, async client => {
      for (let expiresAt of [new Date(Date.now() - 1), new Date(NaN)]) {
        let ended = putOwn(ws, grantOf({ expiresAt }));
        expect(ws.impl.liveAdminGrants()).toStrictEqual([]);

        let grant = await client.grantAdminAccess();
        expect(grant.id).not.toBe(ended.id);
        expect(grant.expiresAt.getTime() - grant.grantedAt.getTime()).toBe(LIFETIME_MS);
        expect(ownGrant(ws)).toStrictEqual(grant);
      }
    });
  }));

  it("is live beside an approval's grant, the newest first", () => withWorkspace(async ws => {
    let approval = putApproval(ws, approvalGrantOf({ grantedAt: new Date(Date.now() - HOUR_MS) }));
    let older = putOwn(ws, grantOf({ grantedAt: new Date(Date.now() - 2 * HOUR_MS) }));
    expect(ws.impl.liveAdminGrants()).toStrictEqual([approval, older]);

    await asOwner(ws, async client => {
      // Renewed, it is as old as it was.
      let renewed = await client.grantAdminAccess();
      expect(ws.impl.liveAdminGrants()).toStrictEqual([approval, renewed]);

      await client.revokeAdminAccess();
      let newest = await client.grantAdminAccess();
      expect(ws.impl.liveAdminGrants()).toStrictEqual([newest, approval]);
    });
  }));

  it("keeps an id and a bounded name of the owner, and nothing else of their profile",
      () => withWorkspace(async ws => {
    ws.accounts.set(OWNER.id, {
      ...OWNER, name: "n".repeat(1_000_000), commitEmail: "owner@example.test",
      description: "About the owner",
    });
    await asOwner(ws, async client => {
      let grant = await client.grantAdminAccess();
      let owner = { id: OWNER.id, name: `${"n".repeat(MAX_ADMIN_AUDIT_ARG_LENGTH - 1)}…` };
      expect(grant.grantedBy).toStrictEqual(owner);
      expect(ownGrant(ws)!.grantedBy).toStrictEqual(owner);

      await client.revokeAdminAccess();
      expect((await client.getAdminGrant())!.revokedBy).toStrictEqual(owner);
      expect(ownGrant(ws)!.revokedBy).toStrictEqual(owner);
      expect(JSON.stringify(ownGrant(ws)).length).toBeLessThan(2048);
    });
  }));

  it("is refused while the level in force is below content, and stores nothing",
      () => withWorkspace(async ws => {
    await asOwner(ws, async client => {
      // First with no grant, then with a live one, which is not renewed.
      for (let stored of [null, grantOf()]) {
        if (stored) putOwn(ws, stored);
        for (let level of ["metadata", "off"] as const) {
          ws.config.adminWorkspaceAccess = level;
          expect((await refusalOf(client.grantAdminAccess())).code)
              .toBe(ADMIN_ACCESS_ERROR_CODES.contentOff);
        }
        // The admins chose content, and the environment's cap is below it.
        ws.config.adminWorkspaceAccess = "content";
        setEnv(ws, { ADMIN_WORKSPACE_ACCESS_MAX: undefined });
        expect((await refusalOf(client.grantAdminAccess())).code)
            .toBe(ADMIN_ACCESS_ERROR_CODES.contentOff);

        expect(ownGrant(ws)).toStrictEqual(stored);
        expect(await client.getAdminGrant()).toStrictEqual(stored);
        setEnv(ws);
      }
    });
  }));
});

describe("ending a grant", () => {
  it("ends it now, naming the owner", () => withWorkspace(async ws => {
    await asOwner(ws, async client => {
      let grant = await client.grantAdminAccess();

      let before = Date.now();
      await client.revokeAdminAccess();
      let after = Date.now();

      let ended = ownGrant(ws)!;
      expect(ended).toStrictEqual({
        ...grant, revokedAt: expect.any(Date), revokedBy: { id: OWNER.id, name: OWNER.name },
      });
      expect(ended.revokedAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(ended.revokedAt!.getTime()).toBeLessThanOrEqual(after);
      expect(ws.impl.liveAdminGrants()).toStrictEqual([]);
      expect(await client.getAdminGrant()).toStrictEqual(ended);
    });
  }));

  it("changes nothing the second time", () => withWorkspace(async ws => {
    await asOwner(ws, async client => {
      await client.grantAdminAccess();
      await client.revokeAdminAccess();
      let ended = ownGrant(ws);

      await scheduler.wait(5);
      await client.revokeAdminAccess();
      expect(ownGrant(ws)).toStrictEqual(ended);
    });
  }));

  it("leaves an expired grant as it is", () => withWorkspace(async ws => {
    let expired = putOwn(ws, grantOf({ expiresAt: new Date(Date.now() - 1) }));
    await asOwner(ws, client => client.revokeAdminAccess());
    expect(ownGrant(ws)).toStrictEqual(expired);
  }));

  it("changes nothing when no grant was given", () => withWorkspace(async ws => {
    await asOwner(ws, client => client.revokeAdminAccess());
    expect(ownGrant(ws)).toBeNull();
    // Nothing was written under its key.
    expect(ws.state.storage.kv.get(OWNER_GRANT_KEY)).toBeUndefined();
  }));

  it("works, as reading the grant does, whatever the level in force",
      () => withWorkspace(async ws => {
    let live = putOwn(ws, grantOf());
    await asOwner(ws, async client => {
      for (let level of ["metadata", "off"] as const) {
        ws.config.adminWorkspaceAccess = level;
        expect(await client.getAdminGrant()).toStrictEqual(live);
      }
      await client.revokeAdminAccess();
      expect(await client.getAdminGrant())
          .toMatchObject({ id: live.id, revokedBy: namedUser(OWNER) });
    });
    expect(ws.impl.liveAdminGrants()).toStrictEqual([]);
  }));

  it("does not stop the owner ending a grant while the deployment's settings cannot be read",
      () => withWorkspace(async ws => {
    let live = putOwn(ws, grantOf());
    ws.kvGet = async () => { throw new Error("KV is down"); };
    await asOwner(ws, client => client.revokeAdminAccess());
    expect(ownGrant(ws)).toMatchObject({ id: live.id, revokedBy: namedUser(OWNER) });
    expect(ws.impl.liveAdminGrants()).toStrictEqual([]);
  }));
});

describe("reading the grant", () => {
  it("returns an ended grant while it is kept, and deletes one that ended before the retention",
      () => withWorkspace(async ws => {
    let cutoff = Date.now() - RETENTION * DAY_MS;
    await asOwner(ws, async client => {
      let recent = putOwn(ws, grantOf(
          { grantedAt: new Date(cutoff), expiresAt: new Date(cutoff + HOUR_MS) }));
      expect(await client.getAdminGrant()).toStrictEqual(recent);
      expect(ownGrant(ws)).toStrictEqual(recent);

      for (let gone of [
        grantOf({ expiresAt: new Date(cutoff - HOUR_MS) }),
        grantOf({ revokedAt: new Date(cutoff - HOUR_MS) }),
        grantOf({ expiresAt: new Date(NaN) }),
      ]) {
        putOwn(ws, gone);
        expect(await client.getAdminGrant()).toBeNull();
        expect(ownGrant(ws)).toBeNull();
      }
    });
  }));

  it("keeps an ended grant for the retention the environment's floor gives",
      () => withWorkspace(async ws => {
    // The admins chose a day; the floor holds it at 90.
    ws.config.adminAuditRetentionDays = 1;
    let ended = putOwn(ws, grantOf({ expiresAt: new Date(Date.now() - 30 * DAY_MS) }));
    await asOwner(ws, async client => {
      expect(await client.getAdminGrant()).toStrictEqual(ended);

      setEnv(ws, { ADMIN_AUDIT_RETENTION_MIN_DAYS: "7" });
      expect(await client.getAdminGrant()).toBeNull();
    });
    expect(ownGrant(ws)).toBeNull();
  }));
});

describe("what the grant methods leave alone", () => {
  it("write no admin audit record, and nothing else the workspace stores",
      () => withWorkspace(async ws => {
    putOwn(ws, grantOf({ expiresAt: new Date(Date.now() - 2 * RETENTION * DAY_MS) }));
    await asOwner(ws, async client => {
      let audit = await auditRecords();
      let stored = storedBesidesGrants(ws);
      let metadata = await client.getMetadata();
      // What a session subscribed to the workspace's metadata and actions is delivered.
      let delivered: unknown[] = [];
      using onMetadata = new NativeRpcStub((update: unknown) => { delivered.push(update); });
      using onAction = new NativeRpcStub({
        ready: async () => {}, onRpcBroken: () => {},
        entry: async (entry: unknown) => { delivered.push(entry); },
      } as any);
      let subscriptions = [
        await client.subscribeToMetadata(onMetadata as any),
        await client.subscribeToActions(onAction as any),
      ];
      await scheduler.wait(50);
      expect(delivered).toStrictEqual([metadata]);

      expect(await client.getAdminGrant()).toBeNull();
      let grant = await client.grantAdminAccess();
      await client.grantAdminAccess();
      expect(await client.getAdminGrant()).toMatchObject({ id: grant.id });
      await client.revokeAdminAccess();
      await client.revokeAdminAccess();
      ws.config.adminWorkspaceAccess = "metadata";
      expect((await refusalOf(client.grantAdminAccess())).code)
          .toBe(ADMIN_ACCESS_ERROR_CODES.contentOff);

      expect(await auditRecords()).toStrictEqual(audit);
      expect(storedBesidesGrants(ws)).toStrictEqual(stored);
      expect(await client.getMetadata()).toStrictEqual(metadata);
      expect((await client.listActions({ filter: "all" })).entries).toStrictEqual([]);
      // Long enough for a delivery to have arrived, had one been made.
      await scheduler.wait(50);
      expect(delivered).toStrictEqual([metadata]);
      for (let subscription of subscriptions) {
        (subscription as unknown as Disposable)[Symbol.dispose]();
      }
    });
  }));

  it("never read or change a grant a second admin's approval gave", () => withWorkspace(async ws => {
    let live = putApproval(ws, approvalGrantOf());
    let longEnded = putApproval(ws, approvalGrantOf({
      revokedAt: new Date(Date.now() - 2 * RETENTION * DAY_MS), revokedBy: ADMIN,
    }));
    // One that ran out an hour ago, which nothing recorded.
    let ranOut = putApproval(ws, approvalGrantOf({ expiresAt: new Date(Date.now() - HOUR_MS) }));
    let kept = () =>
        [rawApproval(ws, live.id), rawApproval(ws, longEnded.id), rawApproval(ws, ranOut.id)];
    let before = kept();
    expect(before).toStrictEqual(
        [{ ...live, id: null }, { ...longEnded, id: null }, { ...ranOut, id: null }]);

    await asOwner(ws, async client => {
      let audit = await auditRecords();
      // The owner has no grant, whatever the admins hold: there is nothing to read or to end.
      expect(await client.getAdminGrant()).toBeNull();
      await client.revokeAdminAccess();
      expect(kept()).toStrictEqual(before);
      expect(ownGrant(ws)).toBeNull();

      // A fresh grant, not the approval's renewed.
      let own = await client.grantAdminAccess();
      expect(own).toMatchObject({ source: "owner", grantedBy: namedUser(OWNER) });
      expect([live.id, longEnded.id, ranOut.id]).not.toContain(own.id);
      expect(kept()).toStrictEqual(before);

      expect(await client.getAdminGrant()).toStrictEqual(own);
      expect((await client.grantAdminAccess()).id).toBe(own.id);
      expect(kept()).toStrictEqual(before);

      await client.revokeAdminAccess();
      expect(await client.getAdminGrant()).toMatchObject({ id: own.id, revokedBy: namedUser(OWNER) });
      // With the owner's ended, a second end still leaves the approval's live.
      await client.revokeAdminAccess();
      expect(kept()).toStrictEqual(before);

      expect(await auditRecords()).toStrictEqual(audit);
    });

    expect(ws.impl.liveAdminGrants()).toStrictEqual([live]);
    expect(approvalGrants(ws)).toHaveLength(3);
  }));

  it("are the only ones to delete the owner's long-ended grant: an approval's pruning leaves it",
      () => withWorkspace(async ws => {
    let ended = new Date(Date.now() - 2 * RETENTION * DAY_MS);
    let approval = putApproval(ws, approvalGrantOf({ revokedAt: ended, revokedBy: ADMIN }));
    let live = putApproval(ws, approvalGrantOf());
    let own = putOwn(ws, grantOf({ revokedAt: ended, revokedBy: namedUser(OWNER) }));

    ws.impl.pruneAdminGrants(RETENTION);
    expect(rawApproval(ws, approval.id)).toBeUndefined();
    expect(approvalGrants(ws)).toStrictEqual([live]);
    expect(ownGrant(ws)).toStrictEqual(own);
  }));
});

describe("a workspace that is deleted", () => {
  it("stores nothing for a call that was reading the deployment's settings",
      () => withWorkspace(async ws => {
    let live = putOwn(ws, grantOf());
    await asOwner(ws, async client => {
      // Each call is held at its read of the settings, then finds the workspace deleted.
      let config = held<string | null>();
      ws.kvGet = () => config.promise;
      // An end reads no settings, so it is not among them.
      let calls = [client.grantAdminAccess(), client.getAdminGrant()]
          .map(call => call.then(value => ({ value }), error => ({ error })));
      await settle();

      ws.impl.beginDeletion(new Set());
      config.release(JSON.stringify(ws.config));
      let [granted, read] = await Promise.all(calls);

      expect(granted).toStrictEqual({ error: new Error(DELETED) });
      expect(read).toStrictEqual({ value: null });
      expect(ownGrant(ws)).toStrictEqual(live);
    });
  }));

  it("stores nothing for a call that was reading the owner's profile",
      () => withWorkspace(async ws => {
    let live = putOwn(ws, grantOf());
    let profile = held<AiChatAuthorInfo>();
    ws.whoami = () => profile.promise;
    await asOwner(ws, async client => {
      let calls = [client.grantAdminAccess(), client.revokeAdminAccess()]
          .map(call => call.then(value => ({ value }), error => ({ error })));
      await settle();

      ws.impl.beginDeletion(new Set());
      profile.release(OWNER);
      let [granted, revoked] = await Promise.all(calls);

      expect(granted).toStrictEqual({ error: new Error(DELETED) });
      expect(revoked).toStrictEqual({ value: undefined });
      expect(ownGrant(ws)).toStrictEqual(live);
    });
  }));

  it("does not change hands while its owner's deletion is under way", () => withWorkspace(async ws => {
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    // As deleteSelf() holds it while it disables hooks.
    ws.impl.deletionsInProgress++;
    expect(await ws.impl.completeTransfer(BOB.id)).toBe(false);
    expect(ws.impl.storage.ownerId.get()).toBe(OWNER_USER_ID);

    // A deletion that failed leaves the workspace free to change hands.
    ws.impl.deletionsInProgress--;
    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
    expect(ws.impl.storage.ownerId.get()).toBe(userIdOf(BOB.id));
  }));

  it("does not change hands while a gadget's removal waits on its hooks", () => withWorkspace(async ws => {
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    // A gadget of the owner's with a hook, whose deletion at its gatekeeper is still out.
    let gadget = { id: 5, type: "gadget", bindings: {} };
    ws.impl.storage.gadgets.put(gadget);
    ws.impl.storage.boundHooks.put({
      id: 0, actionId: 0, gatekeeperId: 1, gadgetId: gadget.id, controller: {}, callback: {},
      description: { title: "On push", description: "On push" }, enabled: true,
    });
    let deleted = Promise.withResolvers<void>();
    vi.spyOn(ws.impl, "deleteHook").mockReturnValue(deleted.promise);
    let removal = ws.impl.removeWorkpiece(gadget.id);

    expect(await ws.impl.completeTransfer(BOB.id)).toBe(false);
    expect(ws.impl.storage.ownerId.get()).toBe(OWNER_USER_ID);

    // The removal done, the workspace is free to change hands.
    deleted.resolve();
    await removal;
    expect(ws.impl.storage.gadgets.get(gadget.id)).toBeUndefined();
    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
  }));

  it("does not change hands while a chat's deletion waits on its agent", () => withWorkspace(async ws => {
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    let idle = Promise.withResolvers<void>();
    vi.spyOn(ws.impl, "cancelAgent").mockImplementation(() => {});
    vi.spyOn(ws.impl, "waitForAgentIdle").mockReturnValue(idle.promise);
    await asOwner(ws, async client => {
      let deletion = client.deleteChat(1).then(() => undefined, (err: unknown) => err);
      await vi.waitFor(() => expect(ws.impl.waitForAgentIdle).toHaveBeenCalled());

      expect(await ws.impl.completeTransfer(BOB.id)).toBe(false);
      expect(ws.impl.storage.ownerId.get()).toBe(OWNER_USER_ID);

      // Over, whatever came of it, the workspace is free to change hands.
      idle.resolve();
      await deletion;
      expect(ws.impl.deletionsInProgress).toBe(0);
    });
    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
  }));

  it("stays its owner's, whose grants alone count, when the handoff cannot be stored",
      () => withWorkspace(async ws => {
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    // A built-in connection of the owner's, which the handoff removes.
    ws.impl.storage.gatekeepers.put({
      id: 7, resourceTitle: "Library", class: {},
      creationSpec: { type: "ambient", vendorId: "library", accountId: 3 },
    });
    // A request an agent left waiting on it, which the removal rejects.
    ws.impl.storage.actions.put({
      id: 0, gatekeeperId: 7, caller: { from: "agent", chatId: 1 }, resourceTitle: "Library",
      createdAt: new Date(), state: "pending", type: "action", action: 0,
      description: { title: "Save", description: "Save a page", implementsRevert: true,
        actionKind: { tag: "edit", label: "Edits" }, autoApprovable: true },
    });
    // What a session subscribed to the workspace's actions is told of them.
    let told: string[] = [];
    await asOwner(ws, async client => {
      using onAction = new NativeRpcStub({
        ready: async () => {}, onRpcBroken: () => {},
        entry: async (entry: { state: string }) => { told.push(entry.state); },
      } as any);
      using _subscription = await client.subscribeToActions(onAction as any);
      let resumed = vi.spyOn(ws.impl, "resumeAgentAfterDecision").mockImplementation(() => {});
      let traced = vi.spyOn(ws.impl, "traceAgentActionApproval").mockImplementation(() => {});
      let ended = vi.spyOn(ws.impl.sessionWatchers, "end");
      let sharing = await ws.impl.getSharingManager();
      // Read in the handoff's transaction, after the sharing graph has taken its new root.
      let failing = vi.spyOn(sharing, "listCollaborators").mockImplementation(() => {
        throw new Error("The write failed.");
      });

      await expect(ws.impl.completeTransfer(BOB.id)).rejects.toThrow("The write failed.");
      expect(ws.impl.storage.ownerId.get()).toBe(OWNER_USER_ID);
      expect(ws.impl.storage.pendingTransfer.get()).not.toBeNull();
      expect(sharing.getEffectiveAccess(OWNER.id)).toStrictEqual({ role: "build" });
      expect(sharing.getEffectiveAccess(BOB.id)).toBeUndefined();
      // The connection is the owner's still, with nothing of it torn down.
      expect(ws.impl.storage.gatekeepers.get(7)).toBeDefined();
      expect(ended).not.toHaveBeenCalledWith("gatekeeper:7");
      // Its request waits still, and nobody was told otherwise.
      expect(ws.impl.storage.actions.get(0).state).toBe("pending");
      await scheduler.wait(50);
      expect(told).toStrictEqual([]);
      expect(resumed).not.toHaveBeenCalled();
      expect(traced).not.toHaveBeenCalled();

      // Once the handoff is stored, it goes. Cleanup that fails then leaves the workspace its new
      // owner's all the same.
      failing.mockRestore();
      ended.mockImplementationOnce(() => { throw new Error("The cleanup failed."); });
      expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
      expect(ws.impl.storage.gatekeepers.get(7)).toBeUndefined();
      expect(ended).toHaveBeenCalledWith("gatekeeper:7");
      expect(ws.impl.ownerId).toBe(userIdOf(BOB.id));
      await scheduler.wait(50);
      expect(told).toStrictEqual(["rejected"]);
      expect(resumed).toHaveBeenCalledWith(1, 0);
      // Until the restart that follows, no connection is published: the sessions opened under the
      // previous owner are still live.
      await expect(ws.impl.addGatekeeperRecord({}, { type: "admin" }))
          .rejects.toThrow("has just changed owner and is restarting");
      expect([...ws.impl.storage.gatekeepers.list()]).toStrictEqual([]);
    });
  }));

  it("deletes no chat for a build session admitted before the workspace changed hands",
      () => withWorkspace(async ws => {
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    let cancelled = vi.spyOn(ws.impl, "cancelAgent");
    await asOwner(ws, async client => {
      expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
      // The previous owner's session is live until the restart, and acts for no one.
      await expect(client.deleteChat(1)).rejects.toThrow("has just changed owner and is restarting");
    });
    expect(cancelled).not.toHaveBeenCalled();
    expect(ws.impl.deletionsInProgress).toBe(0);
  }));

  it("admits nobody whom the workspace changed hands under while their first open waited",
      () => withWorkspace(async ws => {
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    // Never opened yet, as its owner's account says it is theirs: the first open sets it up and
    // then waits for the built-in connections.
    let users = ws.impl.users;
    ws.impl.ownerId = undefined;
    ws.impl.users = {
      idFromString: (id: string) => users.idFromString(id), idFromName: (name: string) => users.idFromName(name),
      get: () => ({ getWorkspace: async () => ({}), whoami: async () => OWNER }),
    };
    let capsules = Promise.withResolvers<void>();
    let waiting = vi.spyOn(ws.impl, "ensureAmbientCapsules").mockReturnValue(capsules.promise);
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    let opening = ws.instance.open(OWNER_USER_ID, OWNER.id, notifyClosed)
        .then(() => "opened", (err: unknown) => err);
    await vi.waitFor(() => expect(waiting).toHaveBeenCalled());

    // Meanwhile it is handed to someone else, its first owner left out.
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);

    capsules.resolve();
    expect(await opening).toStrictEqual(
        new Error("This workspace has just changed owner and is restarting. Try again in a moment."));
  }));

  it("takes a transfer held for whoever opens the workspace only where writes are on where they opened it from",
      () => withWorkspace(async ws => {
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: true,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    vi.spyOn(ws.impl, "ensureObserver").mockResolvedValue(undefined);
    let open = (writesOn?: boolean) => {
      let notifyClosed = new NativeRpcStub<() => void>(() => {});
      return ws.instance.open(userIdOf(BOB.id), BOB.id, notifyClosed, undefined, undefined, undefined, writesOn)
          .then(() => "opened", (err: unknown) => err);
    };

    // From a Worker with writes off, or one that predates the switch, it stays held: they have
    // the access the workspace's sharing gives them, which is none.
    for (let writesOn of [false, undefined]) {
      expect(getOpenWorkspaceErrorCode(await open(writesOn))).toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied);
      expect(ws.impl.storage.ownerId.get()).toBe(OWNER_USER_ID);
    }
    expect(await open(true)).toBe("opened");
    expect(ws.impl.storage.ownerId.get()).toBe(userIdOf(BOB.id));
  }));

  it("opens no gadget for a session admitted before the workspace changed hands",
      () => withWorkspace(async ws => {
    let authorized = vi.spyOn(ws.impl, "authorizeGadget");
    await asCollaborator(ws, "use", async client => {
      // As a handoff counts itself: until the restart that follows ends it, the session gets none.
      ws.impl.handoffs++;
      await expect(client.getGadget(1)).rejects.toThrow("has just changed owner and is restarting");
    });
    expect(authorized).not.toHaveBeenCalled();
    // One admitted since is asked about as any is.
    await asCollaborator(ws, "use", async client => {
      await expect(client.getGadget(1)).rejects.toThrow("No such gadget");
    });
  }));

  it("publishes no connection that was being described as the workspace changed hands",
      () => withWorkspace(async ws => {
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    let described = Promise.withResolvers<{ title: string }>();
    vi.spyOn(ws.impl, "getGatekeeperFacet").mockResolvedValue({ describe: () => described.promise });
    let minting = ws.impl.addGatekeeperRecord({}, { type: "admin" });
    // Its outcome is read below.
    minting.catch(() => {});
    await Promise.resolve();

    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
    described.resolve({ title: "Admin" });
    await expect(minting).rejects.toThrow("has just changed owner and is restarting");
    expect([...ws.impl.storage.gatekeepers.list()]).toStrictEqual([]);
  }));

  it("refuses an approval claimed before the one it holds a transfer from",
      () => withWorkspace(async ws => {
    setEnv(ws, { ADMINS: ["ada", "grace"], SUPER_ADMINS: ["ada"], ADMIN_WORKSPACE_WRITES: "on" });
    let later = {
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: false,
      approvedAt: new Date("2026-10-21T10:05:00Z"), expiresAt: new Date(Date.now() + 3600_000),
    };
    ws.impl.storage.pendingTransfer.put(later);
    // Claimed first, and only now reaching the workspace.
    let refusal = await ws.instance.transferOwnership({
      requestId: crypto.randomUUID(), requestedBy: "grace", reason: "Its owner moved teams",
      workspaceOwner: OWNER.id, admin: "ada", sessionId: "s1", via: "api",
      transfer: { newOwner: "carol@example.test", keepPreviousOwner: true },
      approvedAt: new Date("2026-10-21T10:00:00Z"),
    }).then(() => undefined, (err: unknown) => err);

    expect(getAdminGrantErrorCode(refusal)).toBe(ADMIN_GRANT_ERROR_CODES.requestNotPending);
    expect(ws.impl.storage.pendingTransfer.get()).toStrictEqual(later);
  }));

  it("refuses an approval replaced while its new owner was being verified",
      () => withWorkspace(async ws => {
    setEnv(ws, { ADMINS: ["ada", "grace"], SUPER_ADMINS: ["ada"], ADMIN_WORKSPACE_WRITES: "on" });
    let later = {
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: false,
      approvedAt: new Date("2026-10-21T10:05:00Z"), expiresAt: new Date(Date.now() + 3600_000),
    };
    // Both accounts answer for themselves; the new owner's is one that exists.
    let users = ws.impl.users;
    ws.impl.users = {
      idFromName: (name: string) => users.idFromName(name),
      get: () => ({ whoami: async () => OWNER, whoamiIfExists: async () => ({ type: "user", id: "carol@example.test", name: "Carol" }) }),
    };
    vi.spyOn(ws.impl, "ownerUserDo").mockReturnValue({ whoami: async () => OWNER });
    // A later approval lands while this one's new owner is verified, which then fails.
    vi.spyOn(ws.impl, "authorizeCollaborator").mockImplementation(async () => {
      ws.impl.storage.pendingTransfer.put(later);
      throw new Error("Could not be verified.");
    });
    let refusal = await ws.instance.transferOwnership({
      requestId: crypto.randomUUID(), requestedBy: "grace", reason: "Its owner moved teams",
      workspaceOwner: OWNER.id, admin: "ada", sessionId: "s1", via: "api",
      transfer: { newOwner: "carol@example.test", keepPreviousOwner: true },
      approvedAt: new Date("2026-10-21T10:00:00Z"),
    }).then(() => undefined, (err: unknown) => err);

    expect(getAdminGrantErrorCode(refusal)).toBe(ADMIN_GRANT_ERROR_CODES.requestNotPending);
    expect(ws.impl.storage.pendingTransfer.get()).toStrictEqual(later);
  }));

  it("answers an approval as completed only where its own transfer was carried out",
      () => withWorkspace(async ws => {
    setEnv(ws, { ADMINS: ["ada", "grace"], SUPER_ADMINS: ["ada"], ADMIN_WORKSPACE_WRITES: "on" });
    let carol = { type: "user", id: "carol@example.test", name: "Carol" };
    let users = ws.impl.users;
    ws.impl.users = {
      idFromName: (name: string) => users.idFromName(name),
      get: () => ({ whoami: async () => OWNER, whoamiIfExists: async () => carol }),
    };
    vi.spyOn(ws.impl, "ownerUserDo").mockReturnValue({ whoami: async () => OWNER });
    // While this one's new owner is verified, a later approval for them on other terms replaces
    // it and is the one carried out.
    vi.spyOn(ws.impl, "authorizeCollaborator").mockImplementation(async () => {
      ws.impl.storage.pendingTransfer.put(null);
      ws.impl.ownerId = userIdOf(carol.id);
      ws.impl.completedTransferId = "the later approval";
      return { role: "build" };
    });
    let refusal = await ws.instance.transferOwnership({
      requestId: crypto.randomUUID(), requestedBy: "grace", reason: "Its owner moved teams",
      workspaceOwner: OWNER.id, admin: "ada", sessionId: "s1", via: "api",
      transfer: { newOwner: carol.id, keepPreviousOwner: true },
      approvedAt: new Date("2026-10-21T10:00:00Z"),
    }).then(() => undefined, (err: unknown) => err);

    expect(getAdminGrantErrorCode(refusal)).toBe(ADMIN_GRANT_ERROR_CODES.requestNotPending);
  }));

  it("holds nothing open for a feedback report store that does not answer", () => withWorkspace(async ws => {
    vi.useFakeTimers();
    try {
      let noted = vi.fn(() => new Promise<void>(() => {}));
      ws.impl.feedbackReports = { getByName: () => ({ noteGrant: noted }) };
      // Nothing owed: nothing is waited for. Nor is another grant's link, which never lands here,
      // waited for by the ends owed below.
      ws.impl.linkGrant("another grant", new Promise<void>(() => {}));
      await ws.impl.deliverGrantEnd();

      let grant = grantOf({ reportId: "report-1", revokedAt: new Date() });
      ws.impl.storage.owedGrantEnds.put({ id: grant.id, owner: OWNER.id, grant });
      let pass = ws.impl.deliverGrantEnd().then(() => undefined, (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pass).toStrictEqual(new Error("Feedback report update timed out."));
      // Owed still, for the next pass, which waits on the call still out rather than make another.
      expect(ws.impl.storage.owedGrantEnds.get(grant.id)).toBeDefined();
      let next = ws.impl.deliverGrantEnd().then(() => undefined, (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await next).toStrictEqual(new Error("Feedback report update timed out."));
      expect(noted).toHaveBeenCalledTimes(1);

      // Another grant's end, owed since, is told with that call still out, which is not made again.
      let other = grantOf({ reportId: "report-2", revokedAt: new Date() });
      ws.impl.storage.owedGrantEnds.put({ id: other.id, owner: OWNER.id, grant: other });
      noted.mockImplementationOnce(async () => {});
      let third = ws.impl.deliverGrantEnd().then(() => undefined, (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await third).toStrictEqual(new Error("Feedback report update timed out."));
      expect(noted).toHaveBeenCalledTimes(2);
      expect(ws.impl.storage.owedGrantEnds.get(other.id)).toBeUndefined();
      expect(ws.impl.storage.owedGrantEnds.get(grant.id)).toBeDefined();

      // Once the grant has run out it is owed no longer, with that call still out.
      await vi.advanceTimersByTimeAsync(HOUR_MS);
      await ws.impl.deliverGrantEnd();
      expect(ws.impl.storage.owedGrantEnds.get(grant.id)).toBeUndefined();
      expect(noted).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  }));

  it("frees the workspace to change hands once its deletion has ended", () => withWorkspace(async ws => {
    await asOwner(ws, client => client.deleteSelf());
    expect(ws.impl.deletionsInProgress).toBe(0);
  }));

  it("tells a feedback report the end it is owed before the record of it goes", () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    let grant = await asOwner(ws, client => client.grantAdminAccess({ reportId }));
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: true,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    // The store cannot be reached as the workspace changes hands, nor as its new owner deletes it.
    store.fail.noteGrant = 2;
    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
    await vi.waitFor(() => expect(store.calls.filter(call => call === "noteGrant")).toHaveLength(2));
    {
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using client = await ws.instance.open(userIdOf(BOB.id), BOB.id, notifyClosed);
      await client.deleteSelf();
    }
    // The workspace's content is wiped, and what the report is owed is kept with its tombstone.
    expect(ws.impl.storage.owedGrantEnds.get(grant.id)).toMatchObject({ owner: OWNER.id });
    expect(ws.impl.storage.deleting.get()).toBe(true);
    expect(ws.impl.storage.ownerId.get()).toBeUndefined();
    expect(ws.impl.storage.ownerAdminGrant.get()).toBeNull();

    // The next pass reaches the store, and the storage goes.
    await ws.impl.deliverUserUpdates();
    expect(await store.shown(reportId)).toStrictEqual({
      id: grant.id, scope: "workspace", expiresAt: grant.expiresAt, endedAt: expect.any(Date),
    });
    expect([...ws.state.storage.kv.list()]).toStrictEqual([]);
  }));

  it("takes its grants with it", () => withWorkspace(async ws => {
    putApproval(ws, approvalGrantOf());
    await asOwner(ws, async client => {
      await client.grantAdminAccess();
      expect(ownGrant(ws)).not.toBeNull();
      expect(approvalGrants(ws)).toHaveLength(1);

      await client.deleteSelf();
      expect([...ws.state.storage.kv.list()]).toStrictEqual([]);
      expect(await client.getAdminGrant()).toBeNull();
      expect([...ws.state.storage.kv.list()]).toStrictEqual([]);
    });
  }));
});

// A fresh feedback report store of the real class, which the workspace reaches in place of the
// deployment's. `calls` names each call the workspace makes to it; `fail.noteGrant` is how many
// of the next noteGrant() calls reject without reaching it, and `fail.noteGrantAnswer` how many
// reach it and then reject, as a call whose answer was lost does.
function reportStore(ws: Workspace) {
  let stub = env.TEST_FEEDBACK_REPORTS.getByName(crypto.randomUUID());
  let calls: string[] = [];
  let fail = { noteGrant: 0, noteGrantAnswer: 0 };
  ws.impl.feedbackReports = { getByName: () => ({
    checkGrantLink: (...args: Parameters<FeedbackReportsDurableObject["checkGrantLink"]>) => {
      calls.push("checkGrantLink");
      return stub.checkGrantLink(...args);
    },
    noteGrant: async (...args: Parameters<FeedbackReportsDurableObject["noteGrant"]>) => {
      calls.push("noteGrant");
      if (fail.noteGrant-- > 0) throw new Error("The feedback report store is unreachable.");
      await stub.noteGrant(...args);
      if (fail.noteGrantAnswer-- > 0) throw new Error("The feedback report store's answer was lost.");
    },
  }) };
  return {
    stub, calls, fail,
    // Files a report about the workspace (or about `workspaceId`) for `reporter`.
    file: async (reporter: AiChatAuthorInfo = OWNER, workspaceId: string = ws.id) =>
        (await stub.submit(reporter, {
          text: "The chart is blank.", context: { workspaceId },
        }, reporter === OWNER)).id,
    // The grant a report shows, as admins and as its reporter read it.
    shown: async (reportId: string, reporter: AiChatAuthorInfo = OWNER) => {
      let grant = (await stub.get(reportId)).grant;
      expect((await stub.getOwn(reporter.id, reportId)).grant).toStrictEqual(grant);
      return grant;
    },
    grantRows: () => runInDurableObject(stub, (_reports, state) =>
        state.storage.sql.exec("SELECT id FROM grants").toArray().length),
  };
}

// The code of the feedback report refusal a call rejects with.
async function reportRefusalOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (err) {
    return getFeedbackReportErrorCode(err);
  }
  throw new Error("Expected a refusal.");
}

describe("a grant given with a feedback report", () => {
  it("is shown by the report, through its renewal and its end", () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    await asOwner(ws, async client => {
      let audit = await auditRecords();
      let grant = await client.grantAdminAccess({ reportId });
      expect(grant).toMatchObject({ source: "owner", scope: "workspace", reportId });
      expect(ownGrant(ws)).toStrictEqual(grant);
      expect(await store.shown(reportId))
          .toStrictEqual({ id: grant.id, scope: "workspace", expiresAt: grant.expiresAt });

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + HOUR_MS });
      let renewed = await client.grantAdminAccess();
      expect(renewed).toStrictEqual({ ...grant, expiresAt: renewed.expiresAt });
      expect(renewed.expiresAt.getTime()).toBeGreaterThan(grant.expiresAt.getTime());
      expect(await store.shown(reportId))
          .toStrictEqual({ id: grant.id, scope: "workspace", expiresAt: renewed.expiresAt });

      await client.revokeAdminAccess();
      let ended = ownGrant(ws)!;
      expect(await store.shown(reportId)).toStrictEqual({
        id: grant.id, scope: "workspace", expiresAt: renewed.expiresAt, endedAt: ended.revokedAt,
      });
      expect(await auditRecords()).toStrictEqual(audit);
    });
  }));

  it("is told, under the owner who gave it, of the end a transfer of the workspace gave it",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    let grant = await asOwner(ws, client => client.grantAdminAccess({ reportId }));
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: true,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    // The handoff's own word of the end is lost.
    store.fail.noteGrant = 1;
    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
    await vi.waitFor(() => expect(store.calls.filter(call => call === "noteGrant")).toHaveLength(2));
    expect(await store.shown(reportId))
        .toStrictEqual({ id: grant.id, scope: "workspace", expiresAt: grant.expiresAt });

    // It is still owed, and the alarm is set to tell it again.
    expect(ws.impl.storage.owedGrantEnds.get(grant.id)).toMatchObject({ owner: OWNER.id });
    expect(await ws.state.storage.getAlarm()).not.toBeNull();
    store.fail.noteGrant = 1;
    await expect(ws.impl.deliverGrantEnd()).rejects.toThrow();
    expect(ws.impl.storage.owedGrantEnds.get(grant.id)).toMatchObject({ owner: OWNER.id });

    // A grant its new owner gives meanwhile leaves the end of the earlier one owed.
    {
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using client = await ws.instance.open(userIdOf(BOB.id), BOB.id, notifyClosed);
      store.fail.noteGrant = 1;
      expect((await client.grantAdminAccess()).id).not.toBe(grant.id);
    }
    expect(ws.impl.storage.owedGrantEnds.get(grant.id)).toMatchObject({ owner: OWNER.id });

    // The alarm's next try reaches the store, which hears it under the owner it knows the grant by.
    await ws.impl.runAlarmTasks();
    expect(await store.shown(reportId)).toStrictEqual({
      id: grant.id, scope: "workspace", expiresAt: grant.expiresAt, endedAt: expect.any(Date),
    });
    expect([...ws.impl.storage.owedGrantEnds.list()]).toStrictEqual([]);
    let told = store.calls.length;
    await ws.impl.deliverGrantEnd();
    expect(store.calls).toHaveLength(told);
  }));

  it("is told of the end a transfer gave its grant only once a link still on its way has landed",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    let grant = await asOwner(ws, client => client.grantAdminAccess({ reportId }));
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: true,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    let link = Promise.withResolvers<void>();
    ws.impl.linkGrant(grant.id, link.promise);
    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(store.calls.filter(call => call === "noteGrant")).toHaveLength(1);

    link.resolve();
    await vi.waitFor(() => expect(store.calls.filter(call => call === "noteGrant")).toHaveLength(2));
  }));

  it("is owed the end of each grant a transfer ended, a later transfer's beside an earlier one's",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let first = grantOf({ reportId: crypto.randomUUID(), revokedAt: new Date() });
    let second = grantOf({ reportId: crypto.randomUUID(), revokedAt: new Date() });
    ws.impl.storage.owedGrantEnds.put({ id: first.id, owner: OWNER.id, grant: first });
    ws.impl.storage.owedGrantEnds.put({ id: second.id, owner: BOB.id, grant: second });

    await ws.impl.deliverGrantEnd();
    expect(store.calls).toStrictEqual(["noteGrant", "noteGrant"]);
    expect([...ws.impl.storage.owedGrantEnds.list()]).toStrictEqual([]);
  }));

  it("is owed, under the owner who gave it, an end that owner gave before the workspace changed hands",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    let grant = await asOwner(ws, client => client.grantAdminAccess({ reportId }));
    // The owner ends it while the store cannot be reached, so the report still shows it live.
    store.fail.noteGrant = 1;
    await asOwner(ws, client => client.revokeAdminAccess());
    let revokedAt = ownGrant(ws)!.revokedAt;
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: true,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
    await vi.waitFor(async () => expect(await store.shown(reportId)).toStrictEqual({
      id: grant.id, scope: "workspace", expiresAt: grant.expiresAt, endedAt: revokedAt,
    }));
    expect([...ws.impl.storage.owedGrantEnds.list()]).toStrictEqual([]);
  }));

  it("is still told under the owner who gave the grant after the workspace changes hands a second time",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    let grant = await asOwner(ws, client => client.grantAdminAccess({ reportId }));
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    let carol: AiChatAuthorInfo = { type: "user", id: "carol@example.test", name: "Carol" };
    ws.accounts.set(carol.id, carol);
    let handOff = async (from: AiChatAuthorInfo, to: AiChatAuthorInfo) => {
      ws.impl.storage.pendingTransfer.put({
        requestId: crypto.randomUUID(), from, to, keepPreviousOwner: true,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      // The store cannot be reached as it changes hands.
      store.fail.noteGrant = 1;
      let told = store.calls.filter(call => call === "noteGrant").length;
      expect(await ws.impl.completeTransfer(to.id)).toBe(true);
      await vi.waitFor(() =>
          expect(store.calls.filter(call => call === "noteGrant")).toHaveLength(told + 1));
    };
    await handOff(OWNER, BOB);
    // No grant is given in between: the workspace's last is still the one its first owner gave.
    await handOff(BOB, carol);
    expect(ws.impl.storage.owedGrantEnds.get(grant.id)).toMatchObject({ owner: OWNER.id });

    await ws.impl.deliverGrantEnd();
    expect(await store.shown(reportId)).toStrictEqual({
      id: grant.id, scope: "workspace", expiresAt: grant.expiresAt, endedAt: expect.any(Date),
    });
  }));

  it("is owed the end a transfer gave its grant only until the grant runs out",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    let grant = await asOwner(ws, client => client.grantAdminAccess({ reportId }));
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "on" });
    ws.impl.storage.pendingTransfer.put({
      requestId: crypto.randomUUID(), from: OWNER, to: BOB, keepPreviousOwner: true,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    store.fail.noteGrant = 1;
    expect(await ws.impl.completeTransfer(BOB.id)).toBe(true);
    await vi.waitFor(() => expect(store.calls.filter(call => call === "noteGrant")).toHaveLength(2));
    // The pass the handoff began has failed by now: a call made during it would wait on it.
    await scheduler.wait(10);

    // The store's copy has run out as the grant has, so there is nothing left to tell it.
    vi.useFakeTimers({ toFake: ["Date"], now: grant.expiresAt.getTime() + 1 });
    let told = store.calls.length;
    await ws.impl.deliverGrantEnd();
    expect(store.calls).toHaveLength(told);
    expect([...ws.impl.storage.owedGrantEnds.list()]).toStrictEqual([]);
  }));

  it("renews the live grant for a second report, which then shows it too, and keeps it as the last",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let first = await store.file();
    let second = await store.file();
    await asOwner(ws, async client => {
      let grant = await client.grantAdminAccess({ reportId: first });
      let renewed = await client.grantAdminAccess({ reportId: second });
      expect(renewed).toMatchObject({ id: grant.id, reportId: second });
      expect(ownGrant(ws)).toStrictEqual(renewed);
      for (let reportId of [first, second]) {
        expect(await store.shown(reportId))
            .toStrictEqual({ id: grant.id, scope: "workspace", expiresAt: renewed.expiresAt });
      }
      expect(await store.grantRows()).toBe(1);
      // A report that shows the live grant renews it again.
      expect(await client.grantAdminAccess({ reportId: first })).toMatchObject({ id: grant.id, reportId: first });

      // Ending it from either report ends it on both.
      await client.revokeAdminAccess();
      for (let reportId of [first, second]) {
        expect(await store.shown(reportId)).toMatchObject({ endedAt: ownGrant(ws)!.revokedAt });
      }
    });
  }));

  it("refuses a report that cannot show the grant, and gives or renews none", () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let bobs = await store.file(BOB);
    let elsewhere = await store.file(OWNER, "another-workspace");
    let linked = await store.file();
    await asOwner(ws, async client => {
      let live = await client.grantAdminAccess({ reportId: linked });
      for (let reportId of [bobs, elsewhere, "no-such-report"]) {
        expect(await reportRefusalOf(client.grantAdminAccess({ reportId })))
            .toBe(FEEDBACK_REPORT_ERROR_CODES.notFound);
      }
      expect(ownGrant(ws)).toStrictEqual(live);
      expect(await store.shown(bobs, BOB)).toBeUndefined();
      expect(await store.shown(elsewhere)).toBeUndefined();
      expect(await store.shown(linked)).toMatchObject({ id: live.id });
      // Each refusal came from the question asked before anything was stored.
      expect(store.calls.slice(2)).toStrictEqual(Array(3).fill("checkGrantLink"));
    });
  }));

  it("refuses a report that shows another live grant", () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    // The report shows a live grant of this workspace's that the workspace no longer holds.
    await store.stub.noteGrant(OWNER.id, {
      id: "an-older-grant", scope: "workspace", workspaceId: ws.id,
      expiresAt: new Date(Date.now() + HOUR_MS),
    }, reportId);
    await asOwner(ws, async client => {
      expect(await reportRefusalOf(client.grantAdminAccess({ reportId })))
          .toBe(FEEDBACK_REPORT_ERROR_CODES.notFound);
      expect(ownGrant(ws)).toBeNull();
    });
  }));

  it("does not ask the store while the level in force is below content",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    ws.config.adminWorkspaceAccess = "metadata";
    await asOwner(ws, async client => {
      expect((await refusalOf(client.grantAdminAccess({ reportId }))).code)
          .toBe(ADMIN_ACCESS_ERROR_CODES.contentOff);
    });
    expect(store.calls).toStrictEqual([]);
    expect(ownGrant(ws)).toBeNull();
  }));

  it("is given by a collaborator who builds with a report of their own, which shows it to its end",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let bobs = await store.file(BOB);
    let owners = await store.file();
    await asCollaborator(ws, "build", async client => {
      let grant = await client.grantAdminAccess({ reportId: bobs });
      expect(grant).toMatchObject({
        source: "owner", scope: "workspace", reportId: bobs,
        grantedBy: { id: BOB.id, name: BOB.name },
      });
      expect(await store.shown(bobs, BOB))
          .toStrictEqual({ id: grant.id, scope: "workspace", expiresAt: grant.expiresAt });
      // A report is linked by its own reporter alone.
      expect(await reportRefusalOf(client.grantAdminAccess({ reportId: owners })))
          .toBe(FEEDBACK_REPORT_ERROR_CODES.notFound);
      expect(await store.shown(owners)).toBeUndefined();
      expect(ownGrant(ws)).toStrictEqual(grant);
    });

    // The owner reads who gave it and ends it, which the collaborator's report then shows.
    await asOwner(ws, async client => {
      expect(await client.getAdminGrant()).toMatchObject({ grantedBy: { id: BOB.id } });
      await client.revokeAdminAccess();
    });
    let ended = ownGrant(ws)!;
    expect(ended.revokedBy).toStrictEqual({ id: OWNER.id, name: OWNER.name });
    expect(await store.shown(bobs, BOB)).toMatchObject({ endedAt: ended.revokedAt });
  }));

  it("is refused a collaborator who only uses a gadget, and one who builds where only the owner adds people",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file(BOB);
    await asCollaborator(ws, "use", async client => {
      await expect(client.grantAdminAccess({ reportId })).rejects.toThrow(USE_ONLY);
    });
    ws.impl.storage.ownerInvitesOnly.put(true);
    await asCollaborator(ws, "build", async client => {
      await expect(client.grantAdminAccess({ reportId })).rejects.toThrow(OWNER_ONLY);
    });
    expect(store.calls).toStrictEqual([]);
    expect(ownGrant(ws)).toBeNull();
  }));

  it("replaces the report's grant once that one was revoked or has expired",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    await asOwner(ws, async client => {
      let first = await client.grantAdminAccess({ reportId });
      await client.revokeAdminAccess();
      let second = await client.grantAdminAccess({ reportId });
      expect(second.id).not.toBe(first.id);
      expect(await store.shown(reportId)).toMatchObject({ id: second.id });

      // The second grant expires: aged in the workspace and in the store's copy.
      let past = new Date(Date.now() - HOUR_MS);
      putOwn(ws, { ...second, expiresAt: past });
      await runInDurableObject(store.stub, (_reports, state) => {
        state.storage.sql.exec("UPDATE grants SET expires_at = ?", past.getTime());
      });
      let third = await client.grantAdminAccess({ reportId });
      expect(await store.shown(reportId))
          .toStrictEqual({ id: third.id, scope: "workspace", expiresAt: third.expiresAt });
      expect(await store.grantRows()).toBe(1);
    });
  }));

  it("tells the reports of an ended grant's end before it is replaced", () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let shown = await store.file();
    await asOwner(ws, async client => {
      let grant = await client.grantAdminAccess({ reportId: shown });
      // The end is stored, and the report's copy misses it.
      store.fail.noteGrant = 1;
      await client.revokeAdminAccess();
      expect(await store.shown(shown)).not.toHaveProperty("endedAt");

      // A grant given with no report replaces the ended record, which only it could send.
      let fresh = await client.grantAdminAccess();
      expect(fresh.id).not.toBe(grant.id);
      expect(await store.shown(shown)).toMatchObject({ id: grant.id, endedAt: expect.any(Date) });
    });
  }));

  it("ends the grant at once when the link fails after it was stored",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    await asOwner(ws, async client => {
      store.fail.noteGrant = 1;
      await expect(client.grantAdminAccess({ reportId }))
          .rejects.toThrow("The feedback report store is unreachable.");
      // The second call tells the store of the end, which no report shows.
      expect(store.calls).toStrictEqual(["checkGrantLink", "noteGrant", "noteGrant"]);
      expect(ownGrant(ws)).toStrictEqual({
        id: expect.any(String), level: "content", source: "owner", scope: "workspace",
        grantedBy: namedUser(OWNER), reportId, grantedAt: expect.any(Date),
        expiresAt: expect.any(Date), revokedAt: expect.any(Date), revokedBy: namedUser(OWNER),
      });
      expect(ws.impl.liveAdminGrants()).toStrictEqual([]);
      expect(await store.shown(reportId)).toBeUndefined();
    });
  }));

  it("keeps a renewed grant renewed, naming its report before, when the link fails",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let first = await store.file();
    let second = await store.file();
    await asOwner(ws, async client => {
      let grant = await client.grantAdminAccess({ reportId: first });
      store.fail.noteGrant = 1;
      await expect(client.grantAdminAccess({ reportId: second }))
          .rejects.toThrow("The feedback report store is unreachable.");
      let kept = ownGrant(ws)!;
      expect(kept).toMatchObject({ id: grant.id, reportId: first });
      expect(kept.revokedAt).toBeUndefined();
      expect(kept.expiresAt.getTime()).toBeGreaterThanOrEqual(grant.expiresAt.getTime());
      expect(await store.shown(first)).toMatchObject({ id: grant.id, expiresAt: kept.expiresAt });
      expect(await store.shown(second)).toBeUndefined();
    });
  }));

  it("tells the report of the end when the link was made and its answer was lost",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    await asOwner(ws, async client => {
      store.fail.noteGrantAnswer = 1;
      await expect(client.grantAdminAccess({ reportId }))
          .rejects.toThrow("The feedback report store's answer was lost.");
      let ended = ownGrant(ws)!;
      expect(ended.revokedAt).toBeInstanceOf(Date);
      expect(ws.impl.liveAdminGrants()).toStrictEqual([]);
      expect(await store.shown(reportId)).toStrictEqual({
        id: ended.id, scope: "workspace", expiresAt: ended.expiresAt, endedAt: ended.revokedAt,
      });

      // The report shows an ended grant, so the owner's next try gives a fresh one.
      let next = await client.grantAdminAccess({ reportId });
      expect(next.id).not.toBe(ended.id);
      expect(ws.impl.liveAdminGrants()).toStrictEqual([next]);
      expect(await store.shown(reportId))
          .toStrictEqual({ id: next.id, scope: "workspace", expiresAt: next.expiresAt });
    });
  }));

  it("sends an end the report missed again when the grant is ended again",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    await asOwner(ws, async client => {
      let grant = await client.grantAdminAccess({ reportId });
      store.fail.noteGrant = 1;
      await client.revokeAdminAccess();
      let ended = ownGrant(ws)!;
      expect(ended.revokedAt).toBeInstanceOf(Date);
      expect(await store.shown(reportId))
          .toStrictEqual({ id: grant.id, scope: "workspace", expiresAt: grant.expiresAt });

      await client.revokeAdminAccess();
      expect(ownGrant(ws)).toStrictEqual(ended);
      expect(await store.shown(reportId)).toMatchObject({ endedAt: ended.revokedAt });

      // A renewal's push is best effort too.
      let next = await client.grantAdminAccess({ reportId });
      store.fail.noteGrant = 1;
      let renewed = await client.grantAdminAccess();
      expect(ws.impl.liveAdminGrants()).toStrictEqual([renewed]);
      expect(renewed.id).toBe(next.id);
    });
  }));

  it("is refused while feedback reports are off, and still tells the store of a renewal and an end",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    await asOwner(ws, async client => {
      let grant = await client.grantAdminAccess({ reportId });
      setEnv(ws, { FEEDBACK_REPORTS: "off" });
      store.calls.length = 0;

      expect(await reportRefusalOf(client.grantAdminAccess({ reportId })))
          .toBe(FEEDBACK_REPORT_ERROR_CODES.off);
      // Said first, as the account-wide grant says it, while content is off too.
      ws.config.adminWorkspaceAccess = "metadata";
      expect(await reportRefusalOf(client.grantAdminAccess({ reportId })))
          .toBe(FEEDBACK_REPORT_ERROR_CODES.off);
      ws.config.adminWorkspaceAccess = "content";
      expect(ownGrant(ws)).toStrictEqual(grant);

      // The grant names the report, and its copy takes the renewal and the end, so that the report
      // shows them once reports are back on.
      expect(await client.grantAdminAccess()).toMatchObject({ id: grant.id, reportId });
      await client.revokeAdminAccess();
      let ended = ownGrant(ws)!;
      expect(ended).toMatchObject({ id: grant.id, revokedAt: expect.any(Date) });
      expect(store.calls).toStrictEqual(["noteGrant", "noteGrant"]);
      expect(await store.shown(reportId)).toStrictEqual(
          { id: grant.id, scope: "workspace", expiresAt: ended.expiresAt, endedAt: ended.revokedAt });
    });
  }));

  it("calls the store not at all for a grant given with no report", () => withWorkspace(async ws => {
    let store = reportStore(ws);
    await asOwner(ws, async client => {
      await client.grantAdminAccess();
      await client.grantAdminAccess();
      await client.revokeAdminAccess();
      await client.revokeAdminAccess();
    });
    expect(store.calls).toStrictEqual([]);
  }));

  it("keeps one row in the store through fifty grants and ends on one report",
      () => withWorkspace(async ws => {
    let store = reportStore(ws);
    let reportId = await store.file();
    await asOwner(ws, async client => {
      for (let turn = 0; turn < 50; turn++) {
        await client.grantAdminAccess({ reportId });
        await client.revokeAdminAccess();
      }
    });
    expect(ownGrant(ws)?.revokedAt).toBeInstanceOf(Date);
    expect(await store.grantRows()).toBe(1);
  }));
});
