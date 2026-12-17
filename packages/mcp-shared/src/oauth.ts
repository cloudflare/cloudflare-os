import {
  OAuthError,
  OAuthErrorCode,
  type FetchLike,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";

import {
  FetchNotStartedError,
  ResponseLimitError,
  sdkFetch,
  type FetchOptions,
} from "./fetch.js";

const oauthCodes = new Set<string>(Object.values(OAuthErrorCode));

/** The SDK logs the server's error description before retrying some OAuth failures.
 * Filter it before auth() sees it, including OAuth errors returned with HTTP 200.
 * sdkFetch still verifies every redirect and bounds the body before this point.
 */
export function oauthFetch(options: FetchOptions): FetchLike {
  const request = sdkFetch(options);
  return async (url, init) => {
    const response = await request(url, init);
    if (!response.body) {
      return new Response(null, { status: response.status, headers: response.headers });
    }
    const body = await response.text();
    let code: unknown;
    try {
      const data: unknown = JSON.parse(body);
      if (data && typeof data === "object" && "error" in data) code = data.error;
      // Only a named error makes a successful status a failure. Some servers
      // serialize an empty `error` member beside the tokens they issued.
      if (response.ok && (typeof code !== "string" || !code)) return new Response(body, response);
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

/** A failure this package raised while driving an OAuth flow. Its message is written here and
 * quotes nothing the server sent, so it can be shown as it is. */
export class OAuthAttemptError extends Error {}

// What the SDK says when a server cannot be used, each replaced by a sentence written here. Only an
// exact match is replaced, so a diagnostic that starts quoting a response stops matching.
const SDK_REASONS = new Map([
  ["Incompatible auth server: does not support dynamic client registration",
    "The authorization server does not support dynamic client registration."],
  ["Incompatible auth server: does not support response type code",
    "The authorization server does not support the authorization code flow."],
  ["Incompatible auth server: does not support code challenge method S256",
    "The authorization server does not support PKCE with S256."],
  ["Resource server does not implement OAuth 2.0 Protected Resource Metadata.",
    "The server does not publish OAuth protected resource metadata."],
]);
const SDK_METADATA_STATUS =
  /^HTTP (\d{3}) trying to load well-known OAuth (?:protected resource )?metadata\.?$/;

/** The SDK can quote an entire response, including values we never sent. Keep what was written
 * locally: this package's own failures, the error codes the SDK defines, and a fixed sentence for
 * each incompatibility the SDK reports. Never attach the original error as a cause. */
export function safeOAuthError(err: unknown): Error {
  if (err instanceof OAuthAttemptError || err instanceof FetchNotStartedError
      || err instanceof ResponseLimitError) {
    return new Error(err.message);
  }
  if (OAuthError.isInstance(err)) {
    const code = String(err.code);
    if (CREDENTIAL_REJECTIONS.has(code)) {
      return new Error("The authorization server rejected the request (" + code + ").");
    }
    // `server_error` also stands in for every code oauthFetch did not recognize.
    if (oauthCodes.has(code) && code !== OAuthErrorCode.ServerError) {
      return new Error("The authorization server returned an error (" + code + ").");
    }
  } else if (err instanceof Error) {
    const reason = SDK_REASONS.get(err.message);
    if (reason) return new Error(reason);
    const status = SDK_METADATA_STATUS.exec(err.message)?.[1];
    if (status) {
      return new Error("The authorization server's metadata request failed with HTTP " + status + ".");
    }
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
