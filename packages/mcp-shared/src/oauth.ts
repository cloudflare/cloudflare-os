import {
  OAuthError,
  OAuthErrorCode,
  type FetchLike,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";

import { sdkFetch, type FetchOptions } from "./fetch.js";

const oauthCodes = new Set<string>(Object.values(OAuthErrorCode));

/** The SDK logs the server's error description before retrying some OAuth failures.
 * Filter it before auth() sees it, including OAuth errors returned with HTTP 200.
 * sdkFetch still verifies every redirect and bounds the body before this point.
 */
export function oauthFetch(options: FetchOptions): FetchLike {
  const request = sdkFetch(options);
  return async (url, init) => {
    const response = await request(url, init);
    if (!response.body) return new Response(null, { status: response.status });
    const body = await response.text();
    let code: unknown;
    try {
      const data: unknown = JSON.parse(body);
      if (data && typeof data === "object" && "error" in data) code = data.error;
      else if (response.ok) return new Response(body, response);
    } catch {
      // A malformed error body would also be included in the SDK's diagnostic.
    }
    const error = typeof code === "string" && oauthCodes.has(code)
      ? code : OAuthErrorCode.ServerError;
    return Response.json({
      error, error_description: "The authorization server rejected the request.",
    }, { status: response.status });
  };
}

/** SDK tokens plus the absolute expiry used by the account's hot path. */
export type OAuthTokens = StoredOAuthTokens & { expiresAt?: number };

const CREDENTIAL_REJECTIONS = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "invalid_scope",
]);

/** Only an authorization-server verdict retires a credential; transport failures remain retryable. */
export function isCredentialRejection(err: unknown): boolean {
  return OAuthError.isInstance(err) && CREDENTIAL_REJECTIONS.has(String(err.code));
}

/** The SDK can quote an entire response, including values we never sent.
 * Keep only known rejection codes. Never attach the original error as a cause. */
export function safeOAuthError(err: unknown): Error {
  if (OAuthError.isInstance(err) && CREDENTIAL_REJECTIONS.has(err.code)) {
    return new Error("The authorization server rejected the request (" + err.code + ").");
  }
  return new Error("The authorization server request failed.");
}

/** Best-effort RFC 7009 revocation; the SDK does not expose a revocation helper. */
export async function revokeToken(
  discovery: OAuthDiscoveryState,
  client: StoredOAuthClientInformation,
  token: string,
  tokenTypeHint: "access_token" | "refresh_token",
  fetchFn: FetchLike,
): Promise<void> {
  const metadata = discovery.authorizationServerMetadata;
  const endpoint = metadata && "revocation_endpoint" in metadata &&
    typeof metadata.revocation_endpoint === "string" ? metadata.revocation_endpoint : undefined;
  if (!endpoint) return;
  const body = new URLSearchParams({
    token,
    token_type_hint: tokenTypeHint,
    client_id: client.client_id,
  });
  const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded" });
  // The account registers as a public client with token_endpoint_auth_method "none".
  const response = await fetchFn(endpoint, { method: "POST", headers, body });
  if (!response.ok) throw new Error(`Token revocation failed with HTTP ${response.status}.`);
}
