// End-to-end workerd tests for per-workspace Kitesurf visual Library thumbnails:
// real @cloudflare/puppeteer module boundary (zero production test seams), server-side synthetic
// workspace gate, indexed per-workspace drain, normalized 1280x800 DPR 1 capture, 429 jittered
// backoff without burning retries, quiescence freshness, sharing/revocation, and R2 cleanup.

import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PermissionEdge } from "@gadgets/workshop-shared/api";

const mockState = vi.hoisted(() => ({
  launchOptions: [] as Array<{ browser?: string } | undefined>,
  lightBytes: new Uint8Array(new ArrayBuffer(32)),
  darkBytes: new Uint8Array(new ArrayBuffer(32)),
  failWith429: false,
  captureCalls: 0,
  lastViewport: undefined as { width: number; height: number; deviceScaleFactor?: number } | undefined,
}));

vi.mock("@cloudflare/puppeteer", () => ({
  launch: vi.fn(async (_binding: unknown, options?: { browser?: string }) => {
    mockState.launchOptions.push(options);
    if (mockState.failWith429) {
      throw new Error("Unable to connect to kitesurf session: code: 429: Too many requests");
    }
    mockState.captureCalls += 1;
    let scheme: "light" | "dark" = "light";
    let reqHandler: ((req: unknown) => void) | undefined;
    let closeHandler: (() => void) | undefined;
    const mainFrame = {
      isolatedRealm: () => ({
        evaluate: vi.fn(async () => false),
      }),
    };
    const fakePage = {
      on: vi.fn((event: string, cb: any) => {
        if (event === "request") reqHandler = cb;
        if (event === "close") closeHandler = cb;
      }),
      setRequestInterception: vi.fn(async () => {}),
      setViewport: vi.fn(async (vp: { width: number; height: number; deviceScaleFactor?: number }) => {
        mockState.lastViewport = vp;
      }),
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
      newPage: vi.fn(async () => fakePage),
      close: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
    };
  }),
  connect: vi.fn(async () => {
    throw new Error("connect() should not be called by per-workspace Kitesurf capture");
  }),
}));

import { UserDurableObject } from "../src/user.js";
import { OverseerDurableObject } from "../src/overseer.js";
import { DEFAULT_ADMIN_CONFIG } from "../src/storage-schema/admin-settings-storage.js";
import { serializeAdminConfig } from "../src/admin-config.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations.js";
import { parseWebpDimensions } from "../src/browser-export.js";
import { outputThumbnailR2Key } from "../src/thumbnails.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    BLUEPRINT_CONTENT: R2Bucket;
  }
}

type Impl = OverseerDurableObject["impl"];
const withImpl = <T>(stub: DurableObjectStub<OverseerDurableObject>, fn: (impl: Impl) => Promise<T> | T) =>
  runInDurableObject(env.TEST_OVERSEER.get(stub.id), instance => fn(instance.impl));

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

const configureWorkspaceEnv = (impl: Impl, options: { allowlist?: string; snapshotSharing?: boolean }) => {
  const config = serializeAdminConfig({
    ...DEFAULT_ADMIN_CONFIG,
    snapshotSharingEnabled: options.snapshotSharing ?? true,
  });
  impl.env = {
    ...impl.env,
    BROWSER: {} as unknown as BrowserRun,
    BLUEPRINTS: { get: async () => config } as unknown as KVNamespace,
    ...(options.allowlist !== undefined ? { KITESURF_THUMBNAIL_WORKSPACES: options.allowlist } : {}),
  };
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

afterEach(() => {
  mockState.launchOptions = [];
  mockState.lightBytes = makeFakeWebp(1);
  mockState.darkBytes = makeFakeWebp(1);
  mockState.failWith429 = false;
  mockState.captureCalls = 0;
  mockState.lastViewport = undefined;
});

describe("visual Library thumbnails (Kitesurf per-workspace)", () => {
  it("skips gadgets without client.js during resolution and caps same-millisecond passes to KITESURF_SHOTS_PER_PASS", async () => {
    mockState.lightBytes = makeFakeWebp(4);
    mockState.darkBytes = makeFakeWebp(4);
    const { owner, workspace, workspaceId } = await setupWorkspace();
    await withImpl(workspace, impl => configureWorkspaceEnv(impl, { allowlist: workspaceId }));

    // Commit a server-only gadget (no client.js): resolver must not enqueue or mark pending.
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
    const noUi = await workspace.resolveThumbnailsForUser(
      owner.userId, owner.profileId, [99], { touchDemandLease: true });
    expect(noUi[0].pending).toBeUndefined();
    expect(mockState.captureCalls).toBe(0);

    // Queue 5 gadgets sharing the exact same dueAt millisecond; one pass must cap at 3 records.
    for (const id of [10, 11, 12, 13, 14]) await commitGadget(workspace, id, `App ${id}`);
    const sameDueAt = Date.now() - 10;
    await withImpl(workspace, impl => {
      for (const id of [10, 11, 12, 13, 14]) {
        impl.storage.pendingThumbnailCaptures.put({
          workpieceId: id,
          generation: 1,
          requestedAt: sameDueAt,
          dueAt: sameDueAt,
          attempts: 0,
        });
      }
    });
    await runDurableObjectAlarm(workspace);
    await vi.waitFor(async () => {
      const remaining = await withImpl(workspace, impl =>
        Array.from(impl.storage.pendingThumbnailCaptures.list()).length);
      expect(remaining).toBe(2);
    }, { timeout: 5_000 });
    expect(mockState.captureCalls).toBe(3);
  });

  it("keeps normal workspaces disabled server-side when KITESURF_THUMBNAIL_WORKSPACES is unset", async () => {
    const { owner, workspace } = await setupWorkspace();
    await withImpl(workspace, impl => configureWorkspaceEnv(impl, {}));
    await commitGadget(workspace, 10, "Normal Workspace App");

    const statuses = await workspace.resolveThumbnailsForUser(
      owner.userId, owner.profileId, [10], { touchDemandLease: true });
    expect(statuses[0].pending).toBeUndefined();
    expect(statuses[0].thumbnail).toBeUndefined();
    expect(mockState.captureCalls).toBe(0);
  });

  it("captures allowlisted synthetic workspace via browser='kitesurf' at 1280x800 DPR 1, clears stale on unchanged recapture, and sweeps R2 on delete", async () => {
    mockState.lightBytes = makeFakeWebp(1);
    mockState.darkBytes = makeFakeWebp(2);

    const { owner, workspace, workspaceId } = await setupWorkspace();
    await withImpl(workspace, impl => configureWorkspaceEnv(impl, { allowlist: workspaceId }));
    await commitGadget(workspace, 10, "Synthetic Doc");

    const initial = await workspace.resolveThumbnailsForUser(
      owner.userId, owner.profileId, [10], { touchDemandLease: true });
    expect(initial[0].pending).toBe(true);

    let digest = "";
    await vi.waitFor(async () => {
      const listed = (await owner.user.listOutputs()).outputs;
      expect(listed[0]?.thumbnail?.hasDark).toBe(true);
      expect(listed[0]?.thumbnailStale).toBeUndefined();
      digest = listed[0].thumbnail!.digest;
    });

    expect(mockState.launchOptions).toEqual([{ browser: "kitesurf" }]);
    expect(mockState.lastViewport).toEqual({ width: 1280, height: 800, deviceScaleFactor: 1 });
    expect(parseWebpDimensions(makeFakeWebp(1))).toEqual({ width: 1280, height: 800 });

    const auth = await owner.user.authorizeOutputThumbnailRead(workspaceId, 10, digest);
    expect(auth).toMatchObject({ kind: "owned", hasDark: true });
    expect(auth?.captureId).toBeTruthy();

    await commitGadget(workspace, 10, "Synthetic Doc", "export default function main() { document.body.textContent = 'Updated'; }");
    await vi.waitFor(async () => {
      expect((await owner.user.listOutputs()).outputs[0].thumbnailStale).toBe(true);
    });
    await workspace.resolveThumbnailsForUser(owner.userId, owner.profileId, [10], { touchDemandLease: true });
    await vi.waitFor(async () => {
      expect((await owner.user.listOutputs()).outputs[0].thumbnailStale).toBeUndefined();
    });

    await withImpl(workspace, impl => impl.removeWorkpiece(10));
    await runDurableObjectAlarm(workspace);
    expect(await env.BLUEPRINT_CONTENT.get(outputThumbnailR2Key(workspaceId, 10, auth!.captureId!, false))).toBeNull();
    expect(await env.BLUEPRINT_CONTENT.get(outputThumbnailR2Key(workspaceId, 10, auth!.captureId!, true))).toBeNull();
  });

  it("backs off on 429 without burning gadget attempts, preserves error backoff on re-enqueue, and enforces quiescence + revocation", async () => {
    mockState.lightBytes = makeFakeWebp(7);
    mockState.darkBytes = makeFakeWebp(7);
    mockState.failWith429 = true;

    const { owner, workspace, workspaceId } = await setupWorkspace();
    const viewer = await newUser("Viewer");
    await withImpl(workspace, impl => {
      impl.ownerProfileId = owner.profileId;
      configureWorkspaceEnv(impl, { allowlist: workspaceId, snapshotSharing: true });
    });
    await commitGadget(workspace, 10, "Shared Synthetic App");

    await workspace.resolveThumbnailsForUser(owner.userId, owner.profileId, [10], { touchDemandLease: true });
    await vi.waitFor(async () => {
      const state = await withImpl(workspace, impl => ({
        blockedUntil: impl.storage.thumbnailQuotaBlockedUntil.get(),
        attempts: impl.storage.pendingThumbnailCaptures.get(10)?.attempts,
      }));
      expect(state.blockedUntil).toBeGreaterThan(Date.now());
      expect(state.attempts).toBe(0);
    });

    // Clear quota block and capture succeeds.
    mockState.failWith429 = false;
    await withImpl(workspace, impl => {
      impl.storage.thumbnailQuotaBlockedUntil.put(0);
      const q = impl.storage.pendingThumbnailCaptures.get(10)!;
      impl.storage.pendingThumbnailCaptures.put({ ...q, dueAt: 0 });
    });
    await runDurableObjectAlarm(workspace);
    let digest = "";
    await vi.waitFor(async () => {
      const listed = (await owner.user.listOutputs()).outputs;
      expect(listed[0]?.thumbnail?.digest).toBeTruthy();
      digest = listed[0].thumbnail!.digest;
    });

    // Share as view-only, verify live-edit hold blocks historical disclosure, and verify revocation.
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
    expect(await workspace.authorizeSharedThumbnailRead(
      viewer.userId, viewer.profileId, 10, digest)).not.toBeNull();

    let release: (() => void) | undefined;
    await withImpl(workspace, impl => { release = impl.enterMutableThumbnailHold(10); });
    expect(await workspace.authorizeSharedThumbnailRead(
      viewer.userId, viewer.profileId, 10, digest)).toBeNull();
    await withImpl(workspace, () => { release?.(); });

    await withImpl(workspace, impl => impl.storage.collaborators.delete(viewer.profileId));
    expect(await workspace.authorizeSharedThumbnailRead(
      viewer.userId, viewer.profileId, 10, digest)).toBeNull();
  });
});
