import {
  OAuthError,
  type FetchLike,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";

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
