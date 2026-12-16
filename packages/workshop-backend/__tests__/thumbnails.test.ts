// End-to-end workerd tests for visual Library thumbnails (Chromium pack-first pool):
// real @cloudflare/puppeteer module boundary (zero production test seams), pack-first lane
// scale-up/downscale, infra/quota backoff without burning gadget attempts, chat-context and
// live-edit quiescence freshness, view-only/live/revocation checks, and crash-safe R2 journals.

import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PermissionEdge } from "@gadgets/workshop-shared/api";

const mockState = vi.hoisted(() => ({
  sessionsOpen: new Set<string>(),
  acquired: [] as string[],
  closed: [] as string[],
  allowAcquisitions: 3,
  maxConcurrent: 20,
  lightBytes: new Uint8Array(32),
  darkBytes: new Uint8Array(32),
  failConnect: false,
  captureCalls: 0,
  activeConnects: 0,
  peakConcurrentConnects: 0,
  connectGate: null as Promise<void> | null,
}));

vi.mock("@cloudflare/puppeteer", () => ({
  limits: vi.fn(async () => ({
    activeSessions: Array.from(mockState.sessionsOpen, id => ({ id })),
    maxConcurrentSessions: mockState.maxConcurrent,
    allowedBrowserAcquisitions: mockState.allowAcquisitions,
    timeUntilNextAllowedBrowserAcquisition: 5_000,
  })),
  acquire: vi.fn(async () => {
    const id = `sess-${mockState.acquired.length + 1}`;
    mockState.acquired.push(id);
    mockState.sessionsOpen.add(id);
    return { sessionId: id };
  }),
  sessions: vi.fn(async () =>
    Array.from(mockState.sessionsOpen, sessionId => ({ sessionId }))),
  connect: vi.fn(async () => {
    mockState.activeConnects += 1;
    if (mockState.activeConnects > mockState.peakConcurrentConnects) {
      mockState.peakConcurrentConnects = mockState.activeConnects;
    }
    if (mockState.connectGate) {
      await mockState.connectGate;
    }
    if (mockState.failConnect) {
      mockState.activeConnects = Math.max(0, mockState.activeConnects - 1);
      throw new Error("Unable to connect to browser session");
    }
    mockState.captureCalls += 1;
    let scheme: "light" | "dark" = "light";
    let reqHandler: ((req: unknown) => void) | undefined;
    let closeHandler: (() => void) | undefined;
    const mainFrame = {
      isolatedRealm: () => ({
        evaluate: vi.fn(async () => "ready"),
      }),
    };
    const fakePage = {
      on: vi.fn((event: string, cb: any) => {
        if (event === "request") reqHandler = cb;
        if (event === "close") closeHandler = cb;
      }),
      setRequestInterception: vi.fn(async () => {}),
      setViewport: vi.fn(async () => {}),
      emulateMediaType: vi.fn(async () => {}),
      emulateMediaFeatures: vi.fn(async (features: Array<{ name: string; value: string }>) => {
        const media = features.find(f => f.name === "prefers-color-scheme");
        if (media?.value === "dark") scheme = "dark";
        if (media?.value === "light") scheme = "light";
      }),
      goto: vi.fn(async (url: string) => {
        await reqHandler?.({
          url: () => url,
          isNavigationRequest: () => true,
          frame: () => mainFrame,
          respond: async () => {},
          continue: async () => {},
          abort: async () => {},
        });
      }),
      mainFrame: () => mainFrame,
      evaluate: vi.fn((fn: unknown) => {
        const src = String(fn);
        if (src.includes("__workshopExportModulePromise")) return Promise.resolve("ok");
        if (src.includes("__workshopThumbnailUnavailable")) return Promise.resolve(false);
        if (src.includes("__workshopExportReady")) return Promise.resolve(undefined);
        if (src.includes("receive")) return new Promise(() => {});
        return Promise.resolve(undefined);
      }),
      screenshot: vi.fn(async () => (scheme === "dark" ? mockState.darkBytes : mockState.lightBytes)),
      close: vi.fn(async () => { closeHandler?.(); }),
    };
    return {
      connected: true,
      on: vi.fn(),
      createBrowserContext: vi.fn(async () => ({
        newPage: vi.fn(async () => fakePage),
        close: vi.fn(async () => {}),
      })),
      disconnect: vi.fn(async () => {
        mockState.activeConnects = Math.max(0, mockState.activeConnects - 1);
      }),
      close: vi.fn(async () => {
        mockState.activeConnects = Math.max(0, mockState.activeConnects - 1);
      }),
    };
  }),
  launch: vi.fn(async () => {
    throw new Error("launch() should not be called by Chromium pooled capture");
  }),
}));

import { UserDurableObject } from "../src/user.js";
import { OverseerDurableObject } from "../src/overseer.js";
import { DEFAULT_ADMIN_CONFIG } from "../src/storage-schema/admin-settings-storage.js";
import { serializeAdminConfig } from "../src/admin-config.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations.js";
import { parseWebpDimensions } from "../src/browser-export.js";
import {
  EAGER_DEMAND_LEASE_TTL_MS,
  outputThumbnailR2Key,
  ThumbnailPoolDurableObject,
} from "../src/thumbnails.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_THUMBNAIL_POOL: DurableObjectNamespace<ThumbnailPoolDurableObject>;
    BLUEPRINT_CONTENT: R2Bucket;
  }
}

type Impl = OverseerDurableObject["impl"];
const withImpl = <T>(stub: DurableObjectStub<OverseerDurableObject>, fn: (impl: Impl) => Promise<T> | T) =>
  runInDurableObject(env.TEST_OVERSEER.get(stub.id), instance => fn(instance.impl));

// Valid 1280x800 VP8L WebP header with distinct payload tag for deterministic digest assertions.
function makeFakeWebp(tag: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(32));
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([24, 0, 0, 0], 4);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x4c], 12);
  bytes.set([12, 0, 0, 0], 16);
  bytes[20] = 0x2f;
  const w = 1279;
  const h = 799;
  bytes[21] = w & 0xff;
  bytes[22] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6);
  bytes[23] = (h >> 2) & 0xff;
  bytes[24] = (h >> 10) & 0x0f;
  bytes[25] = tag & 0xff;
  return bytes;
}

const makeFakeBrowserBinding = (): BrowserRun =>
  ({
    closeSession: async (sessionId: string) => {
      mockState.sessionsOpen.delete(sessionId);
      mockState.closed.push(sessionId);
      return { status: "closed" as const };
    },
    fetch: async () => new Response(JSON.stringify({ status: "closed" })),
  }) as unknown as BrowserRun;

const attachFakeBrowser = async (
  workspace: DurableObjectStub<OverseerDurableObject>,
  pool: DurableObjectStub<ThumbnailPoolDurableObject>,
) => {
  const browser = makeFakeBrowserBinding();
  await withImpl(workspace, impl => {
    impl.env = { ...impl.env, BROWSER: browser };
  });
  await runInDurableObject(pool, inst => {
    (inst as unknown as { env: Cloudflare.Env }).env = {
      ...(inst as unknown as { env: Cloudflare.Env }).env,
      BROWSER: browser,
    };
  });
};

const newUser = async (name: string) => {
  const id = `${name}-${crypto.randomUUID()}`;
  const user = env.TEST_USER.getByName(id);
  await runInDurableObject(user, (_instance, ctx) => {
    const storage = makeUserStorage(ctx.storage);
    storage.profile.put({ type: "user", id, name });
    storage.outputsBackfilled.put(true);
  });
  return { user, userId: user.id.toString(), profileId: id };
};

const setupWorkspace = async (ownerName = "Owner") => {
  const owner = await newUser(ownerName);
  const workspace = env.TEST_OVERSEER.getByName(crypto.randomUUID());
  const workspaceId = workspace.id.toString();
  await owner.user.newWorkspace(workspaceId, "Workspace");
  await owner.user.setWorkspaceLastActive(workspaceId, new Date(), undefined);
  await withImpl(workspace, impl => {
    impl.storage.version.put(OVERSEER_STORAGE_VERSION);
    impl.storage.ownerId.put(owner.userId);
    impl.ownerId = owner.userId;
  });
  return { owner, workspace, workspaceId };
};

const allowSnapshotSharing = (impl: Impl, allowed: boolean) => {
  const config = serializeAdminConfig({ ...DEFAULT_ADMIN_CONFIG, snapshotSharingEnabled: allowed });
  impl.env = { ...impl.env, BLUEPRINTS: { get: async () => config } as unknown as KVNamespace };
};

const commitGadget = async (
  workspace: DurableObjectStub<OverseerDurableObject>,
  id: number,
  title: string,
  clientCode = "export default function main() { document.body.textContent = 'Hello'; }",
) => {
  await withImpl(workspace, async impl => {
    const commitId = await impl.gitCache.writeFilesAsCommit(
      new Map([
        ["server.js", "export class Gadget { ping() { return 'ok'; } }"],
        ["client.js", clientCode],
      ]),
      {
        parents: [],
        author: { name: "Test", email: "test@example.com" },
        message: `commit ${title}`,
        timestamp: new Date(1700000000_000),
      },
    );
    impl.storage.gadgets.put({
      type: "gadget",
      id,
      title,
      created: new Date(1000),
      bindingName: `G${id}`,
      bindings: {},
      commitId,
    });
  });
};

const resetPool = async () => {
  const pool = env.TEST_THUMBNAIL_POOL.getByName("");
  // Expire and close any warm standby Lane 0 cleanly before wiping SQLite state.
  await runInDurableObject(pool, (_inst, ctx) => {
    ctx.storage.sql.exec("DELETE FROM pending_captures");
    ctx.storage.sql.exec("UPDATE lanes SET last_busy_at = 0");
  });
  await runDurableObjectAlarm(pool);
  await vi.waitFor(async () => {
    const stats = await pool.getPoolStats();
    expect(stats.activeLanes).toBe(0);
    expect(stats.closingLanes).toBe(0);
  });
  await runInDurableObject(pool, async (_inst, ctx) => {
    ctx.storage.sql.exec("DELETE FROM pending_captures");
    ctx.storage.sql.exec("DELETE FROM lanes");
    ctx.storage.sql.exec("UPDATE scheduler_state SET next_acquire_allowed_at = 0, quota_blocked_until = 0, infra_error_streak = 0 WHERE id = 1");
    await ctx.storage.deleteAlarm();
  });
  return pool;
};

afterEach(async () => {
  mockState.connectGate = null;
  await resetPool();
  mockState.sessionsOpen.clear();
  mockState.acquired = [];
  mockState.closed = [];
  mockState.allowAcquisitions = 3;
  mockState.maxConcurrent = 20;
  mockState.lightBytes = makeFakeWebp(1);
  mockState.darkBytes = makeFakeWebp(1);
  mockState.failConnect = false;
  mockState.captureCalls = 0;
  mockState.activeConnects = 0;
  mockState.peakConcurrentConnects = 0;
});

describe("visual Library thumbnails (Chromium pack-first pool)", () => {
  it("parses VP8L dimensions accurately", () => {
    expect(parseWebpDimensions(makeFakeWebp(1))).toEqual({ width: 1280, height: 800 });
  });

  it("skips gadgets without client.js during resolution without enqueuing or acquiring browsers", async () => {
    const pool = env.TEST_THUMBNAIL_POOL.getByName("");
    const { owner, workspace } = await setupWorkspace();
    await attachFakeBrowser(workspace, pool);
    await withImpl(workspace, async impl => {
      const commitId = await impl.gitCache.writeFilesAsCommit(
        new Map([["server.js", "export class Gadget { ping() { return 'ok'; } }"]]),
        {
          parents: [],
          author: { name: "Test", email: "test@example.com" },
          message: "server-only gadget",
          timestamp: new Date(1700000000_000),
        },
      );
      impl.storage.gadgets.put({
        type: "gadget",
        id: 99,
        title: "Headless Worker",
        created: new Date(1000),
        bindingName: "G99",
        bindings: {},
        commitId,
      });
    });

    const resolved = await workspace.resolveThumbnailsForUser(
      owner.userId, owner.profileId, [99], { touchDemandLease: true });
    expect(resolved[0].pending).toBeUndefined();
    expect(resolved[0].thumbnail).toBeUndefined();
    expect((await pool.getPoolStats()).pendingUnclaimed).toBe(0);
    expect(mockState.acquired).toHaveLength(0);
  });

  it("never acquires browsers for classic-only workspaces with no demand lease", async () => {
    mockState.lightBytes = makeFakeWebp(1);
    mockState.darkBytes = makeFakeWebp(1);
    const pool = env.TEST_THUMBNAIL_POOL.getByName("");
    const { workspace } = await setupWorkspace();
    await attachFakeBrowser(workspace, pool);
    await commitGadget(workspace, 10, "Classic App");

    const stats = await pool.getPoolStats();
    expect(stats.pendingUnclaimed).toBe(0);
    expect(mockState.acquired).toHaveLength(0);
  });

  it("captures light+dark with dedup, uses single-trip User DO auth, clears stale on unchanged recapture, and cleans up R2 on delete", async () => {
    mockState.lightBytes = makeFakeWebp(1);
    mockState.darkBytes = makeFakeWebp(2);

    const pool = env.TEST_THUMBNAIL_POOL.getByName("");
    const { owner, workspace, workspaceId } = await setupWorkspace();
    await attachFakeBrowser(workspace, pool);
    await commitGadget(workspace, 10, "Docs");

    const initial = await workspace.resolveThumbnailsForUser(
      owner.userId, owner.profileId, [10], { touchDemandLease: true });
    expect(initial).toEqual([expect.objectContaining({ workspaceId, workpieceId: 10, pending: true })]);

    // After capture finishes, Lane 0 remains warm in standby (busyLanes === 0) for fast reuse.
    await vi.waitFor(async () => {
      const stats = await pool.getPoolStats();
      expect(stats.pendingUnclaimed).toBe(0);
      expect(stats.busyLanes).toBe(0);
      expect(stats.activeLanes).toBe(1);
      expect(mockState.captureCalls).toBe(1);
    });
    const warmSessionCount = mockState.acquired.length;
    expect(mockState.sessionsOpen.size).toBe(1);

    let digest = "";
    await vi.waitFor(async () => {
      const listed = (await owner.user.listOutputs()).outputs;
      expect(listed[0]?.thumbnail?.hasDark).toBe(true);
      expect(listed[0]?.thumbnailStale).toBeUndefined();
      digest = listed[0].thumbnail!.digest;
    });

    const auth = await owner.user.authorizeOutputThumbnailRead(workspaceId, 10, digest);
    expect(auth).toMatchObject({ kind: "owned", hasDark: true });
    expect(auth?.captureId).toBeTruthy();
    expect(await env.BLUEPRINT_CONTENT.get(outputThumbnailR2Key(workspaceId, 10, auth!.captureId!, false))).not.toBeNull();
    expect(await env.BLUEPRINT_CONTENT.get(outputThumbnailR2Key(workspaceId, 10, auth!.captureId!, true))).not.toBeNull();

    // Code update marks stale; unchanged pixel recapture clears thumbnailStale without rewriting R2.
    await commitGadget(workspace, 10, "Docs", "export default function main() { document.body.textContent = 'Same Pixels'; }");
    await vi.waitFor(async () => {
      expect((await owner.user.listOutputs()).outputs[0].thumbnailStale).toBe(true);
    });

    await workspace.resolveThumbnailsForUser(owner.userId, owner.profileId, [10], { touchDemandLease: true });
    await vi.waitFor(async () => {
      expect((await owner.user.listOutputs()).outputs[0].thumbnailStale).toBeUndefined();
      expect(mockState.captureCalls).toBe(2);
    });
    // Reused the already-warm Lane 0 session with zero new acquire() calls.
    expect(mockState.acquired.length).toBe(warmSessionCount);

    // Expiring warm Lane 0 idle timestamp closes the standby session cleanly on the next alarm.
    await runInDurableObject(pool, (_inst, ctx) => {
      ctx.storage.sql.exec("UPDATE lanes SET last_busy_at = 0 WHERE lane_id = 0");
    });
    await runDurableObjectAlarm(pool);
    await vi.waitFor(async () => {
      expect((await pool.getPoolStats()).activeLanes).toBe(0);
      expect(mockState.sessionsOpen.size).toBe(0);
    });

    await withImpl(workspace, impl => impl.removeWorkpiece(10));
    await runDurableObjectAlarm(workspace);
    expect(await env.BLUEPRINT_CONTENT.get(outputThumbnailR2Key(workspaceId, 10, auth!.captureId!, false))).toBeNull();
    expect(await env.BLUEPRINT_CONTENT.get(outputThumbnailR2Key(workspaceId, 10, auth!.captureId!, true))).toBeNull();
  });

  it("enforces live-edit quiescence (including chat-context opens), snapshotSharingEnabled toggle, live empty-scope, and immediate revocation", async () => {
    mockState.lightBytes = makeFakeWebp(10);
    mockState.darkBytes = makeFakeWebp(10);

    const pool = env.TEST_THUMBNAIL_POOL.getByName("");
    const { owner, workspace } = await setupWorkspace();
    const viewer = await newUser("Viewer");
    await attachFakeBrowser(workspace, pool);
    await commitGadget(workspace, 10, "Shared Doc");
    await withImpl(workspace, impl => {
      impl.ownerProfileId = owner.profileId;
      allowSnapshotSharing(impl, true);
    });

    await workspace.resolveThumbnailsForUser(owner.userId, owner.profileId, [10], { touchDemandLease: true });
    let digestV1 = "";
    await vi.waitFor(async () => {
      const listed = (await owner.user.listOutputs()).outputs;
      expect(listed[0]?.thumbnail?.digest).toBeTruthy();
      expect(listed[0]?.thumbnail?.hasDark).toBeUndefined();
      digestV1 = listed[0].thumbnail!.digest;
    });

    await withImpl(workspace, impl => {
      const edge: PermissionEdge = {
        type: "user",
        sharer: owner.profileId,
        created: new Date(0),
        role: "use",
        gadgetId: 10,
        mode: "view",
      };
      impl.storage.collaborators.put({ profile: { type: "user", id: viewer.profileId, name: "Viewer" }, addedBy: [edge] });
    });

    expect((await workspace.resolveThumbnailsForUser(
      viewer.userId, viewer.profileId, [10], { touchDemandLease: false }))[0].thumbnail?.digest).toBe(digestV1);
    expect(await workspace.authorizeSharedThumbnailRead(
      viewer.userId, viewer.profileId, 10, digestV1)).not.toBeNull();

    // Flipping snapshotSharingEnabled off immediately withholds view-only previews.
    await withImpl(workspace, impl => allowSnapshotSharing(impl, false));
    expect(await workspace.authorizeSharedThumbnailRead(
      viewer.userId, viewer.profileId, 10, digestV1)).toBeNull();
    await withImpl(workspace, impl => allowSnapshotSharing(impl, true));

    // Mutable hold invalidates immediately and withholds historical preview until fresh capture.
    let releaseHold: (() => void) | undefined;
    await withImpl(workspace, impl => { releaseHold = impl.enterMutableThumbnailHold(10); });
    expect(await workspace.authorizeSharedThumbnailRead(
      viewer.userId, viewer.profileId, 10, digestV1)).toBeNull();

    mockState.lightBytes = makeFakeWebp(20);
    mockState.darkBytes = makeFakeWebp(20);
    await withImpl(workspace, () => { releaseHold?.(); });
    expect(await workspace.authorizeSharedThumbnailRead(
      viewer.userId, viewer.profileId, 10, digestV1)).toBeNull();

    await withImpl(workspace, impl => {
      const rec = impl.storage.gadgetThumbnails.get(10)!;
      impl.storage.gadgetThumbnails.put({ ...rec, capturedAt: 0 });
    });
    await workspace.resolveThumbnailsForUser(viewer.userId, viewer.profileId, [10], { touchDemandLease: false });
    let digestV2 = "";
    await vi.waitFor(async () => {
      const after = await workspace.resolveThumbnailsForUser(
        viewer.userId, viewer.profileId, [10], { touchDemandLease: false });
      expect(after[0].thumbnail?.digest).toBeTruthy();
      expect(after[0].thumbnail?.digest).not.toBe(digestV1);
      digestV2 = after[0].thumbnail!.digest;
    });

    // Revoking collaborator denies byte reads immediately without waiting for User DO sync.
    await withImpl(workspace, impl => impl.storage.collaborators.delete(viewer.profileId));
    expect(await workspace.authorizeSharedThumbnailRead(
      viewer.userId, viewer.profileId, 10, digestV2)).toBeNull();
  });

  it("reserves foreground export acquisition capacity, backs off on quota/dead browsers without burning attempts, preserves retry backoff on re-enqueue, and drains cleanly", async () => {
    mockState.lightBytes = makeFakeWebp(9);
    mockState.darkBytes = makeFakeWebp(9);
    // Reserve the final allowed acquisition (e.g. Workers Free 1/20s) for foreground exports.
    mockState.allowAcquisitions = 1;

    const pool = env.TEST_THUMBNAIL_POOL.getByName("");
    // Close any warm Lane 0 left by an earlier test so quota gating is exercised cleanly.
    await runInDurableObject(pool, (_inst, ctx) => {
      ctx.storage.sql.exec("UPDATE lanes SET last_busy_at = 0 WHERE lane_id = 0");
    });
    await runDurableObjectAlarm(pool);
    await vi.waitFor(async () => {
      expect((await pool.getPoolStats()).activeLanes).toBe(0);
    });
    mockState.acquired.length = 0;
    mockState.closed.length = 0;

    const { owner, workspace, workspaceId } = await setupWorkspace();
    await attachFakeBrowser(workspace, pool);
    await commitGadget(workspace, 10, "App 1");

    // Only 1 acquisition left on Paid (maxConcurrentSessions = 200) -> defers without consuming
    // attempts or starving foreground exports.
    await workspace.resolveThumbnailsForUser(owner.userId, owner.profileId, [10], { touchDemandLease: true });
    await vi.waitFor(async () => {
      expect((await pool.getPoolStats()).quotaBlockedUntil).toBeGreaterThan(Date.now());
      expect(mockState.acquired).toHaveLength(0);
    });
    const attemptsWhileBlocked = await runInDurableObject(pool, (_inst, ctx) =>
      ctx.storage.sql.exec<{ attempts: number }>(
        "SELECT attempts FROM pending_captures WHERE workspace_id = ? AND workpiece_id = 10",
        workspaceId,
      ).one().attempts);
    expect(attemptsWhileBlocked).toBe(0);

    // Viewport re-enqueue must NOT shorten an active failure retry backoff (`attempts > 0`).
    const futureBackoff = Date.now() + 60_000;
    await runInDurableObject(pool, (_inst, ctx) => {
      ctx.storage.sql.exec(
        "UPDATE pending_captures SET attempts = 1, due_at = ? WHERE workspace_id = ? AND workpiece_id = 10",
        futureBackoff,
        workspaceId,
      );
    });
    await pool.enqueue(workspaceId, 10, 1, Date.now());
    const dueAfterReenqueue = await runInDurableObject(pool, (_inst, ctx) =>
      ctx.storage.sql.exec<{ due_at: number }>(
        "SELECT due_at FROM pending_captures WHERE workspace_id = ? AND workpiece_id = 10",
        workspaceId,
      ).one().due_at);
    expect(dueAfterReenqueue).toBe(futureBackoff);

    // Repeated acquire-OK + connect-fail escalates infra_error_streak (not reset at acquire) and
    // burns zero gadget attempts.
    mockState.allowAcquisitions = 3;
    mockState.failConnect = true;
    await runInDurableObject(pool, (_inst, ctx) => {
      ctx.storage.sql.exec(
        "UPDATE pending_captures SET attempts = 0, due_at = 0 WHERE workspace_id = ? AND workpiece_id = 10",
        workspaceId,
      );
      ctx.storage.sql.exec("UPDATE scheduler_state SET quota_blocked_until = 0, next_acquire_allowed_at = 0, infra_error_streak = 0 WHERE id = 1");
    });
    await pool.enqueue(workspaceId, 10, 1, 0);
    await vi.waitFor(async () => {
      const stats = await pool.getPoolStats();
      expect(stats.quotaBlockedUntil).toBeGreaterThan(Date.now());
      expect(stats.activeLanes).toBe(0);
    });
    // Trigger a second consecutive connect failure: streak must escalate to 2 (not reset to 1).
    await runInDurableObject(pool, (_inst, ctx) => {
      ctx.storage.sql.exec("UPDATE scheduler_state SET quota_blocked_until = 0, next_acquire_allowed_at = 0 WHERE id = 1");
    });
    await runDurableObjectAlarm(pool);
    const { streak, attemptsAfterDead } = await runInDurableObject(pool, (_inst, ctx) => ({
      streak: ctx.storage.sql.exec<{ infra_error_streak: number }>("SELECT infra_error_streak FROM scheduler_state WHERE id = 1").one().infra_error_streak,
      attemptsAfterDead: ctx.storage.sql.exec<{ attempts: number }>(
        "SELECT attempts FROM pending_captures WHERE workspace_id = ? AND workpiece_id = 10",
        workspaceId,
      ).one().attempts,
    }));
    expect(streak).toBeGreaterThanOrEqual(2);
    expect(attemptsAfterDead).toBe(0);

    // Recover and burst 4 gadgets concurrently on 1 Chromium session (SLOTS_PER_LANE = 4),
    // verifying all 4 parallel contexts share a single acquired session simultaneously.
    mockState.failConnect = false;
    const gate = Promise.withResolvers<void>();
    mockState.connectGate = gate.promise;
    const acquiredBeforeBurst = mockState.acquired.length;
    for (const id of [11, 12, 13]) await commitGadget(workspace, id, `App ${id}`);
    await runInDurableObject(pool, (_inst, ctx) => {
      ctx.storage.sql.exec("UPDATE scheduler_state SET quota_blocked_until = 0, next_acquire_allowed_at = 0, infra_error_streak = 0 WHERE id = 1");
    });
    await workspace.resolveThumbnailsForUser(
      owner.userId, owner.profileId, [10, 11, 12, 13], { touchDemandLease: true });
    // All 4 slots connect simultaneously on 1 newly acquired Lane 0 session before gate releases.
    await vi.waitFor(() => {
      expect(mockState.peakConcurrentConnects).toBe(4);
    });
    expect(mockState.acquired.length - acquiredBeforeBurst).toBe(1);
    gate.resolve();
    mockState.connectGate = null;

    await vi.waitFor(async () => {
      const stats = await pool.getPoolStats();
      expect(stats.pendingUnclaimed).toBe(0);
      expect(stats.pendingClaimed).toBe(0);
      expect(stats.busyLanes).toBe(0);
    });

    // Expire warm Lane 0 -> every acquired session closes cleanly back to 0.
    await runInDurableObject(pool, (_inst, ctx) => {
      ctx.storage.sql.exec("UPDATE lanes SET last_busy_at = 0 WHERE lane_id = 0");
    });
    await runDurableObjectAlarm(pool);
    await vi.waitFor(async () => {
      const stats = await pool.getPoolStats();
      expect(stats.activeLanes).toBe(0);
      expect(stats.closingLanes).toBe(0);
    });
    expect(mockState.closed.length).toBe(mockState.acquired.length);
    expect(mockState.sessionsOpen.size).toBe(0);
  });

  it("counts 4 simultaneous browser_dead slot failures on one lane as a single infra_error_streak increment", async () => {
    const pool = env.TEST_THUMBNAIL_POOL.getByName("");
    const { owner, workspace } = await setupWorkspace();
    await attachFakeBrowser(workspace, pool);
    for (const id of [10, 11, 12, 13]) await commitGadget(workspace, id, `Dead ${id}`);

    mockState.failConnect = true;
    const deadGate = Promise.withResolvers<void>();
    mockState.connectGate = deadGate.promise;
    await workspace.resolveThumbnailsForUser(
      owner.userId, owner.profileId, [10, 11, 12, 13], { touchDemandLease: true });
    // Confirm all 4 slots actually entered connect() simultaneously before releasing them to fail.
    await vi.waitFor(() => {
      expect(mockState.peakConcurrentConnects).toBe(4);
    });
    deadGate.resolve();
    mockState.connectGate = null;

    await vi.waitFor(async () => {
      const stats = await pool.getPoolStats();
      expect(stats.quotaBlockedUntil).toBeGreaterThan(Date.now());
      expect(stats.activeLanes).toBe(0);
      expect(stats.pendingClaimed).toBe(0);
    });
    const streak = await runInDurableObject(pool, (_inst, ctx) =>
      ctx.storage.sql.exec<{ infra_error_streak: number }>("SELECT infra_error_streak FROM scheduler_state WHERE id = 1").one().infra_error_streak);
    // All 4 concurrent slots hit browser_dead on the same Lane 0, incrementing streak once (not 4x).
    expect(streak).toBe(1);
  });

  it("preserves unexpired upload reservations during deletion and sweeps them once expired", async () => {
    const { workspace, workspaceId } = await setupWorkspace();
    await commitGadget(workspace, 10, "Uploading");
    await withImpl(workspace, async impl => {
      impl.storage.thumbnailDemandUntil.put(Date.now() + EAGER_DEMAND_LEASE_TTL_MS);
      const activeKey = outputThumbnailR2Key(workspaceId, 10, "active-cap", false);
      const expiredKey = outputThumbnailR2Key(workspaceId, 10, "expired-cap", false);
      await env.BLUEPRINT_CONTENT.put(activeKey, makeFakeWebp(3));
      await env.BLUEPRINT_CONTENT.put(expiredKey, makeFakeWebp(4));
      impl.storage.pendingThumbnailUploads.put({ key: activeKey, claimId: "c1", expiresAt: Date.now() + 60_000 });
      impl.storage.pendingThumbnailUploads.put({ key: expiredKey, claimId: "c2", expiresAt: Date.now() - 1 });

      impl.beginDeletion(new Set());
      await impl.sweepPendingThumbnailR2Deletes();
      // Active unexpired reservation stays untouched so an in-flight PUT cannot race deletion;
      // expired reservation is swept cleanly.
      expect(await env.BLUEPRINT_CONTENT.get(activeKey)).not.toBeNull();
      expect(await env.BLUEPRINT_CONTENT.get(expiredKey)).toBeNull();

      // Once activeKey expires, sweep deletes it too.
      impl.storage.pendingThumbnailUploads.put({ key: activeKey, claimId: "c1", expiresAt: Date.now() - 1 });
      await impl.sweepPendingThumbnailR2Deletes();
      expect(await env.BLUEPRINT_CONTENT.get(activeKey)).toBeNull();
    });
  });
});
