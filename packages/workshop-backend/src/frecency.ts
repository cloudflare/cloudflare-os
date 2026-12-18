// Exponentially decayed visit frecency for per-user workspace and library output shortcuts.
// Pure helpers kept apart from UserDurableObject so the math and eviction bounds are easy to
// inspect and test in isolation.

import { MAX_FREQUENT_VISITS, type FrequentVisit, type VisitTarget } from "@gadgets/workshop-shared/api";
import type { VisitScoreEntry } from "./storage-schema/user-storage.js";

/** Score halves every seven days without a visit. */
export const FRECENCY_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

/** Visits to the same target within this window are coalesced so reloads do not inflate rank. */
export const VISIT_COOLDOWN_MS = 5 * 1000;

/** Default number of frequent visits returned when `limit` is omitted. */
export const DEFAULT_FREQUENT_VISITS_LIMIT = 20;

const WORKSPACE_PREFIX = "w:";
const OUTPUT_PREFIX = "o:";

/** Stable storage key for a visit target (always prefixed, never colliding with Object.prototype). */
export function visitTargetKey(target: VisitTarget): string {
  return target.kind === "workspace"
    ? `${WORKSPACE_PREFIX}${target.workspaceId}`
    : `${OUTPUT_PREFIX}${target.workspaceId}:${target.workpieceId}`;
}

/** Inverse of `visitTargetKey()`. Returns `undefined` for malformed keys. */
export function parseVisitTargetKey(key: string): VisitTarget | undefined {
  if (key.startsWith(WORKSPACE_PREFIX)) {
    const workspaceId = key.slice(WORKSPACE_PREFIX.length);
    return workspaceId ? { kind: "workspace", workspaceId } : undefined;
  }
  if (key.startsWith(OUTPUT_PREFIX)) {
    const rest = key.slice(OUTPUT_PREFIX.length);
    const sep = rest.lastIndexOf(":");
    if (sep <= 0) return undefined;
    const workspaceId = rest.slice(0, sep);
    const workpieceId = Number(rest.slice(sep + 1));
    if (!Number.isInteger(workpieceId) || workpieceId < 0) return undefined;
    return { kind: "output", workspaceId, workpieceId };
  }
  return undefined;
}

/** Evaluates `entry`'s decayed score at `nowMs`. */
export function decayedVisitScore(entry: VisitScoreEntry, nowMs: number): number {
  const elapsed = Math.max(0, nowMs - entry.updatedAt);
  return entry.score * Math.pow(2, -elapsed / FRECENCY_HALF_LIFE_MS);
}

/**
 * Folds one visit to `target` at `nowMs` into `entries`, pruning dead entries (when `isAlive` is
 * supplied) and evicting the lowest-scoring live entry when adding a new key past `maxEntries`.
 * Returns `null` when the visit falls inside the per-target cooldown so the caller can skip a
 * redundant storage write.
 */
export function recordVisitScore(
  entries: Record<string, VisitScoreEntry>,
  target: VisitTarget,
  nowMs: number,
  maxEntries: number = MAX_FREQUENT_VISITS,
  isAlive?: (target: VisitTarget) => boolean,
): Record<string, VisitScoreEntry> | null {
  const key = visitTargetKey(target);
  const existing = Object.hasOwn(entries, key) ? entries[key] : undefined;
  if (existing && nowMs - existing.updatedAt < VISIT_COOLDOWN_MS) {
    return null;
  }

  const next: Record<string, VisitScoreEntry> = { ...entries };
  const prior = existing ? decayedVisitScore(existing, nowMs) : 0;
  next[key] = { score: prior + 1, updatedAt: nowMs };

  let keys = Object.keys(next);
  if (keys.length > maxEntries && isAlive) {
    for (const candidate of keys) {
      if (candidate === key) continue;
      const parsed = parseVisitTargetKey(candidate);
      if (!parsed || !isAlive(parsed)) delete next[candidate];
    }
    keys = Object.keys(next);
  }
  if (keys.length > maxEntries) {
    let evictKey: string | undefined;
    let evictScore = Infinity;
    for (const candidate of keys) {
      if (candidate === key) continue;
      const score = decayedVisitScore(next[candidate], nowMs);
      if (score < evictScore) {
        evictScore = score;
        evictKey = candidate;
      }
    }
    if (evictKey !== undefined) delete next[evictKey];
  }
  return next;
}

/**
 * Ranks currently live entries by decayed score descending (breaking ties by most recently visited),
 * clamped to `[0, MAX_FREQUENT_VISITS]`.
 */
export function rankVisitScores(
  entries: Record<string, VisitScoreEntry>,
  nowMs: number,
  isAlive: (target: VisitTarget) => boolean,
  limit: number = DEFAULT_FREQUENT_VISITS_LIMIT,
): FrequentVisit[] {
  const capped = Math.max(0, Math.min(MAX_FREQUENT_VISITS, Math.floor(limit)));
  if (capped === 0) return [];

  const ranked: FrequentVisit[] = [];
  for (const [key, entry] of Object.entries(entries)) {
    const target = parseVisitTargetKey(key);
    if (!target || !isAlive(target)) continue;
    ranked.push({
      ...target,
      score: decayedVisitScore(entry, nowMs),
      lastVisited: new Date(entry.updatedAt),
    });
  }
  ranked.sort((a, b) => (b.score - a.score) || (b.lastVisited.getTime() - a.lastVisited.getTime()));
  return ranked.slice(0, capped);
}
