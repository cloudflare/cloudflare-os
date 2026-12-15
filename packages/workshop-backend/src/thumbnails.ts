import { createLogger } from "@gadgets/observability/logger";
import type { WorkpieceId } from "@gadgets/workshop-shared/api";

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

/** Maximum sequential Kitesurf captures executed in one workspace drain pass. */
export const KITESURF_SHOTS_PER_PASS = 3;

/** Claim expiry lease for per-workspace Kitesurf captures (recovers crashed DO alarms). */
export const KITESURF_CLAIM_LEASE_MS = 60_000;

const CACHE_ORIGIN = "https://thumbnails.cfos.internal";
const CONTENT_TYPE_WEBP = "image/webp";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

type ThumbnailLogFields = {
  event?: string;
  engine?: "kitesurf" | "chromium-dev-fallback";
  workspaceId?: string;
  workpieceId?: WorkpieceId;
  queueWaitMs?: number;
  connectMs?: number;
  renderMs?: number;
  r2PutMs?: number;
  bytesLight?: number;
  bytesDark?: number;
  width?: number;
  height?: number;
  hasDark?: boolean;
  outcome?: string;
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

/** Classifies a Browser Run / Kitesurf quota error into a backoff deadline without consuming retries. */
export function classifyKitesurfQuotaError(
  error: unknown,
  now: number,
  consecutiveQuotaHits: number,
): { quota: boolean; blockedUntil: number } {
  const message = error instanceof Error ? error.message : String(error);
  if (/Browser time limit exceeded for today/i.test(message)) {
    return { quota: true, blockedUntil: nextUtcMidnight(now) };
  }
  if (/\b429\b|Too many requests|rate limit|code:\s*429/i.test(message)) {
    const base = Math.min(10 * 60_000, EAGER_DEBOUNCE_MS * (2 ** Math.min(5, consecutiveQuotaHits)));
    const jitter = Math.floor(Math.random() * 15_000);
    return { quota: true, blockedUntil: now + base + jitter };
  }
  return { quota: false, blockedUntil: 0 };
}

/**
 * Enforceable server-side qualification gate for Kitesurf captures.
 *
 * Kitesurf's CDP `Fetch.enable` interception fails open on verdict timeout and rejects
 * `cf-brapi-guardrails`, so normal workspaces stay disabled by default until a verified deny-all
 * egress boundary is established. During preview A/B benchmarks, `KITESURF_THUMBNAIL_WORKSPACES`
 * explicitly allowlists synthetic benchmark workspace IDs (or `"*"` only after qualification).
 */
export function isKitesurfWorkspaceAllowed(
  env: Pick<Cloudflare.Env, "KITESURF_THUMBNAIL_WORKSPACES">,
  workspaceId: string,
): boolean {
  const raw = env.KITESURF_THUMBNAIL_WORKSPACES?.trim();
  if (!raw) return false;
  // Explicit synthetic workspace IDs only (no wildcard) until Kitesurf has fail-closed egress.
  return raw.split(",").some(entry => entry.trim() === workspaceId);
}
