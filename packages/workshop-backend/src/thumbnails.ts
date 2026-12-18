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

/** Fast debounce for a brand-new gadget's first-ever capture right after mergeChanges lands. */
export const FIRST_CAPTURE_DEBOUNCE_MS = 2_000;

/** Quiet period after an edit before debounced eager capture runs on subsequent edits. */
export const EAGER_DEBOUNCE_MS = 30_000;

/** Maximum wait from first edit before debounced eager capture runs despite continuous activity. */
export const EAGER_MAX_WAIT_MS = 120_000;

/** Upload reservation lifetime in `OverseerStorage.pendingThumbnailUploads` (fences late commits). */
export const UPLOAD_CLAIM_TTL_MS = 90_000;

/** Maximum capture attempts per generation before suppressing retries until the next edit. */
export const THUMBNAIL_MAX_ATTEMPTS = 3;
/** Maximum browser-replacement (`browser_dead`) retries per queued job before dropping stale demand. */
const MAX_INFRA_ATTEMPTS = 5;
/** Drop unrefreshed queued demand after 30 minutes so persistent limits()/acquire() outages do not loop forever. */
const DEMAND_TTL_MS = 30 * 60_000;

const CLAIM_LEASE_MS = 60_000;
/** Strictly below CLAIM_LEASE_MS so live slot timeouts resolve and apply backoff before lease reclaim. */
const SLOT_RPC_TIMEOUT_MS = CLAIM_LEASE_MS - 5_000;
const DEFAULT_MAX_LANES = 16;
/**
 * Maximum concurrent incognito BrowserContexts per acquired Chromium lane. Each capture opens
 * its own isolated context on the shared sessionId; any unclean teardown retires the lane.
 */
const SLOTS_PER_LANE = 4;
const SCALE_UP_DEPTH_PER_LANE = SLOTS_PER_LANE;
const MIN_ACQUIRE_INTERVAL_MS = 400;
const SCALE_DOWN_HYSTERESIS_MS = 15_000;
/** Keep only Lane 0 warm briefly after clean idle so follow-up captures avoid cold container boot. */
const WARM_LANE0_IDLE_MS = 45_000;
const DEFAULT_KEEP_ALIVE_MS = 60_000;
const LANE0_KEEP_ALIVE_MS = 75_000;
const UNKNOWN_ACQUIRE_MARGIN_MS = 5_000;
const CLOSING_RETRY_MS = 5_000;
const QUOTA_TRANSIENT_BACKOFF_MS = 60_000;
const INFRA_BASE_BACKOFF_MS = 5_000;
const INFRA_MAX_BACKOFF_MS = 60_000;
const ALARM_BUDGET_MS = 10 * 60_000;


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
 * Reads a private WebP thumbnail directly from `BLUEPRINT_CONTENT` R2 (never retaining private
 * screenshots in unpurgeable per-PoP `caches.default` after deletion). Callers MUST authorize
 * the requesting user before invoking this helper.
 */
export async function readOutputThumbnail(
  env: Pick<Cloudflare.Env, "BLUEPRINT_CONTENT">,
  workspaceId: string,
  workpieceId: WorkpieceId,
  captureId: string,
  dark?: boolean,
): Promise<Uint8Array | null> {
  const key = outputThumbnailR2Key(workspaceId, workpieceId, captureId, dark);
  const object = await env.BLUEPRINT_CONTENT.get(key);
  if (!object) return null;
  return new Uint8Array(await object.arrayBuffer());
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
  | { kind: "non_capturable"; browserDead?: true }
  | { kind: "blank_frame" }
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

/** Bounds a Browser Run control-plane call so a stalled RPC cannot wedge the pool scheduler or alarm(). */
async function withControlTimeout<T>(op: Promise<T>, timeoutMs = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      op,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Browser Run control call timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function closeBrowserSessionById(binding: BrowserRun, sessionId: string): Promise<"closing" | "closed"> {
  if (typeof binding.closeSession === "function") {
    try {
      const result = await binding.closeSession(sessionId);
      return result.status;
    } catch (error) {
      // Miniflare wraps the binding in an RPC Proxy where `typeof binding.closeSession === "function"`
      // is true even though calling it throws a missing-method error; fall back to HTTP DELETE only
      // for that case while propagating real close failures to reconciliation.
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.includes("does not implement the method")) throw error;
    }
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
  blank_attempts: number;
  infra_attempts: number;
  claim_id: string | null;
  claimed_at: number | null;
};

type LaneRow = {
  lane_id: number;
  lease_id: string;
  state: "acquiring" | "active" | "idle" | "closing";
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

type LiveLane = {
  laneId: number;
  leaseId: string;
  sessionId: string;
  startedAt: number;
  inFlight: number;
  retiring: boolean;
  deadRecorded: boolean;
  closing: boolean;
};

/**
 * Deployment-wide pack-first auto-scaling Chromium session pool.
 *
 * Owns only the deduplicated SQLite demand queue and Browser Run session leases (`acquire` /
 * `closeSession` by ID). Each active Chromium lane runs up to `SLOTS_PER_LANE` concurrent
 * incognito `BrowserContext` captures inside separate workspace `OverseerDurableObject`s, packing
 * traffic into the lowest active lanes so upper lanes drain to zero and close while Lane 0 stays
 * briefly warm (`WARM_LANE0_IDLE_MS`) to eliminate cold-start latency.
 */
export class ThumbnailPoolDurableObject extends DurableObject<Cloudflare.Env> {
  #sql: SqlStorage;
  #instanceRunId = crypto.randomUUID();
  #schedulerPromise?: Promise<void>;
  #schedulerRescan = false;
  #wakeAlarm?: () => void;
  // Live lane state and active slot promises are keyed by `leaseId` so late cleanups can never
  // clobber a newly acquired lane reusing the same numeric `lane_id`.
  #liveLanes = new Map<string, LiveLane>();
  #activeSlots = new Set<Promise<void>>();
  #liveClaimIds = new Set<string>();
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
        blank_attempts INTEGER NOT NULL DEFAULT 0,
        infra_attempts INTEGER NOT NULL DEFAULT 0,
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
    for (const col of ["infra_attempts", "blank_attempts"]) {
      try {
        this.#sql.exec(`ALTER TABLE pending_captures ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
      } catch {
        // Column already exists on fresh or migrated tables.
      }
    }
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
      `SELECT workspace_id, workpiece_id, generation, requested_at, due_at, attempts, blank_attempts, infra_attempts, claim_id, claimed_at
       FROM pending_captures WHERE workspace_id = ? AND workpiece_id = ?`,
      workspaceId,
      workpieceId,
    ).toArray()[0];

    let effectiveRowDue = clampedDue;
    if (!existing) {
      this.#sql.exec(
        `INSERT INTO pending_captures (workspace_id, workpiece_id, generation, requested_at, due_at, attempts, blank_attempts, infra_attempts)
         VALUES (?, ?, ?, ?, ?, 0, 0, 0)`,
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
         SET generation = ?, requested_at = ?, due_at = ?, attempts = 0, blank_attempts = 0, infra_attempts = 0
         WHERE workspace_id = ? AND workpiece_id = ?`,
        generation,
        now,
        clampedDue,
        workspaceId,
        workpieceId,
      );
    } else if (generation === existing.generation) {
      // Fresh demand refreshes the demand TTL and resets infra_attempts; pull forward ordinary
      // debounce/cooldown, never an active retry backoff (`attempts > 0 || blank_attempts > 0`).
      if (existing.attempts === 0 && existing.blank_attempts === 0 && clampedDue < existing.due_at && !existing.claim_id) {
        this.#sql.exec(
          `UPDATE pending_captures SET requested_at = ?, due_at = ?, infra_attempts = 0
           WHERE workspace_id = ? AND workpiece_id = ? AND claim_id IS NULL AND attempts = 0 AND blank_attempts = 0`,
          now,
          clampedDue,
          workspaceId,
          workpieceId,
        );
      } else {
        this.#sql.exec(
          `UPDATE pending_captures SET requested_at = ?, infra_attempts = 0
           WHERE workspace_id = ? AND workpiece_id = ?`,
          now,
          workspaceId,
          workpieceId,
        );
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
    const activeSlotsCapacity = Math.max(1, this.#liveLanes.size * SLOTS_PER_LANE);
    const estDrainMs = Math.max(
      2_000,
      Math.min(30_000, Math.ceil(boundedDue / activeSlotsCapacity) * 1_500),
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
    let busyLanes = 0;
    for (const lane of this.#liveLanes.values()) {
      if (lane.inFlight > 0) busyLanes++;
    }
    return {
      pendingUnclaimed: unclaimed,
      pendingClaimed: claimed,
      activeLanes: lanes.filter(l => l.state === "active" || l.state === "idle").length,
      acquiringLanes: lanes.filter(l => l.state === "acquiring").length,
      closingLanes: lanes.filter(l => l.state === "closing").length,
      busyLanes,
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
        // Only hold the alarm open while capture slots are actively executing or a short scale-up
        // pace timer is imminent; idle warm standby Lane 0 relies on the durable alarm instead.
        const hasActiveWork = this.#activeSlots.size > 0;
        if (!hasActiveWork && (nextDelayMs === null || nextDelayMs > 2_000)) {
          break;
        }

        const waiters: Promise<void>[] = [...this.#activeSlots.values()];
        const { promise: woken, resolve: onWake } = Promise.withResolvers<void>();
        this.#wakeAlarm = onWake;
        waiters.push(woken);

        // Always arm a bounded timer so a stalled workspace RPC or R2 publication cannot hang the
        // alarm past ALARM_BUDGET_MS or prevent reclaiming an expired 60s claim lease.
        const capDelay = Math.max(0, Math.min(deadlineAt - now, nextDelayMs ?? (deadlineAt - now)));
        const { promise: timed, resolve: onTimer } = Promise.withResolvers<void>();
        const timer = setTimeout(onTimer, capDelay);
        waiters.push(timed);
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
    const activeOrAcquiring = lanes.filter(l => l.state === "active" || l.state === "idle" || l.state === "acquiring").length;
    const desired = this.#computeDesiredLanes(boundedDue, this.#totalInFlight(), maxLanes);

    const targets: number[] = [];
    if (boundedDue > 0 && activeOrAcquiring < desired && lanes.length < maxLanes) {
      const acquireAt = Math.max(now, state.next_acquire_allowed_at, state.quota_blocked_until);
      if (acquireAt - now <= 5_000) targets.push(acquireAt);
    }
    const earliestClaimed = this.#sql.exec<{ claimed_at: number }>(
      `SELECT claimed_at FROM pending_captures WHERE claim_id IS NOT NULL ORDER BY claimed_at ASC LIMIT 1`,
    ).toArray()[0];
    if (earliestClaimed) {
      targets.push(earliestClaimed.claimed_at + CLAIM_LEASE_MS);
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

  #totalInFlight(): number {
    let total = 0;
    for (const lane of this.#liveLanes.values()) total += lane.inFlight;
    return total;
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
    // 1. Recover abandoned claims from crashed DO instances; claims owned by a live slot in this
    // isolate are released by #executeSlot's SLOT_RPC_TIMEOUT_MS with proper retry/backoff.
    const expiredClaims = this.#sql.exec<{ workspace_id: string; workpiece_id: number; claim_id: string }>(
      `SELECT workspace_id, workpiece_id, claim_id FROM pending_captures
       WHERE claim_id IS NOT NULL AND claimed_at <= ?`,
      now - CLAIM_LEASE_MS,
    ).toArray();
    for (const row of expiredClaims) {
      if (this.#liveClaimIds.has(row.claim_id)) continue;
      this.#sql.exec(
        `UPDATE pending_captures SET claim_id = NULL, claimed_at = NULL
         WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ?`,
        row.workspace_id,
        row.workpiece_id,
        row.claim_id,
      );
    }

    // 2. Recover persisted leases left behind by a previous DO instance (never touch live lanes
    // owned by this instance's `#instanceRunId`).
    if (!this.#recoveredOnWake) {
      this.#recoveredOnWake = true;
      for (const lane of this.#listLanes()) {
        if (lane.owner_run_id === this.#instanceRunId) continue;
        if (lane.state === "idle" && lane.lane_id === 0 && lane.session_id) {
          // Confirmed-idle Lane 0 survived normal DO hibernation cleanly with zero active contexts:
          // adopt it if still within the warm window, otherwise close it cleanly.
          if (now - lane.last_busy_at < WARM_LANE0_IDLE_MS) {
            this.#sql.exec(
              `UPDATE lanes SET owner_run_id = ? WHERE lane_id = ? AND lease_id = ?`,
              this.#instanceRunId,
              lane.lane_id,
              lane.lease_id,
            );
            this.#liveLanes.set(lane.lease_id, {
              laneId: lane.lane_id,
              leaseId: lane.lease_id,
              sessionId: lane.session_id,
              startedAt: lane.started_at,
              inFlight: 0,
              retiring: false,
              deadRecorded: false,
              closing: false,
            });
          } else {
            this.#sql.exec(
              `UPDATE lanes SET state = 'closing', owner_run_id = ? WHERE lane_id = ? AND lease_id = ?`,
              this.#instanceRunId,
              lane.lane_id,
              lane.lease_id,
            );
          }
        } else if ((lane.state === "active" || lane.state === "idle") && lane.session_id) {
          // Interrupted active session (unconfirmed context cleanup) or non-0 idle row: retire.
          this.#sql.exec(
            `UPDATE lanes SET state = 'closing', owner_run_id = ? WHERE lane_id = ? AND lease_id = ?`,
            this.#instanceRunId,
            lane.lane_id,
            lane.lease_id,
          );
        } else if (lane.state === "acquiring") {
          const requestedKeepAlive = lane.lane_id === 0 ? LANE0_KEEP_ALIVE_MS : DEFAULT_KEEP_ALIVE_MS;
          const until = lane.unknown_acquire_until ?? (lane.started_at + requestedKeepAlive + UNKNOWN_ACQUIRE_MARGIN_MS);
          this.#sql.exec(
            `UPDATE lanes SET owner_run_id = ?, unknown_acquire_until = ? WHERE lane_id = ? AND lease_id = ?`,
            this.#instanceRunId,
            until,
            lane.lane_id,
            lane.lease_id,
          );
        } else if ((lane.state === "active" || lane.state === "idle") && !lane.session_id) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, lane.lane_id, lane.lease_id);
        }
      }
    }

    // 2b. Drop unrefreshed queued demand past DEMAND_TTL_MS so persistent limits()/acquire()
    // failures cannot keep waking the pool forever after the viewer leaves Library.
    this.#sql.exec(
      `DELETE FROM pending_captures WHERE claim_id IS NULL AND requested_at < ?`,
      now - DEMAND_TTL_MS,
    );

    const binding = this.env.BROWSER;
    if (!binding) return;

    // 3. Dispatch due work into already-open healthy lanes first so a slow reconciliation call on
    // another lease never delays usable browsers.
    this.#dispatchAndRetireLiveLanes();

    // 4. Reconcile orphaned or failed closing lanes and expired unknown-acquire reservations with
    // bounded control-plane timeouts so a stalled Browser Run call cannot stall alarm().
    await this.#reconcileClosingAndUnknownLanes(binding);
    this.#dispatchAndRetireLiveLanes();

    // 5. Scale up pack-first (lowest unused lane_id) while work still exceeds open-lane capacity.
    for (;;) {
      const tickNow = Date.now();
      const state = this.#readSchedulerState();
      if (tickNow < state.quota_blocked_until || tickNow < state.next_acquire_allowed_at) break;

      const maxLanes = this.#configuredMaxLanes();
      const boundedDue = this.#countBoundedDue(tickNow, maxLanes * SCALE_UP_DEPTH_PER_LANE);
      if (boundedDue === 0) break;

      const lanes = this.#listLanes();
      const activeOrAcquiring = lanes.filter(l => l.state === "active" || l.state === "idle" || l.state === "acquiring");
      const desired = this.#computeDesiredLanes(boundedDue, this.#totalInFlight(), maxLanes);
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
      const requestedKeepAlive = nextLaneId === 0 ? LANE0_KEEP_ALIVE_MS : DEFAULT_KEEP_ALIVE_MS;
      const unknownWindowMs = requestedKeepAlive + UNKNOWN_ACQUIRE_MARGIN_MS;
      let acquireDispatchedAt = tickNow;
      this.#sql.exec(
        `INSERT INTO lanes (lane_id, lease_id, state, owner_run_id, session_id, started_at, last_busy_at, unknown_acquire_until)
         VALUES (?, ?, 'acquiring', ?, NULL, ?, ?, NULL)`,
        nextLaneId,
        leaseId,
        this.#instanceRunId,
        tickNow,
        tickNow,
      );
      this.#armRecoveryBackstop(tickNow + unknownWindowMs);

      let acquired: { sessionId: string } | undefined;
      let acquireOp: Promise<{ sessionId: string }> | undefined;
      try {
        const limitInfo = await withControlTimeout(limits(binding), 5_000);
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
        const refreshedDesired = this.#computeDesiredLanes(refreshedDue, this.#totalInFlight(), refreshedMaxLanes);
        const activeCountNow = this.#listLanes().filter(l => l.state === "active" || l.state === "idle").length;
        if (refreshedDue === 0 || activeCountNow >= refreshedDesired) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          break;
        }

        const paceState = this.#readSchedulerState();
        if (postLimitsNow < paceState.next_acquire_allowed_at || postLimitsNow < paceState.quota_blocked_until) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          break;
        }

        // Persist acquire dispatch time & unknown-acquire window synchronously BEFORE calling
        // acquire() so a DO reset mid-acquire recovers from the true dispatch timestamp.
        const acquireStart = Date.now();
        acquireDispatchedAt = acquireStart;
        this.#sql.exec(
          `UPDATE scheduler_state SET next_acquire_allowed_at = ? WHERE id = 1`,
          acquireStart + MIN_ACQUIRE_INTERVAL_MS,
        );
        this.#sql.exec(
          `UPDATE lanes SET started_at = ?, unknown_acquire_until = ? WHERE lane_id = ? AND lease_id = ?`,
          acquireStart,
          acquireStart + unknownWindowMs,
          nextLaneId,
          leaseId,
        );
        this.#armRecoveryBackstop(acquireStart + unknownWindowMs);
        acquireOp = acquire(binding, {
          keep_alive: requestedKeepAlive,
          guardrails: { allowedDomains: [] },
        });
        acquired = await withControlTimeout(acquireOp, 15_000);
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
        } else if (acquireOp && error instanceof Error && error.message === "Browser Run control call timed out") {
          // Preserve the durable acquiring reservation until unknown_acquire_until; if the late
          // acquire resolves, transition it to 'closing' fenced by lease_id so confirmed closes
          // release the lane immediately and unconfirmed closes retry through reconciliation.
          const lateAcquire = acquireOp;
          const lateLaneId = nextLaneId;
          const lateLeaseId = leaseId;
          this.ctx.waitUntil((async () => {
            try {
              const { sessionId } = await lateAcquire;
              this.#sql.exec(
                `UPDATE lanes SET state = 'closing', session_id = ?, unknown_acquire_until = NULL
                 WHERE lane_id = ? AND lease_id = ? AND state = 'acquiring'`,
                sessionId,
                lateLaneId,
                lateLeaseId,
              );
              this.#closingLeases.add(lateLeaseId);
              try {
                const status = await withControlTimeout(closeBrowserSessionById(binding, sessionId), 5_000);
                if (status === "closed") {
                  this.#sql.exec(
                    `DELETE FROM lanes WHERE lane_id = ? AND lease_id = ? AND session_id = ?`,
                    lateLaneId,
                    lateLeaseId,
                    sessionId,
                  );
                }
              } finally {
                this.#closingLeases.delete(lateLeaseId);
                this.#kickScheduler();
              }
            } catch {
              // Late acquire rejected; reservation expires via unknown_acquire_until.
            }
          })());
          this.#recordInfraBackoff(errNow);
        } else if (isDefiniteAcquireRefusal(error)) {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          this.#sql.exec(
            `UPDATE scheduler_state SET quota_blocked_until = MAX(quota_blocked_until, ?) WHERE id = 1`,
            errNow + QUOTA_TRANSIENT_BACKOFF_MS,
          );
        } else if (!acquireOp) {
          // Failed or timed out before acquire() was ever dispatched (e.g. limits() timeout):
          // no browser could have been created, so free the lane slot immediately.
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, nextLaneId, leaseId);
          this.#recordInfraBackoff(errNow);
        } else {
          // Ambiguous transport error after acquire() was dispatched: retain reservation across
          // requested keep_alive + margin.
          this.#sql.exec(
            `UPDATE lanes SET unknown_acquire_until = ? WHERE lane_id = ? AND lease_id = ?`,
            Math.max(errNow, acquireDispatchedAt) + unknownWindowMs,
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
        const nowActive = Date.now();
        this.#liveLanes.set(leaseId, {
          laneId: nextLaneId,
          leaseId,
          sessionId: acquired.sessionId,
          startedAt: nowActive,
          inFlight: 0,
          retiring: false,
          deadRecorded: false,
          closing: false,
        });
        this.#dispatchAndRetireLiveLanes();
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

  /** Marks a lane retiring on dead browser and increments infra backoff at most ONCE per lane. */
  #retireDeadLane(lane: LiveLane, now: number): void {
    lane.retiring = true;
    if (!lane.deadRecorded) {
      lane.deadRecorded = true;
      this.#recordInfraBackoff(now);
    }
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
        const list = await withControlTimeout(sessions(binding));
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
        const status = await withControlTimeout(closeBrowserSessionById(binding, lane.session_id));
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
      } else {
        // Back off failed reconciliation so neither the scheduler nor #armNextAlarm() spins on a
        // past timestamp during a Browser Run outage.
        this.#sql.exec(
          `UPDATE lanes SET unknown_acquire_until = ?
           WHERE lane_id = ? AND lease_id = ? AND state = 'acquiring' AND unknown_acquire_until <= ?`,
          now + CLOSING_RETRY_MS,
          lane.lane_id,
          lane.lease_id,
          now,
        );
      }
    }
  }

  /**
   * Pack-first multi-slot dispatcher: fills lowest-index active lanes up to `SLOTS_PER_LANE`
   * concurrent incognito contexts before higher lanes take work, and closes idle excess lanes
   * (keeping only Lane 0 warm for `WARM_LANE0_IDLE_MS` to eliminate cold-start latency).
   */
  #dispatchAndRetireLiveLanes(): void {
    const now = Date.now();
    const maxLanes = this.#configuredMaxLanes();
    const laneRowsByLease = new Map(this.#listLanes().map(l => [l.lease_id, l]));
    const sorted = [...this.#liveLanes.values()].toSorted((a, b) => a.laneId - b.laneId);
    if (sorted.length === 0) return;

    // Compute due depth and total in-flight ONCE per synchronous pass and adjust incrementally.
    let remainingDue = this.#countBoundedDue(now, maxLanes * SCALE_UP_DEPTH_PER_LANE);
    let totalInFlight = this.#totalInFlight();
    const desiredLanes = this.#computeDesiredLanes(remainingDue, totalInFlight, maxLanes);

    // Pack and scale down by USABLE lane rank (ignoring retiring lanes) so a retiring Lane 0 never
    // causes a healthy Lane 1 to be closed while work is still waiting.
    let usableRank = 0;
    for (const lane of sorted) {
      if (lane.closing) continue;
      if (lane.retiring) {
        if (lane.inFlight === 0) this.#closeLiveLane(lane);
        continue;
      }

      const rank = usableRank++;
      const excessUpperLane = rank >= desiredLanes && now - lane.startedAt >= SCALE_DOWN_HYSTERESIS_MS;
      if (remainingDue > 0 && !excessUpperLane) {
        while (lane.inFlight < SLOTS_PER_LANE && remainingDue > 0) {
          const job = this.#sql.exec<PendingCaptureRow>(
            `SELECT workspace_id, workpiece_id, generation, requested_at, due_at, attempts, blank_attempts, infra_attempts, claim_id, claimed_at
             FROM pending_captures
             WHERE claim_id IS NULL AND due_at <= ?
             ORDER BY due_at ASC, requested_at ASC
             LIMIT 1`,
            now,
          ).toArray()[0];
          if (!job) {
            remainingDue = 0;
            break;
          }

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
          lane.inFlight += 1;
          remainingDue = Math.max(0, remainingDue - 1);
          totalInFlight += 1;
          const row = laneRowsByLease.get(lane.leaseId);
          if (row) {
            row.state = "active";
            row.last_busy_at = now;
          }
          // Transition confirmed-idle -> active synchronously BEFORE external capture I/O.
          this.#sql.exec(
            `UPDATE lanes SET state = 'active', last_busy_at = ? WHERE lane_id = ? AND lease_id = ?`,
            now,
            lane.laneId,
            lane.leaseId,
          );
          this.#startSlotExecution(lane, job, claimId, now);
        }
      }

      if (lane.inFlight === 0) {
        const shouldRetireUpper = lane.laneId >= 1 && (
          remainingDue === 0 || (rank >= desiredLanes && now - lane.startedAt >= SCALE_DOWN_HYSTERESIS_MS)
        );
        const lastBusyAt = laneRowsByLease.get(lane.leaseId)?.last_busy_at ?? lane.startedAt;
        const lane0IdleExpired = lane.laneId === 0 && remainingDue === 0 &&
          (now - lastBusyAt >= WARM_LANE0_IDLE_MS);
        if (shouldRetireUpper || lane0IdleExpired) {
          this.#closeLiveLane(lane);
        } else if (lane.laneId === 0 && laneRowsByLease.get(lane.leaseId)?.state === "active") {
          // Persist confirmed-idle state so DO hibernation can safely adopt this clean standby browser.
          this.#sql.exec(
            `UPDATE lanes SET state = 'idle' WHERE lane_id = ? AND lease_id = ? AND state = 'active'`,
            lane.laneId,
            lane.leaseId,
          );
        }
      }
    }
  }

  #startSlotExecution(lane: LiveLane, job: PendingCaptureRow, claimId: string, claimedAt: number): void {
    this.#liveClaimIds.add(claimId);
    const slotPromise = this.#executeSlot(lane, job, claimId, claimedAt).finally(() => {
      this.#liveClaimIds.delete(claimId);
      lane.inFlight = Math.max(0, lane.inFlight - 1);
      const nextState = lane.laneId === 0 && lane.inFlight === 0 && !lane.retiring && !lane.closing
        ? "idle"
        : "active";
      this.#sql.exec(
        `UPDATE lanes SET state = ?, last_busy_at = ? WHERE lane_id = ? AND lease_id = ? AND state IN ('active', 'idle')`,
        nextState,
        Date.now(),
        lane.laneId,
        lane.leaseId,
      );
      this.#activeSlots.delete(slotPromise);
      this.#wakeAlarm?.();
      this.#kickScheduler();
    });
    this.#activeSlots.add(slotPromise);
    this.ctx.waitUntil(slotPromise.catch(error => {
      thumbnailLogger.warn("thumbnail capture slot terminated with error", {
        event: "thumbnails.pool.lane.failed",
        engine: "chromium",
        laneId: lane.laneId,
        error,
      });
    }));
  }

  async #executeSlot(lane: LiveLane, job: PendingCaptureRow, claimId: string, claimedAt: number): Promise<void> {
    const queueWaitMs = Math.max(0, claimedAt - job.due_at);
    let result: OverseerThumbnailCaptureResult;
    try {
      // Fresh DO stub per request (never cached across calls per REVIEW.md).
      const overseer = this.ctx.exports.OverseerDurableObject.get(
        this.ctx.exports.OverseerDurableObject.idFromString(job.workspace_id),
      );
      // Bound the slot RPC by CLAIM_LEASE_MS so a stalled workspace/R2 call frees `lane.inFlight`
      // and retires the unconfirmed browser lane instead of wedging healthy workspaces.
      let slotTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        result = await Promise.race([
          overseer.captureOutputThumbnail(
            job.workpiece_id,
            job.generation,
            claimId,
            lane.sessionId,
            queueWaitMs,
          ),
          new Promise<never>((_, reject) => {
            slotTimer = setTimeout(() => reject(new Error("Thumbnail slot RPC timed out")), SLOT_RPC_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(slotTimer);
      }
    } catch {
      // Overseer reset/exception left BrowserContext cleanup unconfirmed (Puppeteer does not set
      // disposeOnDetach): retire this lane after sibling slots finish so abandoned contexts cannot
      // accumulate on a warm browser, while preserving retry classification for the job.
      lane.retiring = true;
      // Deliberately omit remote exception text so gadget-authored strings never reach pool logs.
      thumbnailLogger.warn("overseer thumbnail capture RPC failed", {
        event: "thumbnails.pool.dispatch.failed",
        engine: "chromium",
        workspaceId: job.workspace_id,
        workpieceId: job.workpiece_id,
        laneId: lane.laneId,
        outcome: "retryable_error",
      });
      result = { kind: "retryable_error" };
    }

    const doneNow = Date.now();
    const currentRow = this.#sql.exec<PendingCaptureRow>(
      `SELECT workspace_id, workpiece_id, generation, requested_at, due_at, attempts, blank_attempts, infra_attempts, claim_id, claimed_at
       FROM pending_captures WHERE workspace_id = ? AND workpiece_id = ?`,
      job.workspace_id,
      job.workpiece_id,
    ).toArray()[0];

    if (!currentRow || currentRow.claim_id !== claimId) {
      if (result.kind === "browser_dead" || (result.kind === "non_capturable" && result.browserDead)) {
        this.#retireDeadLane(lane, doneNow);
      }
      return;
    }

    const newerGenerationQueued = currentRow.generation > job.generation;
    if (result.kind === "captured" || result.kind === "unchanged" || result.kind === "skip" ||
        result.kind === "non_capturable" || result.kind === "busy") {
      if (result.kind === "non_capturable" && result.browserDead) {
        this.#retireDeadLane(lane, doneNow);
      }
      // Never let a late sibling completion on a dead/retiring lane wipe out its infra streak.
      if ((result.kind === "captured" || result.kind === "unchanged") && !lane.retiring) {
        this.#sql.exec(`UPDATE scheduler_state SET infra_error_streak = 0 WHERE id = 1`);
      }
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
           SET generation = ?, due_at = ?, attempts = 0, blank_attempts = 0, claim_id = NULL, claimed_at = NULL
           WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ?`,
          result.generation,
          result.dueAt,
          job.workspace_id,
          job.workpiece_id,
          claimId,
        );
      }
    } else if (result.kind === "browser_dead") {
      // Bound infrastructure retries separately from gadget-failure attempts: drop unrefreshed
      // demand after MAX_INFRA_ATTEMPTS without marking `failedGeneration` so a persistent Browser
      // Run outage cannot keep launching browsers after the user leaves Library.
      const nextInfraAttempts = currentRow.infra_attempts + 1;
      if (!newerGenerationQueued && nextInfraAttempts >= MAX_INFRA_ATTEMPTS) {
        this.#sql.exec(
          `DELETE FROM pending_captures
           WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ? AND generation = ?`,
          job.workspace_id,
          job.workpiece_id,
          claimId,
          job.generation,
        );
      } else {
        this.#sql.exec(
          `UPDATE pending_captures SET claim_id = NULL, claimed_at = NULL, infra_attempts = ?
           WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ?`,
          newerGenerationQueued ? 0 : nextInfraAttempts,
          job.workspace_id,
          job.workpiece_id,
          claimId,
        );
      }
      this.#retireDeadLane(lane, doneNow);
    } else {
      if (newerGenerationQueued) {
        this.#sql.exec(
          `UPDATE pending_captures SET claim_id = NULL, claimed_at = NULL
           WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ?`,
          job.workspace_id,
          job.workpiece_id,
          claimId,
        );
      } else {
        // Track blank-frame attempts separately from transient transport/R2 errors so mixed
        // failures never permanently suppress a generation after fewer than THUMBNAIL_MAX_ATTEMPTS
        // actual blank frames.
        const isBlank = result.kind === "blank_frame";
        const nextBlankAttempts = currentRow.blank_attempts + (isBlank ? 1 : 0);
        const nextTransientAttempts = currentRow.attempts + (isBlank ? 0 : 1);
        const exhaustedBlank = isBlank && nextBlankAttempts >= THUMBNAIL_MAX_ATTEMPTS;
        const exhaustedTransient = !isBlank && nextTransientAttempts >= THUMBNAIL_MAX_ATTEMPTS;
        if (exhaustedBlank || exhaustedTransient) {
          const deleted = this.#sql.exec(
            `DELETE FROM pending_captures
             WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ? AND generation = ?`,
            job.workspace_id,
            job.workpiece_id,
            claimId,
            job.generation,
          );
          // Release the browser slot immediately before recording terminal blank failure so a slow
          // Overseer write can never occupy `lane.inFlight` past the slot deadline.
          if (exhaustedBlank && deleted.rowsWritten > 0) {
            const wsId = job.workspace_id;
            const wpId = job.workpiece_id;
            const gen = job.generation;
            this.ctx.waitUntil((async () => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              try {
                const overseer = this.ctx.exports.OverseerDurableObject.get(
                  this.ctx.exports.OverseerDurableObject.idFromString(wsId),
                );
                await Promise.race([
                  overseer.markThumbnailFailed(wpId, gen),
                  new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, 5_000);
                  }),
                ]);
              } catch {
                // Best-effort.
              } finally {
                clearTimeout(timer);
              }
            })());
          }
        } else {
          const attemptCount = isBlank ? nextBlankAttempts : nextTransientAttempts;
          const backoffMs = EAGER_DEBOUNCE_MS * (2 ** (attemptCount - 1));
          this.#sql.exec(
            `UPDATE pending_captures
             SET attempts = ?, blank_attempts = ?, due_at = ?, claim_id = NULL, claimed_at = NULL
             WHERE workspace_id = ? AND workpiece_id = ? AND claim_id = ? AND generation = ?`,
            nextTransientAttempts,
            nextBlankAttempts,
            doneNow + backoffMs,
            job.workspace_id,
            job.workpiece_id,
            claimId,
            job.generation,
          );
        }
      }
    }
  }

  #closeLiveLane(lane: LiveLane): void {
    if (lane.closing) return;
    lane.closing = true;
    lane.retiring = true;
    this.#liveLanes.delete(lane.leaseId);
    const binding = this.env.BROWSER;
    const closePromise = (async () => {
      this.#closingLeases.add(lane.leaseId);
      try {
        this.#sql.exec(
          `UPDATE lanes SET state = 'closing' WHERE lane_id = ? AND lease_id = ?`,
          lane.laneId,
          lane.leaseId,
        );
        if (binding) {
          try {
            const status = await withControlTimeout(closeBrowserSessionById(binding, lane.sessionId), 5_000);
            if (status === "closed") {
              this.#sql.exec(
                `DELETE FROM lanes WHERE lane_id = ? AND lease_id = ? AND session_id = ?`,
                lane.laneId,
                lane.leaseId,
                lane.sessionId,
              );
            } else {
              const list = await withControlTimeout(sessions(binding), 5_000).catch(() => undefined);
              if (list && !list.some(s => s.sessionId === lane.sessionId)) {
                this.#sql.exec(
                  `DELETE FROM lanes WHERE lane_id = ? AND lease_id = ? AND session_id = ?`,
                  lane.laneId,
                  lane.leaseId,
                  lane.sessionId,
                );
              }
            }
          } catch {
            // Remains 'closing' for alarm reconciliation once #closingLeases releases in finally.
          }
        } else {
          this.#sql.exec(`DELETE FROM lanes WHERE lane_id = ? AND lease_id = ?`, lane.laneId, lane.leaseId);
        }
      } finally {
        this.#closingLeases.delete(lane.leaseId);
        thumbnailLogger.info("thumbnail browser lane closed", {
          event: "thumbnails.pool.lane.closed",
          engine: "chromium",
          laneId: lane.laneId,
          activeLanes: this.#liveLanes.size,
        });
        this.#kickScheduler();
      }
    })();
    this.ctx.waitUntil(closePromise);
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
    const activeOrAcquiring = lanes.filter(l => l.state === "active" || l.state === "idle" || l.state === "acquiring").length;
    const desired = this.#computeDesiredLanes(boundedDue, this.#totalInFlight(), maxLanes);
    if (boundedDue > 0 && activeOrAcquiring < desired && lanes.length < maxLanes) {
      deadlines.push(Math.max(now, state.next_acquire_allowed_at, state.quota_blocked_until));
    }

    // 2. Independent recovery deadlines and warm Lane 0 idle expiration (derived directly from
    // durable SQLite rows so cancelForWorkspace() after hibernation never drops Lane 0's expiry).
    for (const lane of lanes) {
      if (lane.state === "closing") {
        deadlines.push(now + CLOSING_RETRY_MS);
      } else if (lane.state === "acquiring" && lane.unknown_acquire_until !== null) {
        deadlines.push(lane.unknown_acquire_until);
      } else if (lane.state === "idle" && lane.lane_id === 0) {
        deadlines.push(lane.last_busy_at + WARM_LANE0_IDLE_MS);
      }
    }
    for (const live of this.#liveLanes.values()) {
      if (live.inFlight > 0 || live.closing || live.retiring || live.laneId === 0) continue;
      deadlines.push(live.startedAt + SCALE_DOWN_HYSTERESIS_MS);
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
