// Shared helpers for Cloudflare Gatekeeper Durable Objects.
import type { AccessTokenOptions } from "../cloudflare-client.js";
import { CloudflareAuthUnavailableError } from "../platform-api.js";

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
