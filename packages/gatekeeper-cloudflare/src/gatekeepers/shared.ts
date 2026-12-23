/**
 * Shared helpers for Cloudflare Gatekeeper Durable Objects.
 */

import { ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { obsContext } from "../observability.js";
import type { AccessTokenOptions } from "../cloudflare-client.js";
import { CloudflareAuthUnavailableError } from "../platform-api.js";
import { WORKER_CREATION_SCOPES } from "../resources.js";
import { VENDOR_ID } from "../vendor.js";

export interface ScopedWorkerGrant {
  readonly token: string;
  readonly authority: string;
}

async function resolveScopedWorkerGrant(
  exports: Cloudflare.Exports,
  userObjectId: string,
  accountId: string | undefined,
  fetchToken: (account: ReturnType<Cloudflare.Exports["UserAccount"]["get"]>) => Promise<{ token: string | null; hasGrant: boolean; authority: string | null }>,
  missingGrantMessage: string,
): Promise<ScopedWorkerGrant> {
  const account = exports.UserAccount.get(exports.UserAccount.idFromString(userObjectId));
  let token: string | null, hasGrant: boolean, authority: string | null;
  try {
    const resolved = await fetchToken(account);
    token = resolved.token;
    hasGrant = resolved.hasGrant;
    authority = resolved.authority;
  } catch (err) {
    throw new CloudflareAuthUnavailableError("Cloudflare access token is unavailable before request dispatch.", { cause: err });
  }
  if (!token || !authority) throw new CloudflareAuthUnavailableError("Cloudflare account is disconnected or missing OAuth credentials. Reconnect Cloudflare to continue.");
  if (!hasGrant) {
    await account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {});
    throw new CloudflareAuthUnavailableError(missingGrantMessage);
  }
  return { token, authority: accountId !== undefined ? `${authority}:account:${accountId}` : authority };
}

/** Resolves the Cloudflare OAuth access token for Worker script reads (accepts legacy read-only or Editor grants). */
export const resolvePlatformToken = async (exports: Cloudflare.Exports, userObjectId: string, options?: AccessTokenOptions): Promise<string> =>
  (await resolveScopedWorkerGrant(exports, userObjectId, undefined, (a) => a.getWorkerScriptAccessToken(options), "This Cloudflare connection lacks Workers Read permission (workers-scripts.metadata_read and workers-scripts.content_read or workers-scripts.edit) for Worker scripts. Grant Worker script access and try again.")).token;

/** Resolves a live Cloudflare OAuth access token and authority atomically verified to hold Workers Editor scopes. */
export const resolveWorkerEditorPlatformGrant = (exports: Cloudflare.Exports, userObjectId: string, accountId: string, options?: AccessTokenOptions): Promise<ScopedWorkerGrant> =>
  resolveScopedWorkerGrant(exports, userObjectId, accountId, (a) => a.getWorkerEditorAccessToken(options), "This Cloudflare connection lacks Workers Editor permission (workers-scripts.metadata_read and workers-scripts.edit) for Worker scripts. Grant Worker script access and try again.");

/** Resolves a live Cloudflare OAuth access token and authority atomically verified to hold all `WORKER_CREATION_SCOPES`. */
export const resolveWorkerAdminPlatformGrant = (exports: Cloudflare.Exports, userObjectId: string, accountId: string, options?: AccessTokenOptions): Promise<ScopedWorkerGrant> =>
  resolveScopedWorkerGrant(exports, userObjectId, accountId, (a) => a.getWorkerAdminAccessToken(options), `This Cloudflare connection lacks Workers Admin permission (${WORKER_CREATION_SCOPES.join(", ")}). Grant Workers Admin on your Cloudflare connection and try again.`);

/**
 * Serializes a Worker baseline check + mutation across all `CloudflareWorkerScriptGatekeeper`
 * facets targeting the same `(accountId, workerKey)` via a shared deterministic DO lease.
 */
const workerMutationLockStub = (exports: Cloudflare.Exports, accountId: string, workerKey: string) =>
  exports.UserAccount.get(exports.UserAccount.idFromName(`worker-mutation-lock:${accountId.toLowerCase()}:${workerKey.toLowerCase()}`));

export async function withWorkerMutationLock<T>(
  exports: Cloudflare.Exports,
  accountId: string,
  workerKey: string,
  fn: (markDispatched: () => Promise<void>, leaseId: string) => Promise<T>,
  opts?: number | { readonly ttlMs?: number; readonly ownerKey?: string; readonly actionLabel?: string; readonly requireAdmin?: boolean },
): Promise<T> {
  const resolved = typeof opts === "number" ? { ttlMs: opts } : opts, ttlMs = resolved?.ttlMs ?? 90_000, lockStub = workerMutationLockStub(exports, accountId, workerKey);
  const label = resolved?.actionLabel ?? "mutation", requiresAdmin = resolved?.requireAdmin === true;
  const dispatch = resolved?.ownerKey ? { ownerKey: resolved.ownerKey, actionLabel: label, ...(requiresAdmin ? { requiresAdmin: true } : {}) } : undefined;
  const acquired = await lockStub.acquireWorkerMutationLease(ttlMs, undefined, resolved?.ownerKey);
  if (!acquired.ok) throw new Error(acquired.reason);
  const { leaseId } = acquired, safeTtlMs = Math.max(100, Math.min(300_000, Math.floor(ttlMs))), renewIntervalMs = Math.max(25, Math.floor(ttlMs / 3));
  let renewTimer: ReturnType<typeof setTimeout> | null = null, inFlightRenew: Promise<unknown> | null = null, released = false, fenced = false, lastRenewAt = Date.now();
  const logger = obsContext.createLogger({ component: "gatekeeper.cloudflare.mutation_lock", vendorId: VENDOR_ID });
  const scheduleRenew = (): void => { if (!released) renewTimer = setTimeout(() => { renewTimer = null; if (released) return; inFlightRenew = Promise.resolve(lockStub.renewWorkerMutationLease(leaseId, ttlMs)).then((renewed) => { if (renewed) lastRenewAt = Date.now(); else { released = true; logger.warn("Worker mutation lease expired or was overtaken before renewal.", { event: "worker_mutation_lease_lost" }); } }).catch((error) => { logger.warn("Worker mutation lease renewal failed.", { event: "worker_mutation_lease_renew_failed", error }); }).finally(() => { inFlightRenew = null; if (!released) scheduleRenew(); }); }, renewIntervalMs); };
  const markDispatched = async (): Promise<void> => { if (released || !(await lockStub.renewWorkerMutationLease(leaseId, ttlMs, dispatch))) { released = true; throw new Error(`Cloudflare Worker mutation lock for ${label} expired before request dispatch; retry the action.`); } lastRenewAt = Date.now(); };
  scheduleRenew();
  try { return await fn(markDispatched, leaseId); } catch (err) {
    if (err instanceof ActionOutcomeUnknownError) {
      fenced = true;
      const fenceMsg = `Cloudflare Worker mutations are fenced because a prior ${label} had an unknown outcome (${err.message}). Verify the Worker state in Cloudflare and reconcile before running another mutation.`;
      try { await lockStub.fenceWorkerMutationUnknownOutcome(leaseId, resolved?.ownerKey ?? leaseId, label, fenceMsg, requiresAdmin); } catch (error) { logger.error("Failed to persist Worker mutation unknown-outcome fence.", { event: "worker_mutation_fence_failed", error }); }
    }
    throw err;
  } finally {
    released = true;
    if (renewTimer !== null) { clearTimeout(renewTimer); renewTimer = null; }
    if (inFlightRenew) await inFlightRenew;
    if (!fenced) {
      const deadline = lastRenewAt + safeTtlMs, stepMs = Math.min(100, Math.max(10, Math.floor(safeTtlMs / 8)));
      let releaseErr: unknown;
      for (let attempt = 0; attempt < 4; attempt++) { try { await (attempt === 0 ? lockStub : workerMutationLockStub(exports, accountId, workerKey)).releaseWorkerMutationLease(leaseId); releaseErr = undefined; break; } catch (err) { releaseErr = err; const left = deadline - Date.now(); if (attempt >= 3 || left <= 0) break; await new Promise<void>((r) => setTimeout(r, Math.min(stepMs * (attempt + 1), left))); } }
      if (releaseErr !== undefined) logger.error("Failed to release Worker mutation lease after retries.", { event: "worker_mutation_lease_release_failed", error: releaseErr });
    }
  }
}

export const readWorkerMutationUnknownOutcome = (exports: Cloudflare.Exports, accountId: string, workerKey: string) => workerMutationLockStub(exports, accountId, workerKey).readWorkerMutationUnknownOutcome();
export const inspectWorkerMutationFence = (exports: Cloudflare.Exports, accountId: string, workerKey: string, expectedFenceId: string) => workerMutationLockStub(exports, accountId, workerKey).inspectWorkerMutationFence(expectedFenceId);
export const reconcileWorkerMutationUnknownOutcome = (exports: Cloudflare.Exports, accountId: string, workerKey: string, expectedFenceId?: string, receiptKey?: string, checkOnly?: boolean): Promise<boolean> => workerMutationLockStub(exports, accountId, workerKey).reconcileWorkerMutationUnknownOutcome(expectedFenceId, receiptKey, checkOnly);

/**
 * Resolves the stable authority fence string for the bound Cloudflare connection and account.
 */
export async function resolvePlatformAuthority(
  exports: Cloudflare.Exports,
  userObjectId: string,
  accountId: string,
): Promise<string> {
  const id = exports.UserAccount.idFromString(userObjectId);
  const userAuthority = await exports.UserAccount.get(id).getAuthorityId();
  return `${userAuthority}:account:${accountId}`;
}
