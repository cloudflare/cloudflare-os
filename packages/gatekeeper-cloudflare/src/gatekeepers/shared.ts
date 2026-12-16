// Shared helpers for Cloudflare Gatekeeper Durable Objects.
import type { AccessTokenOptions } from "../cloudflare-client.js";
import { CloudflareAuthUnavailableError } from "../platform-api.js";
import { WORKER_CREATION_SCOPES } from "../resources.js";

/**
 * Resolves the Cloudflare OAuth access token for the bound user's account.
 */
export async function resolvePlatformToken(
  exports: Cloudflare.Exports,
  userObjectId: string,
  options?: AccessTokenOptions,
): Promise<string> {
  const id = exports.UserAccount.idFromString(userObjectId);
  const account = exports.UserAccount.get(id);
  let token: string | null;
  let hasGrant: boolean;
  try {
    const resolved = await account.getWorkerScriptAccessToken(options);
    token = resolved.token;
    hasGrant = resolved.hasGrant;
  } catch {
    throw new CloudflareAuthUnavailableError(
      "Cloudflare access token is unavailable before request dispatch.",
    );
  }
  if (!token) {
    throw new CloudflareAuthUnavailableError(
      "Cloudflare account is disconnected or missing OAuth credentials. Reconnect Cloudflare to continue.",
    );
  }
  if (!hasGrant) {
    await account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {});
    throw new CloudflareAuthUnavailableError(
      "This Cloudflare connection lacks Workers Read permission (workers-scripts.metadata_read and workers-scripts.content_read) for Worker scripts. Grant Worker script access and try again.",
    );
  }
  return token;
}

/**
 * Acquires a live Cloudflare OAuth access token verified to hold ALL `WORKER_CREATION_SCOPES`
 * (baseline Workers Editor + `workers-scripts.admin`) after any refresh, for Worker creation,
 * deletion, and secret-replacing writes.
 */
export async function resolveWorkerAdminPlatformToken(
  exports: Cloudflare.Exports,
  userObjectId: string,
  options?: AccessTokenOptions,
): Promise<string> {
  const id = exports.UserAccount.idFromString(userObjectId);
  const account = exports.UserAccount.get(id);
  let token: string | null;
  let hasGrant: boolean;
  try {
    const resolved = await account.getWorkerAdminAccessToken(options);
    token = resolved.token;
    hasGrant = resolved.hasGrant;
  } catch (err) {
    throw new CloudflareAuthUnavailableError(
      "Cloudflare access token is unavailable before request dispatch.",
      { cause: err },
    );
  }
  if (!token) {
    throw new CloudflareAuthUnavailableError(
      "Cloudflare account is disconnected or missing OAuth credentials. Reconnect Cloudflare to continue.",
    );
  }
  if (!hasGrant) {
    await account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {});
    throw new CloudflareAuthUnavailableError(
      `This Cloudflare connection lacks Workers Admin permission (${WORKER_CREATION_SCOPES.join(", ")}). Grant Workers Admin on your Cloudflare connection and try again.`,
    );
  }
  return token;
}

/**
 * Serializes a Worker baseline check + mutation across all `CloudflareWorkerScriptGatekeeper`
 * facets targeting the same `(accountId, workerKey)` via a shared deterministic DO lease.
 */
export async function withWorkerMutationLock<T>(
  exports: Cloudflare.Exports,
  accountId: string,
  workerKey: string,
  fn: () => Promise<T>,
  ttlMs = 90_000,
): Promise<T> {
  const lockId = exports.UserAccount.idFromName(
    `cf_worker_lock__:${accountId.toLowerCase()}:${workerKey}`,
  );
  const lockStub = exports.UserAccount.get(lockId);
  const leaseId = await lockStub.acquireWorkerMutationLease(ttlMs);
  const renewIntervalMs = Math.max(25, Math.floor(ttlMs / 3));
  let released = false;
  let renewTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightRenew: Promise<unknown> | null = null;
  const scheduleRenew = () => {
    if (released) return;
    renewTimer = setTimeout(() => {
      renewTimer = null;
      if (released) return;
      inFlightRenew = Promise.resolve(lockStub.renewWorkerMutationLease(leaseId, ttlMs))
        .catch(() => undefined)
        .finally(() => {
          inFlightRenew = null;
          if (!released) scheduleRenew();
        });
    }, renewIntervalMs);
  };
  scheduleRenew();
  try {
    return await fn();
  } finally {
    released = true;
    if (renewTimer !== null) {
      clearTimeout(renewTimer);
      renewTimer = null;
    }
    if (inFlightRenew !== null) {
      await inFlightRenew;
    }
    try {
      await lockStub.releaseWorkerMutationLease(leaseId);
    } catch {
      // Best-effort release; lease TTL bounds any transient RPC failure.
    }
  }
}

/**
 * Resolves the connected principal's authority fence identifier for the bound user's account.
  * Throws when the Cloudflare connection has been revoked or disconnected.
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
