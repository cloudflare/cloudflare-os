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
  let token: string | null;
  try {
    token = await exports.UserAccount.get(id).getAccessToken(options);
  } catch (err) {
    throw new CloudflareAuthUnavailableError(
      err instanceof Error ? err.message : String(err),
      { cause: err },
    );
  }
  if (!token) {
    throw new CloudflareAuthUnavailableError(
      "Cloudflare account is disconnected or missing OAuth credentials. Reconnect Cloudflare to continue.",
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
