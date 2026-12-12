// Thin adapter over the typed OpenAPI Cloudflare client used by OAuth identity and account listing.
// All calls use the user's OAuth access token.

import { VENDOR_ID } from "./vendor.js";
import { obsContext } from "./observability.js";
import { createCloudflareClient, type CloudflareTokenProvider } from "./cloudflare-client.js";
import { CloudflareUpstreamError } from "./metadata/remediation.js";

const logger = obsContext.createLogger({
  component: "gatekeeper.cloudflare",
  vendorId: VENDOR_ID,
});

export interface CloudflareIdentity {
  /** Cloudflare user id (stable). */
  id: string;
  /** Account email — verified by Cloudflare, so safe to use as a sign-in identity. */
  email: string;
  displayName: string;
}

export interface FetchIdentityOptions {
  /**
   * When true, only auth/permission rejection (HTTP 401/403 or non-5xx auth/permission
   * envelope failure) and responses missing `id`/`email` return `null`. Transient errors
   * (5xx, 429, network failures) rethrow so legacy identity backfill fails closed instead
   * of silently skipping `CloudflareIdentityMismatchError`.
   */
  readonly failClosedOnTransientError?: boolean;
}

function isIdentityTokenRejected(err: unknown): boolean {
  if (!(err instanceof CloudflareUpstreamError)) return false;
  const { httpStatus, kind, observerIndeterminate, codes } = err.classification;
  if (observerIndeterminate) return false;
  if (kind !== "authentication_failed" && kind !== "missing_permission") return false;
  // Require a structured Cloudflare API error code before skipping the legacy identity check so a
  // non-JSON WAF/proxy 403 or 401 fails closed instead of looking like missing user-details.read.
  if (codes.length === 0) return false;
  return httpStatus === 401 || httpStatus === 403 || err.explicitEnvelopeFailure;
}

/**
 * Resolve the connected user's identity via the `/user` API (requires `user-details.read`). We use
 * this rather than an OIDC userinfo endpoint because the dashboard OAuth client isn't permitted
 * the `openid` scope. Returns null if the email is missing.
 */
export async function fetchIdentity(
  token: CloudflareTokenProvider,
  options?: FetchIdentityOptions,
): Promise<CloudflareIdentity | null> {
  const client = createCloudflareClient(token);
  try {
    const { data } = await client.get("/user");
    const user = data.result;
    const id = typeof user?.id === "string" ? user.id.trim() : "";
    if (!id) {
      logger.warn("cf-gatekeeper GET /user returned no usable identity", {
        event: "cloudflare.api.get_failed",
        path: "/user",
      });
      if (options?.failClosedOnTransientError) {
        throw new Error("Cloudflare GET /user returned no usable identity.");
      }
      return null;
    }
    const email = typeof user?.email === "string" ? user.email : "";
    const firstName = typeof user?.first_name === "string" ? user.first_name : "";
    const lastName = typeof user?.last_name === "string" ? user.last_name : "";
    const name = [firstName, lastName].filter(Boolean).join(" ");
    return {
      id,
      email,
      displayName: name || email.split("@")[0] || id,
    };
  } catch (err) {
    logger.error("cf-gatekeeper GET /user failed", {
      event: "cloudflare.api.get_failed",
      path: "/user",
      error: err,
    });
    if (options?.failClosedOnTransientError && !isIdentityTokenRejected(err)) {
      throw err;
    }
    return null;
  }
}
export interface CloudflareAccount {
  accountId: string;
  accountName: string;
}

// `/accounts` is paginated and defaults to 20 per page, so a single unpaginated GET silently hides
// every account after the first 20 -- they cannot be selected, and a search for one finds nothing.
const ACCOUNTS_PER_PAGE = 50;
// Bounds the walk at 500 accounts. Far past any real user, and a cap is required because the loop is
// driven by the provider's own paging.
const MAX_ACCOUNT_PAGES = 10;

/**
 * List every account the token can access. Requires `account-settings.read`.
 *
 * Deliberately fetches all pages and leaves matching to the caller rather than passing the user's
 * query to the endpoint's `name` parameter: `name` is undocumented as to whether it matches exactly
 * or by substring, and there is no `name.contains` variant, so pushing an exact match server-side
 * would silently break the substring search the configurator offers today.
 */
export async function listAccounts(token: CloudflareTokenProvider): Promise<CloudflareAccount[]> {
  const client = createCloudflareClient(token);
  const accounts: CloudflareAccount[] = [];
  for (let page = 1; page <= MAX_ACCOUNT_PAGES; page++) {
    let response;
    try {
      response = (
        await client.get("/accounts", {
          query: { page, per_page: ACCOUNTS_PER_PAGE },
        })
      ).data;
    } catch (err) {
      // A failed page mid-walk returns what was gathered rather than nothing: a partial account
      logger.warn("cf-gatekeeper GET /accounts failed", {
        event: "cloudflare.api.get_failed",
        path: "/accounts",
        error: err,
      });
      const isConfirmedAccessDenial =
        err instanceof CloudflareUpstreamError &&
        !err.classification.observerIndeterminate &&
        err.classification.codes.length > 0 &&
        (err.classification.httpStatus === 401 ||
          err.classification.httpStatus === 403 ||
          err.explicitEnvelopeFailure);
      if (page === 1 && !isConfirmedAccessDenial) throw err;
      break;
    }
    const result = response?.result;
    if (!Array.isArray(result)) break;
    accounts.push(...result.map((entry) => ({ accountId: entry.id, accountName: entry.name })));
    // The provider reports the page size it actually used, which may be lower than requested.
    const perPage = response.result_info?.per_page ?? ACCOUNTS_PER_PAGE;
    if (result.length < perPage) break;
    const total = response.result_info?.total_count;
    if (total !== undefined && accounts.length >= total) break;
    if (page === MAX_ACCOUNT_PAGES) {
      logger.warn("stopped listing Cloudflare accounts at the page cap", {
        event: "cloudflare.accounts.list.truncated",
        accountsListed: accounts.length,
        totalCount: total,
      });
    }
  }
  return accounts;
}
