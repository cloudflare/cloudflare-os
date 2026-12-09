// The grant a workspace's owner gives deployment admins to read its content
// (Overseer.getAdminGrant(), grantAdminAccess() and revokeAdminAccess()): who may call them, what
// each stores and returns, that the workspace keeps one such grant and renews it in place, that
// nothing is written to the admin audit log or anywhere else in the workspace, and that they
// never read or change a grant a second admin's approval gave.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding) whose impl.env is replaced
// per test, over real sessions opened on it. The deployment-wide log is the real
// AdminAuditDurableObject the Overseer reaches through ctx.exports, read back through the
// TEST_ADMIN_AUDIT binding.

import { describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  ADMIN_ACCESS_ERROR_CODES, ADMIN_GRANT_LIFETIME_SECONDS, MAX_ADMIN_AUDIT_ARG_LENGTH,
  getAdminAccessErrorCode,
  type AdminAccessGrant, type AdminWorkspaceAccess, type AiChatAuthorInfo,
  type CollaboratorRole, type Overseer,
} from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { AdminAuditDurableObject } from "../src/admin-audit.js";
import { namedUser } from "../src/admin-access.js";
import { ADMIN_CONFIG_KEY } from "../src/storage-schema/blueprints-kv.js";
// Load the whole backend (the pool's `main`) up front, so its slow load does not count against the
// first test's timeout.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_ADMIN_AUDIT: DurableObjectNamespace<AdminAuditDurableObject>;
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
  // which it reaches only to redeem a share key.
  let authorize = vi.spyOn(ws.impl, "authorizeCollaborator")
      .mockResolvedValue(role === "use" ? { role, gadgetIds: "all" } : { role });
  let sharing = vi.spyOn(ws.impl, "getSharingManager").mockResolvedValue({});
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

describe("who may call the grant methods", () => {
  it("refuses a collaborator who builds, with the owner-only error", () => withWorkspace(async ws => {
    let live = putOwn(ws, grantOf());
    await asCollaborator(ws, "build", async client => {
      for (let call of grantCalls(client)) {
        expect(await refusalOf(call())).toStrictEqual({ code: undefined, message: OWNER_ONLY });
      }
    });
    expect(ownGrant(ws)).toStrictEqual(live);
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
