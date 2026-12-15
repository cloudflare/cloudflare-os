import { DurableObject } from "cloudflare:workers";
import { acquire, limits, sessions } from "@cloudflare/puppeteer";
import { createLogger } from "@gadgets/observability/logger";
import type { WorkpieceId } from "@gadgets/workshop-shared/api";

// =======================================================================================
// Constants & R2/Cache Helpers

/**
 * First R2 key segment for output thumbnails in `BLUEPRINT_CONTENT`. Starts with `~`, which lies
 * outside the legal `[a-zA-Z0-9._-]` blueprint ID alphabet (`bundled-blueprints/src/manifest.ts`),
 * preventing collisions with blueprint packfiles, `screenshots/`, or `.site-logo`.
 */
export const OUTPUT_THUMBNAIL_PREFIX = "~output-thumbnails";


/** Duration for which an experimental Library Card visit authorizes debounced eager captures. */
export const EAGER_DEMAND_LEASE_TTL_MS = 7 * 24 * 60 * 60_000;

/** Minimum spacing between state-only recaptures for the same gadget (code changes bypass it). */
export const STATE_RECAPTURE_COOLDOWN_MS = 5 * 60_000;

/** Quiet period after an edit before debounced eager capture runs. */
export const EAGER_DEBOUNCE_MS = 30_000;

/** Maximum wait from first edit before debounced eager capture runs despite continuous activity. */
export const EAGER_MAX_WAIT_MS = 120_000;

/** Upload reservation lifetime in `OverseerStorage.pendingThumbnailUploads` (fences late commits). */
export const UPLOAD_CLAIM_TTL_MS = 90_000;

/** Maximum capture attempts per generation before suppressing retries until the next edit. */
export const THUMBNAIL_MAX_ATTEMPTS = 3;

const CLAIM_LEASE_MS = 60_000;
const DEFAULT_MAX_LANES = 16;
const SCALE_UP_DEPTH_PER_LANE = 3;
const MIN_ACQUIRE_INTERVAL_MS = 400;
const SCALE_DOWN_HYSTERESIS_MS = 15_000;
const UNKNOWN_ACQUIRE_WINDOW_MS = 65_000;
const CLOSING_RETRY_MS = 5_000;
const QUOTA_TRANSIENT_BACKOFF_MS = 60_000;
const INFRA_BASE_BACKOFF_MS = 5_000;
const INFRA_MAX_BACKOFF_MS = 60_000;
const ALARM_BUDGET_MS = 10 * 60_000;

const CACHE_ORIGIN = "https://thumbnails.cfos.internal";
const CONTENT_TYPE_WEBP = "image/webp";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

type ThumbnailLogFields = {
  event?: string;
  engine?: "chromium" | "kitesurf";
  workspaceId?: string;
  workpieceId?: WorkpieceId;
  laneId?: number;
  activeLanes?: number;
  desiredLanes?: number;
  boundedDue?: number;
  queueWaitMs?: number;
  acquireMs?: number;
  connectMs?: number;
  renderMs?: number;
  r2PutMs?: number;
  bytesLight?: number;
  bytesDark?: number;
  width?: number;
  height?: number;
  hasDark?: boolean;
  outcome?: string;
  failureCategory?: string;
  httpStatus?: number;
  maxConcurrentSessions?: number;
  allowedBrowserAcquisitions?: number;
  error?: unknown;
};

export const thumbnailLogger = createLogger<ThumbnailLogFields>({ component: "workshop.thumbnails" });

/** Physical R2 key for one output thumbnail variant, isolated per upload via `captureId`. */
export function outputThumbnailR2Key(
  workspaceId: string,
  workpieceId: WorkpieceId,
  captureId: string,
  dark?: boolean,
): string {
  return `${OUTPUT_THUMBNAIL_PREFIX}/${workspaceId}/${workpieceId}/${captureId}${dark ? "-dark" : ""}.webp`;
}

/**
 * Reads an immutable WebP thumbnail through `caches.default` -> `BLUEPRINT_CONTENT`.
 * Callers MUST authorize the requesting user before invoking this helper.
 */
export async function readCachedOutputThumbnail(
  env: Pick<Cloudflare.Env, "BLUEPRINT_CONTENT">,
  ctx: Pick<ExecutionContext, "waitUntil">,
  workspaceId: string,
  workpieceId: WorkpieceId,
  captureId: string,
  dark?: boolean,
): Promise<Uint8Array | null> {
  const key = outputThumbnailR2Key(workspaceId, workpieceId, captureId, dark);
  const cacheUrl = `${CACHE_ORIGIN}/${key}`;
  const cache = typeof caches !== "undefined" ? caches.default : undefined;
  if (cache) {
    const cached = await cache.match(cacheUrl);
    if (cached) {
      return new Uint8Array(await cached.arrayBuffer());
    }
  }
  const object = await env.BLUEPRINT_CONTENT.get(key);
  if (!object) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (cache) {
    const response = new Response(bytes, {
      headers: {
        "Content-Type": CONTENT_TYPE_WEBP,
        "Cache-Control": IMMUTABLE_CACHE_CONTROL,
      },
    });
    ctx.waitUntil(cache.put(cacheUrl, response).catch(() => {}));
  }
  return bytes;
}

/** Next UTC midnight (epoch ms), when Workers Free Browser Run daily limits reset. */
export function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

// =======================================================================================
// Pool <-> Overseer Capture Protocol

/** Structured result returned by `OverseerDurableObject.captureOutputThumbnail()`. */
export type OverseerThumbnailCaptureResult =
  | { kind: "captured" }
  | { kind: "unchanged" }
  | { kind: "skip" }
  | { kind: "busy" }
  | { kind: "non_capturable" }
  | { kind: "browser_dead" }
  | { kind: "retryable_error" }
  | { kind: "retarget"; generation: number; dueAt: number };

/** Snapshot of pool state exposed for observability and A/B benchmarks. */
export interface ThumbnailPoolStats {
  pendingUnclaimed: number;
  pendingClaimed: number;
  activeLanes: number;
  acquiringLanes: number;
  closingLanes: number;
  busyLanes: number;
  quotaBlockedUntil: number;
}

async function closeBrowserSessionById(binding: BrowserRun, sessionId: string): Promise<"closing" | "closed"> {
  if (typeof binding.closeSession === "function") {
    const result = await binding.closeSession(sessionId);
    return result.status;
  }
  // Local Miniflare exposes session closure over the Browser Run HTTP route rather than RPC.
  const res = await binding.fetch(
    `https://fake.host/v1/devtools/browser/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) {
    throw new Error(`Unable to close browser session ${sessionId}: code: ${res.status}`);
  }
  const body = (await res.json()) as { status?: "closing" | "closed" };
  return body.status === "closed" ? "closed" : "closing";
}

/**
 * Extracts bounded observability fields from raw Browser Run SDK errors without logging HTTP
 * response bodies (packages/observability/AGENTS.md).
 */
function classifyBrowserError(error: unknown): { failureCategory: string; httpStatus?: number } {
  const message = error instanceof Error ? error.message : String(error);
  const statusMatch = message.match(/\bcode:\s*(\d{3})\b|\b([45]\d{2})\b/);
  const httpStatus = statusMatch ? Number(statusMatch[1] ?? statusMatch[2]) : undefined;
  if (/Browser time limit exceeded for today/i.test(message)) {
    return { failureCategory: "free_daily_limit", httpStatus };
  }
  if (/\b429\b|Too many requests|rate limit|code:\s*429/i.test(message)) {
    return { failureCategory: "quota_429", httpStatus };
  }
  if (httpStatus && httpStatus >= 500) return { failureCategory: "browser_http_5xx", httpStatus };
  if (httpStatus && httpStatus >= 400) return { failureCategory: "browser_http_4xx", httpStatus };
  return { failureCategory: "browser_error", httpStatus };
}

function classifyQuotaError(error: unknown, now: number): { quota: boolean; blockedUntil: number } {
  const message = error instanceof Error ? error.message : String(error);
  if (/Browser time limit exceeded for today/i.test(message)) {
    return { quota: true, blockedUntil: nextUtcMidnight(now) };
  }
  if (/\b429\b|Too many requests|rate limit|code:\s*429/i.test(message)) {
    return { quota: true, blockedUntil: now + QUOTA_TRANSIENT_BACKOFF_MS };
  }
  return { quota: false, blockedUntil: 0 };
}

function isDefiniteAcquireRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b4\d\d\b|code:\s*4\d\d|Too many requests|Browser time limit exceeded/i.test(message);
}

// =======================================================================================
// ThumbnailPoolDurableObject — Single-Flight Pack-First Auto-Scaling Lane Pool

type PendingCaptureRow = {
  workspace_id: string;
  workpiece_id: number;
  generation: number;
  requested_at: number;
  due_at: number;
  attempts: number;
  claim_id: string | null;
  claimed_at: number | null;
};

type LaneRow = {
  lane_id: number;
  lease_id: string;
  state: "acquiring" | "active" | "closing";
  owner_run_id: string;
  session_id: string | null;
  started_at: number;
  last_busy_at: number;
  unknown_acquire_until: number | null;
};

type SchedulerStateRow = {
  next_acquire_allowed_at: number;
  quota_blocked_until: number;
  infra_error_streak: number;
};

/**
 * Deployment-wide pack-first auto-scaling Chromium session pool.
 *
 * Owns only the deduplicated SQLite demand queue and Browser Run session leases (`acquire` /
 * `closeSession` by ID). Never holds UI bundles, gadget RPC stubs, or CDP WebSockets: each lane
 * dispatches sequential captures to each workspace's `OverseerDurableObject`, which owns snapshot
 * creation, local rendering, R2 publication, and authorization.
 */
export class ThumbnailPoolDurableObject extends DurableObject<Cloudflare.Env> {
  #sql: SqlStorage;
  #instanceRunId = crypto.randomUUID();
  #schedulerPromise?: Promise<void>;
  #schedulerRescan = false;
  #wakeAlarm?: () => void;
  // Active loops and busy markers are keyed by `leaseId` so late cleanups can never clobber a
  // newly acquired lane reusing the same numeric `lane_id`.
  #activeLaneLoops = new Map<string, Promise<void>>();
  #busyLeases = new Set<string>();
  #closingLeases = new Set<string>();
  #recoveredOnWake = false;
  #maxConcurrentObserved = 200;
  // Cached earliest durable alarm (mirrors OverseerImpl.#setAlarm): avoids async getAlarm() races
  // and guarantees a recovery wake is written synchronously before starting external I/O.
  #scheduledAlarm: number | undefined;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_captures (
        workspace_id TEXT NOT NULL,
        workpiece_id INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        requested_at INTEGER NOT NULL,
        due_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        claim_id TEXT,
        claimed_at INTEGER,
        PRIMARY KEY (workspace_id, workpiece_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pending_unclaimed
        ON pending_captures (due_at, requested_at)
        WHERE claim_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_pending_claimed
        ON pending_captures (claimed_at)
        WHERE claim_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS lanes (
        lane_id INTEGER PRIMARY KEY,
        lease_id TEXT NOT NULL,
        state TEXT NOT NULL,
        owner_run_id TEXT NOT NULL,
        session_id TEXT,
        started_at INTEGER NOT NULL,
        last_busy_at INTEGER NOT NULL,
        unknown_acquire_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS scheduler_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_acquire_allowed_at INTEGER NOT NULL DEFAULT 0,
        quota_blocked_until INTEGER NOT NULL DEFAULT 0,
        infra_error_streak INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO scheduler_state (id, next_acquire_allowed_at, quota_blocked_until, infra_error_streak)
      VALUES (1, 0, 0, 0);
    `);
  }

  #configuredMaxLanes(): number {
    const raw = this.env.THUMBNAIL_MAX_LANES;
    const parsed = raw ? Number.parseInt(raw, 10) : NaN;
    const configured = Number.isInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_MAX_LANES;
    const headroom = this.#maxConcurrentObserved <= 3
      ? Math.max(1, this.#maxConcurrentObserved - 1)
      : Math.max(2, Math.floor(this.#maxConcurrentObserved * 0.2));
    return Math.max(1, Math.min(configured, Math.max(1, this.#maxConcurrentObserved - headroom)));
  }

  /**
   * Synchronously records or updates capture demand, arms a durable recovery backstop before any
   * external I/O, and kicks the single-flight scheduler.
   */
  async enqueue(
    workspaceId: string,
    workpieceId: WorkpieceId,
    generation: number,
    dueAt: number,
  ): Promise<{ retryAfterMs: number }> {
    if (!this.env.BROWSER) {
      return { retryAfterMs: 0 };
    }
    const now = Date.now();
    const clampedDue = Math.max(0, Math.trunc(dueAt));
    const existing = this.#sql.exec<PendingCaptureRow>(
      `SELECT workspace_id, workpiece_id, generation, requested_at, due_at, attempts, claim_id, claimed_at
       FROM pending_captures WHERE workspace_id = ? AND workpiece_id = ?`,
      workspaceId,
      workpieceId,
    ).toArray()[0];

    let effectiveRowDue = clampedDue;
    if (!existing) {
      this.#sql.exec(
        `INSERT INTO pending_captures (workspace_id, workpiece_id, generation, requested_at, due_at, attempts)
         VALUES (?, ?, ?, ?, ?, 0)`,
        workspaceId,
        workpieceId,
        generation,
        now,
        clampedDue,
      );
    } else if (generation > existing.generation) {
      // Newer generation supersedes an earlier one while leaving any in-flight claim intact so its
      // completion fence sees the mismatch cleanly and never deletes the new generation.
      this.#sql.exec(
        `UPDATE pending_captures
         SET generation = ?, due_at = ?, attempts = 0
         WHERE workspace_id = ? AND workpiece_id = ?`,
        generation,
        clampedDue,
        workspaceId,
        workpieceId,
      );
    } else if (generation === existing.generation) {
      // Viewport demand can pull forward an ordinary debounce/cooldown (`attempts === 0`), but
      // must NEVER shorten an active failure retry backoff (`attempts > 0`).
      if (existing.attempts === 0 && clampedDue < existing.due_at && !existing.claim_id) {
        this.#sql.exec(
          `UPDATE pending_captures SET due_at = ?
           WHERE workspace_id = ? AND workpiece_id = ? AND claim_id IS NULL AND attempts = 0`,
          clampedDue,
          workspaceId,
          workpieceId,
        );
      } else {
        effectiveRowDue = existing.due_at;
      }
    } else {
      effectiveRowDue = existing.due_at;
    }

    // Persist a durable recovery alarm synchronously before starting external Browser Run I/O.
    this.#armRecoveryBackstop(Math.max(now + 1_000, effectiveRowDue));
    this.#kickScheduler();

    const state = this.#readSchedulerState();
    const effectiveDue = Math.max(effectiveRowDue, state.quota_blocked_until);
    const boundedDue = this.#countBoundedDue(now, this.#configuredMaxLanes() * SCALE_UP_DEPTH_PER_LANE);
    const estDrainMs = Math.max(
      3_000,
      Math.min(30_000, Math.ceil(boundedDue / Math.max(1, this.#activeLaneLoops.size || 1)) * 3_000),
    );
    const retryAfterMs = effectiveDue > now ? (effectiveDue - now) + 3_000 : estDrainMs;
    return { retryAfterMs };
  }

  /** Removes queued jobs for a deleted gadget or workspace (called by Overseer on removal). */
  async cancelForWorkspace(workspaceId: string, workpieceId?: WorkpieceId): Promise<void> {
    if (workpieceId !== undefined) {
      this.#sql.exec(
        `DELETE FROM pending_captures WHERE workspace_id = ? AND workpiece_id = ?`,
        workspaceId,
        workpieceId,
      );
    } else {
      this.#sql.exec(`DELETE FROM pending_captures WHERE workspace_id = ?`, workspaceId);
    }
    this.#armNextAlarm();
  }

  /** Returns current queue and lane counts for observability and A/B benchmarks. */
  async getPoolStats(): Promise<ThumbnailPoolStats> {
    const unclaimed = this.#sql.exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM pending_captures WHERE claim_id IS NULL`,
    ).one().c;
    const claimed = this.#sql.exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM pending_captures WHERE claim_id IS NOT NULL`,
    ).one().c;
    const lanes = this.#listLanes();
    const state = this.#readSchedulerState();
    return {
      pendingUnclaimed: unclaimed,
      pendingClaimed: claimed,
      activeLanes: lanes.filter(l => l.state === "active").length,
      acquiringLanes: lanes.filter(l => l.state === "acquiring").length,
      closingLanes: lanes.filter(l => l.state === "closing").length,
      busyLanes: this.#busyLeases.size,
      quotaBlockedUntil: state.quota_blocked_until,
    };
  }

  /**
   * Wakeable alarm loop: races active lane completions against the next acquisition/pacing timer
   * so bursts ramp cleanly toward `MAX_LANES` inside the running alarm without blocking behind
   * lane 0 or relying on overlapping alarm handlers.
   */
  async alarm(): Promise<void> {
    this.#scheduledAlarm = undefined;
    const deadlineAt = Date.now() + ALARM_BUDGET_MS;
    try {
      for (;;) {
        this.#kickScheduler();
        if (this.#schedulerPromise) await this.#schedulerPromise;

        const now = Date.now();
        if (now >= deadlineAt) break;

        const nextDelayMs = this.#nextInAlarmWakeDelayMs(now);
        const hasActiveWork = this.#activeLaneLoops.size > 0;
        if (!hasActiveWork && (nextDelayMs === null || nextDelayMs > 2_000)) {
          break;
        }

        const waiters: Promise<void>[] = [...this.#activeLaneLoops.values()];
        const { promise: woken, resolve: onWake } = Promise.withResolvers<void>();
        this.#wakeAlarm = onWake;
        waiters.push(woken);

        let timer: ReturnType<typeof setTimeout> | undefined;
        const capDelay = Math.max(0, Math.min(deadlineAt - now, nextDelayMs ?? (deadlineAt - now)));
        if (nextDelayMs !== null || !hasActiveWork) {
          const { promise: timed, resolve: onTimer } = Promise.withResolvers<void>();
          timer = setTimeout(onTimer, capDelay);
          waiters.push(timed);
        }
        try {
          await Promise.race(waiters);
        } finally {
          this.#wakeAlarm = undefined;
          clearTimeout(timer);
        }
      }
    } finally {
      this.#armNextAlarm();
    }
  }

  #nextInAlarmWakeDelayMs(now: number): number | null {
    const state = this.#readSchedulerState();
    const lanes = this.#listLanes();
    const maxLanes = this.#configuredMaxLanes();
    const boundedDue = this.#countBoundedDue(now, maxLanes * SCALE_UP_DEPTH_PER_LANE);
    const activeOrAcquiring = lanes.filter(l => l.state === "active" || l.state === "acquiring").length;
    const desired = this.#computeDesiredLanes(boundedDue, this.#busyLeases.size, maxLanes);

    const targets: number[] = [];
    if (boundedDue > 0 && activeOrAcquiring < desired && lanes.length < maxLanes) {
      const acquireAt = Math.max(now, state.next_acquire_allowed_at, state.quota_blocked_until);
      if (acquireAt - now <= 5_000) targets.push(acquireAt);
    }
    if (targets.length === 0) return null;
    return Math.max(0, Math.min(...targets) - now);
  }

  #kickScheduler(): void {
    this.#schedulerRescan = true;
    this.#wakeAlarm?.();
    if (this.#schedulerPromise) return;
    const run = this.#runSchedulerLoop().finally(() => {
      this.#schedulerPromise = undefined;
      this.#wakeAlarm?.();
      if (this.#schedulerRescan) {
        this.#kickScheduler();
      } else {
        this.#armNextAlarm();
      }
    });
    this.#schedulerPromise = run;
    this.ctx.waitUntil(run.catch(error => {
      thumbnailLogger.warn("thumbnail scheduler loop failed", {
        event: "thumbnails.pool.scheduler.failed",
        engine: "chromium",
        error,
      });
    }));
  }

  async #runSchedulerLoop(): Promise<void> {
    while (this.#schedulerRescan) {
      this.#schedulerRescan = false;
      await this.#reconcileAndScale();
    }
  }

  #readSchedulerState(): SchedulerStateRow {
    return this.#sql.exec<SchedulerStateRow>(
      `SELECT next_acquire_allowed_at, quota_blocked_until, infra_error_streak FROM scheduler_state WHERE id = 1`,
    ).one();
  }

  #listLanes(): LaneRow[] {
    return this.#sql.exec<LaneRow>(
      `SELECT lane_id, lease_id, state, owner_run_id, session_id, started_at, last_busy_at, unknown_acquire_until
       FROM lanes ORDER BY lane_id ASC`,
    ).toArray();
  }

  #countBoundedDue(now: number, limit: number): number {
    return this.#sql.exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM (
         SELECT 1 FROM pending_captures WHERE claim_id IS NULL AND due_at <= ? LIMIT ?
       )`,
      now,
      limit,
    ).one().c;
  }

  #computeDesiredLanes(boundedDue: number, inFlight: number, maxLanes: number): number {
    const total = boundedDue + inFlight;
    if (total <= 0) return 0;
    return Math.min(maxLanes, Math.ceil(total / SCALE_UP_DEPTH_PER_LANE));
  }

  #armRecoveryBackstop(targetAt: number): void {
    // Synchronous earliest-alarm write: established before any external Browser Run I/O starts.
    if (this.#scheduledAlarm !== undefined && this.#scheduledAlarm <= targetAt) return;
    this.#scheduledAlarm = targetAt;
    this.ctx.storage.setAlarm(targetAt);
  }

  async #reconcileAndScale(): Promise<void> {
    const now = Date.now();
    // 1. Recover expired claims from crashed/stalled captures.
    this.#sql.exec(
      `UPDATE pending_captures SET claim_id = NULL, claimed_at = NULL
       WHERE claim_id IS NOT NULL AND claimed_at <= ?`,
      now - CLAIM_LEASE_MS,
    );

    // 2. Recover persisted leases left behind by a previous DO instance (never touch live lanes
    // owned by this instance's `#instanceRunId`).
    if (!this.#recoveredOnWake) {
      this.#recoveredOnWake = true;
      for (const lane of this.#listLanes()) {
        if (lane.owner_run_id === this.#instanceRunId) continue;
        if (lane.state === "active" && lane.session_id) {
          this.#sql.exec(
            `UPDATE lanes SET state = 'closing', owner_run_id = ? WHERE lane_id = ? AND lease_id = ?`,
            this.#instanceRunId,
            lane.lane_id,
            lane.lease_id,
          );
        } else if (lane.state === "acquiring") {
          const until = lane.unknown_acquire_until ?? (lane.started_at + UNKNOWN_ACQUIRE_WINDOW_MS);
          this.#sql.exec(
            `UPDATE lanes SET owner_run_id = ?, unknown_acquire_until = ? WHERE lane_id = ? AND lease_id = ?`,
            this.#instanceRunId,
            until,
            lane.lane_id,
            lane.lease_id,
          );
        } else if (lane.state === "active" && !lane.session_id) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, lane.lane_id, lane.lease_id);
        }
      }
    }

    // 3. Reconcile orphaned or failed closing lanes and expired unknown-acquire reservations.
    const binding = this.env.BROWSER;
    if (!binding) return;
    await this.#reconcileClosingAndUnknownLanes(binding);

    // 4. Scale up pack-first (lowest unused lane_id) while work demands more lanes and pacing allows.
    for (;;) {
      const tickNow = Date.now();
      const state = this.#readSchedulerState();
      if (tickNow < state.quota_blocked_until || tickNow < state.next_acquire_allowed_at) break;

      const maxLanes = this.#configuredMaxLanes();
      const boundedDue = this.#countBoundedDue(tickNow, maxLanes * SCALE_UP_DEPTH_PER_LANE);
      if (boundedDue === 0) break;

      const lanes = this.#listLanes();
      const activeOrAcquiring = lanes.filter(l => l.state === "active" || l.state === "acquiring");
      const desired = this.#computeDesiredLanes(boundedDue, this.#busyLeases.size, maxLanes);
      if (activeOrAcquiring.length >= desired) break;

      const used = new Set(lanes.map(l => l.lane_id));
      let nextLaneId: number | undefined;
      for (let i = 0; i < maxLanes; i++) {
        if (!used.has(i)) {
          nextLaneId = i;
          break;
        }
      }
      if (nextLaneId === undefined) break;

      // Synchronous unique-lease reservation + durable recovery backstop BEFORE any await.
      const leaseId = crypto.randomUUID();
      this.#sql.exec(
        `INSERT INTO lanes (lane_id, lease_id, state, owner_run_id, session_id, started_at, last_busy_at, unknown_acquire_until)
         VALUES (?, ?, 'acquiring', ?, NULL, ?, ?, NULL)`,
        nextLaneId,
        leaseId,
        this.#instanceRunId,
        tickNow,
        tickNow,
      );
      this.#armRecoveryBackstop(tickNow + UNKNOWN_ACQUIRE_WINDOW_MS);

      let acquired: { sessionId: string } | undefined;
      try {
        const limitInfo = await limits(binding);
        this.#maxConcurrentObserved = Math.max(1, limitInfo.maxConcurrentSessions);
        const postLimitsNow = Date.now();
        const refreshedMaxLanes = this.#configuredMaxLanes();
        const headroom = limitInfo.maxConcurrentSessions <= 3
          ? Math.max(1, limitInfo.maxConcurrentSessions - 1)
          : Math.max(2, Math.floor(limitInfo.maxConcurrentSessions * 0.2));
        const activeSessionCount = Array.isArray(limitInfo.activeSessions) ? limitInfo.activeSessions.length : 0;
        const availableConcurrency = limitInfo.maxConcurrentSessions - activeSessionCount - headroom;

        // Workers Free permits only 1 launch per 20s (maxConcurrentSessions <= 3), so background
        // thumbnails can never leave a foreground export slot. Decline pending jobs instead of
        // re-waking the pool alarm indefinitely.
        if (
          limitInfo.maxConcurrentSessions <= 3 &&
          limitInfo.allowedBrowserAcquisitions < 2 &&
          (limitInfo.timeUntilNextAllowedBrowserAcquisition ?? 0) === 0
        ) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          this.#sql.exec(`DELETE FROM pending_captures WHERE claim_id IS NULL`);
          thumbnailLogger.info("declining background thumbnail capture on unsupported Free browser quota", {
            event: "thumbnails.pool.quota.unsupported",
            engine: "chromium",
            maxConcurrentSessions: limitInfo.maxConcurrentSessions,
            allowedBrowserAcquisitions: limitInfo.allowedBrowserAcquisitions,
          });
          break;
        }

        // Require at least 2 allowed acquisitions on Paid quotas so background thumbnails never
        // consume the final launch slot needed by foreground PDF/HTML exports.
        if (limitInfo.allowedBrowserAcquisitions < 2 || availableConcurrency <= 0 || nextLaneId >= refreshedMaxLanes) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          const waitMs = Math.max(5_000, limitInfo.timeUntilNextAllowedBrowserAcquisition || 20_000);
          this.#sql.exec(
            `UPDATE scheduler_state SET quota_blocked_until = MAX(quota_blocked_until, ?) WHERE id = 1`,
            postLimitsNow + waitMs,
          );
          break;
        }

        const stillOwned = this.#sql.exec<{ lane_id: number }>(
          `SELECT lane_id FROM lanes WHERE lane_id = ? AND lease_id = ? AND state = 'acquiring'`,
          nextLaneId,
          leaseId,
        ).toArray().length > 0;
        if (!stillOwned) break;

        const refreshedDue = this.#countBoundedDue(postLimitsNow, refreshedMaxLanes * SCALE_UP_DEPTH_PER_LANE);
        const refreshedDesired = this.#computeDesiredLanes(refreshedDue, this.#busyLeases.size, refreshedMaxLanes);
        const activeCountNow = this.#listLanes().filter(l => l.state === "active").length;
        if (refreshedDue === 0 || activeCountNow >= refreshedDesired) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          break;
        }

        const paceState = this.#readSchedulerState();
        if (postLimitsNow < paceState.next_acquire_allowed_at || postLimitsNow < paceState.quota_blocked_until) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          break;
        }

        // Advance next_acquire_allowed_at immediately before dispatching the real acquire() call.
        const acquireStart = Date.now();
        this.#sql.exec(
          `UPDATE scheduler_state SET next_acquire_allowed_at = ? WHERE id = 1`,
          acquireStart + MIN_ACQUIRE_INTERVAL_MS,
        );
        acquired = await acquire(binding, { guardrails: { allowedDomains: [] } });
        const acquireMs = Date.now() - acquireStart;

        this.#sql.exec(
          `UPDATE lanes SET state = 'active', session_id = ?, started_at = ?, last_busy_at = ?, unknown_acquire_until = NULL
           WHERE lane_id = ? AND lease_id = ?`,
          acquired.sessionId,
          Date.now(),
          Date.now(),
          nextLaneId,
          leaseId,
        );
        thumbnailLogger.info("thumbnail browser lane acquired", {
          event: "thumbnails.pool.lane.acquired",
          engine: "chromium",
          laneId: nextLaneId,
          activeLanes: activeCountNow + 1,
          desiredLanes: refreshedDesired,
          boundedDue: refreshedDue,
          acquireMs,
        });
      } catch (error) {
        const errNow = Date.now();
        const quota = classifyQuotaError(error, errNow);
        if (quota.quota) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          this.#sql.exec(
            `UPDATE scheduler_state SET quota_blocked_until = MAX(quota_blocked_until, ?) WHERE id = 1`,
            quota.blockedUntil,
          );
        } else if (isDefiniteAcquireRefusal(error)) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          this.#sql.exec(
            `UPDATE scheduler_state SET quota_blocked_until = MAX(quota_blocked_until, ?) WHERE id = 1`,
            errNow + QUOTA_TRANSIENT_BACKOFF_MS,
          );
        } else {
          // Ambiguous transport/timeout error: retain reservation across conservative inactivity window.
          this.#sql.exec(
            `UPDATE lanes SET unknown_acquire_until = ? WHERE lane_id = ? AND lease_id = ?`,
            errNow + UNKNOWN_ACQUIRE_WINDOW_MS,
            nextLaneId,
            leaseId,
          );
          this.#recordInfraBackoff(errNow);
        }
        thumbnailLogger.warn("thumbnail browser lane acquisition failed", {
          event: "thumbnails.pool.lane.acquire.failed",
          engine: "chromium",
          laneId: nextLaneId,
          ...classifyBrowserError(error),
        });
        break;
      }

      if (acquired) {
        this.#startLaneWorker(nextLaneId, leaseId, acquired.sessionId, Date.now());
      }
    }
  }

  #recordInfraBackoff(now: number): void {
    const streak = this.#readSchedulerState().infra_error_streak + 1;
    const backoff = Math.min(INFRA_MAX_BACKOFF_MS, INFRA_BASE_BACKOFF_MS * (2 ** Math.min(5, streak - 1)));
    this.#sql.exec(
      `UPDATE scheduler_state SET infra_error_streak = ?, quota_blocked_until = MAX(quota_blocked_until, ?) WHERE id = 1`,
      streak,
      now + backoff,
    );
  }

  async #reconcileClosingAndUnknownLanes(binding: BrowserRun): Promise<void> {
    const now = Date.now();
    const lanes = this.#listLanes();
    // Skip any closing lane whose own worker finalizer is actively closing it in this isolate.
    const closing = lanes.filter(l => l.state === "closing" && !this.#closingLeases.has(l.lease_id));
    const expiredUnknown = lanes.filter(
      l => l.state === "acquiring" && l.unknown_acquire_until !== null && l.unknown_acquire_until <= now,
    );
    if (closing.length === 0 && expiredUnknown.length === 0) return;

    let activeSessionIds: Set<string> | undefined;
    const ensureActiveSet = async () => {
      if (activeSessionIds) return activeSessionIds;
      try {
        const list = await sessions(binding);
        activeSessionIds = new Set(list.map(s => s.sessionId));
      } catch {
        activeSessionIds = undefined;
      }
      return activeSessionIds;
    };

    for (const lane of closing) {
      if (!lane.session_id) {
        this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, lane.lane_id, lane.lease_id);
        continue;
      }
      this.#closingLeases.add(lane.lease_id);
      try {
        const status = await closeBrowserSessionById(binding, lane.session_id);
        if (status === "closed") {
          this.#sql.exec(
            `DELETE FROM lanes WHERE lane_id = ? AND lease_id = ? AND session_id = ?`,
            lane.lane_id,
            lane.lease_id,
            lane.session_id,
          );
          continue;
        }
        const active = await ensureActiveSet();
        if (active && !active.has(lane.session_id)) {
          this.#sql.exec(
            `DELETE FROM lanes WHERE lane_id = ? AND lease_id = ? AND session_id = ?`,
            lane.lane_id,
            lane.lease_id,
            lane.session_id,
          );
        }
      } catch {
        const active = await ensureActiveSet();
        if (active && !active.has(lane.session_id)) {
          this.#sql.exec(
            `DELETE FROM lanes WHERE lane_id = ? AND lease_id = ? AND session_id = ?`,
            lane.lane_id,
            lane.lease_id,
            lane.session_id,
          );
        }
      } finally {
        this.#closingLeases.delete(lane.lease_id);
      }
    }

    for (const lane of expiredUnknown) {
      const active = await ensureActiveSet();
      if (active) {
        this.#sql.exec(
          `DELETE FROM lanes WHERE lane_id = ? AND lease_id = ? AND state = 'acquiring' AND unknown_acquire_until <= ?`,
          lane.lane_id,
          lane.lease_id,
          now,
        );
      }
    }
  }

  #startLaneWorker(laneId: number, leaseId: string, sessionId: string, startedAt: number): void {
    const loop = this.#runLaneLoop(laneId, leaseId, sessionId, startedAt).finally(() => {
      this.#busyLeases.delete(leaseId);
      this.#activeLaneLoops.delete(leaseId);
      this.#kickScheduler();
    });
    this.#activeLaneLoops.set(leaseId, loop);
    this.ctx.waitUntil(loop.catch(error => {
      thumbnailLogger.warn("thumbnail lane loop terminated with error", {
        event: "thumbnails.pool.lane.failed",
        engine: "chromium",
        laneId,
        error,
      });
    }));
  }

  async #runLaneLoop(laneId: number, leaseId: string, sessionId: string, startedAt: number): Promise<void> {
    const binding = this.env.BROWSER;
    try {
      for (;;) {
        const now = Date.now();
        const maxLanes = this.#configuredMaxLanes();
        const boundedDue = this.#countBoundedDue(now, maxLanes * SCALE_UP_DEPTH_PER_LANE);

        if (boundedDue === 0) break;

        const desiredLanes = this.#computeDesiredLanes(boundedDue, this.#busyLeases.size, maxLanes);
        if (laneId >= desiredLanes && now - startedAt >= SCALE_DOWN_HYSTERESIS_MS) {
          break;
        }

        const job = this.#sql.exec<PendingCaptureRow>(
          `SELECT workspace_id, workpiece_id, generation, requested_at, due_at, attempts, claim_id, claimed_at
           FROM pending_captures
           WHERE claim_id IS NULL AND due_at <= ?
           ORDER BY due_at ASC, requested_at ASC
           LIMIT 1`,
          now,
        ).toArray()[0];
        if (!job) break;

        const claimId = crypto.randomUUID();
        const claimed = this.#sql.exec(
          `UPDATE pending_captures SET claim_id = ?, claimed_at = ?
           WHERE workspace_id = ? AND workpiece_id = ? AND claim_id IS NULL AND generation = ?`,
          claimId,
          now,
          job.workspace_id,
          job.workpiece_id,
          job.generation,
        );
        if (claimed.rowsWritten === 0) continue;

        this.#armRecoveryBackstop(now + CLAIM_LEASE_MS);
        this.#busyLeases.add(leaseId);
        this.#sql.exec(
          `UPDATE lanes SET last_busy_at = ? WHERE lane_id = ? AND lease_id = ?`,
          now,
          laneId,
          leaseId,
        );

        const queueWaitMs = Math.max(0, now - job.due_at);
        let result: OverseerThumbnailCaptureResult;
        try {
          // Fresh DO stub per request (never cached across calls per REVIEW.md).
          const overseer = this.ctx.exports.OverseerDurableObject.get(
            this.ctx.exports.OverseerDurableObject.idFromString(job.workspace_id),
          );
          result = await overseer.captureOutputThumbnail(
            job.workpiece_id,
            job.generation,
            claimId,
            sessionId,
            queueWaitMs,
          );
        } catch {
          // Deliberately omit remote exception text so gadget-authored strings never reach pool logs.
          thumbnailLogger.warn("overseer thumbnail capture RPC failed", {
            event: "thumbnails.pool.dispatch.failed",
            engine: "chromium",
            workspaceId: job.workspace_id,
            workpieceId: job.workpiece_id,
            laneId,
            outcome: "retryable_error",
          });
          result = { kind: "retryable_error" };
        } finally {
          this.#busyLeases.delete(leaseId);
        }

        const doneNow = Date.now();
        const currentRow = this.#sql.exec<PendingCaptureRow>(
          `SELECT workspace_id, workpiece_id, generation, requested_at, due_at, attempts, claim_id, claimed_at
           FROM pending_captures WHERE workspace_id = ? AND workpiece_id = ?`,
          job.workspace_id,
          job.workpiece_id,
        ).toArray()[0];

        if (!currentRow || currentRow.claim_id !== claimId) {
          if (result.kind === "browser_dead") {
            this.#recordInfraBackoff(doneNow);
            break;
          }
          continue;
        }

        const newerGenerationQueued = currentRow.generation > job.generation;
        if (result.kind === "captured" || result.kind === "unchanged" || result.kind === "skip" ||
            result.kind === "non_capturable" || result.kind === "busy") {
          if (result.kind === "captured" || result.kind === "unchanged") {
            this.#sql.exec(`UPDATE scheduler_state SET infra_error_streak = 0 WHERE id = 1`);
          }
          // Delete ONLY when no newer generation arrived while this capture ran (and for `busy`,
          // drop the row cleanly without polling every 5s: releasing the mutable hold re-enqueues).
          if (newerGenerationQueued) {
            this.#sql.exec(
              `UPDATE pending_captures SET claim_id = NULL, claimed_at = NULL
               WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ?`,
              job.workspace_id,
              job.workpiece_id,
              claimId,
            );
          } else {
            this.#sql.exec(
              `DELETE FROM pending_captures
               WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ? AND generation = ?`,
              job.workspace_id,
              job.workpiece_id,
              claimId,
              job.generation,
            );
          }
        } else if (result.kind === "retarget") {
          // Preserve any even-newer generation's due_at/attempts already queued while releasing claim.
          if (currentRow.generation >= result.generation) {
            this.#sql.exec(
              `UPDATE pending_captures SET claim_id = NULL, claimed_at = NULL
               WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ?`,
              job.workspace_id,
              job.workpiece_id,
              claimId,
            );
          } else {
            this.#sql.exec(
              `UPDATE pending_captures
               SET generation = ?, due_at = ?, attempts = 0, claim_id = NULL, claimed_at = NULL
               WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ?`,
              result.generation,
              result.dueAt,
              job.workspace_id,
              job.workpiece_id,
              claimId,
            );
          }
        } else if (result.kind === "browser_dead") {
          // Infrastructure loss: release claim without burning gadget attempts, apply infra backoff,
          // and retire this browser session immediately.
          this.#sql.exec(
            `UPDATE pending_captures SET claim_id = NULL, claimed_at = NULL
             WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ?`,
            job.workspace_id,
            job.workpiece_id,
            claimId,
          );
          this.#recordInfraBackoff(doneNow);
          break;
        } else {
          // Retryable failure: never charge an old failure against a newer generation already queued.
          if (newerGenerationQueued) {
            this.#sql.exec(
              `UPDATE pending_captures SET claim_id = NULL, claimed_at = NULL
               WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ?`,
              job.workspace_id,
              job.workpiece_id,
              claimId,
            );
          } else {
            const nextAttempts = currentRow.attempts + 1;
            if (nextAttempts >= THUMBNAIL_MAX_ATTEMPTS) {
              const deleted = this.#sql.exec(
                `DELETE FROM pending_captures
                 WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ? AND generation = ?`,
                job.workspace_id,
                job.workpiece_id,
                claimId,
                job.generation,
              );
              if (deleted.rowsWritten > 0) {
                try {
                  const overseer = this.ctx.exports.OverseerDurableObject.get(
                    this.ctx.exports.OverseerDurableObject.idFromString(job.workspace_id),
                  );
                  await overseer.markThumbnailFailed(job.workpiece_id, job.generation);
                } catch {
                  // Best-effort; Overseer remains safe without failure suppression.
                }
              }
            } else {
              const backoffMs = EAGER_DEBOUNCE_MS * (2 ** (nextAttempts - 1));
              this.#sql.exec(
                `UPDATE pending_captures
                 SET attempts = ?, due_at = ?, claim_id = NULL, claimed_at = NULL
                 WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ? AND generation = ?`,
                nextAttempts,
                doneNow + backoffMs,
                job.workspace_id,
                job.workpiece_id,
                claimId,
                job.generation,
              );
            }
          }
        }
        // Wake the scheduler after every capture so bursts can scale up without waiting for lane exit.
        this.#kickScheduler();
      }
    } finally {
      this.#closingLeases.add(leaseId);
      try {
        this.#sql.exec(
          `UPDATE lanes SET state = 'closing' WHERE lane_id = ? AND lease_id = ?`,
          laneId,
          leaseId,
        );
        if (binding) {
          try {
            const status = await closeBrowserSessionById(binding, sessionId);
            if (status === "closed") {
              this.#sql.exec(
                `DELETE FROM lanes WHERE lane_id = ? AND lease_id = ? AND session_id = ?`,
                laneId,
                leaseId,
                sessionId,
              );
            } else {
              const list = await sessions(binding).catch(() => undefined);
              if (list && !list.some(s => s.sessionId === sessionId)) {
                this.#sql.exec(
                  `DELETE FROM lanes WHERE lane_id = ? AND lease_id = ? AND session_id = ?`,
                  laneId,
                  leaseId,
                  sessionId,
                );
              }
            }
          } catch {
            // Remains 'closing' for alarm reconciliation.
          }
        } else {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, laneId, leaseId);
        }
      } finally {
        this.#closingLeases.delete(leaseId);
      }
      thumbnailLogger.info("thumbnail browser lane closed", {
        event: "thumbnails.pool.lane.closed",
        engine: "chromium",
        laneId,
        activeLanes: Math.max(0, this.#activeLaneLoops.size - 1),
      });
    }
  }

  #armNextAlarm(): void {
    const now = Date.now();
    const state = this.#readSchedulerState();
    const lanes = this.#listLanes();
    const maxLanes = this.#configuredMaxLanes();
    const deadlines: number[] = [];

    // 1. Scale-up wake ONLY when unclaimed due work exists AND active/acquiring lanes < desiredLanes
    // AND a lane slot is actually available.
    const boundedDue = this.#countBoundedDue(now, maxLanes * SCALE_UP_DEPTH_PER_LANE);
    const activeOrAcquiring = lanes.filter(l => l.state === "active" || l.state === "acquiring").length;
    const desired = this.#computeDesiredLanes(boundedDue, this.#busyLeases.size, maxLanes);
    if (boundedDue > 0 && activeOrAcquiring < desired && lanes.length < maxLanes) {
      deadlines.push(Math.max(now, state.next_acquire_allowed_at, state.quota_blocked_until));
    }

    // 2. Independent recovery deadlines (always scheduled even when every slot is occupied).
    for (const lane of lanes) {
      if (lane.state === "closing") {
        deadlines.push(now + CLOSING_RETRY_MS);
      } else if (lane.state === "acquiring" && lane.unknown_acquire_until !== null) {
        deadlines.push(lane.unknown_acquire_until);
      }
    }
    const earliestClaimed = this.#sql.exec<{ claimed_at: number }>(
      `SELECT claimed_at FROM pending_captures WHERE claim_id IS NOT NULL ORDER BY claimed_at ASC LIMIT 1`,
    ).toArray()[0];
    if (earliestClaimed) {
      deadlines.push(earliestClaimed.claimed_at + CLAIM_LEASE_MS);
    }

    // 3. Earliest future unclaimed due job (e.g. debounced or cooldown-deferred work).
    const earliestFuture = this.#sql.exec<{ due_at: number }>(
      `SELECT due_at FROM pending_captures WHERE claim_id IS NULL AND due_at > ? ORDER BY due_at ASC LIMIT 1`,
      now,
    ).toArray()[0];
    if (earliestFuture) {
      deadlines.push(Math.max(earliestFuture.due_at, state.quota_blocked_until));
    }

    if (deadlines.length === 0) {
      this.#scheduledAlarm = undefined;
      this.ctx.storage.deleteAlarm();
    } else {
      const earliest = Math.min(...deadlines);
      this.#scheduledAlarm = earliest;
      this.ctx.storage.setAlarm(earliest);
    }
  }
}
