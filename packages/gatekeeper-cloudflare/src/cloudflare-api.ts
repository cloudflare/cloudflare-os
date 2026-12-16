// Thin adapter over the typed OpenAPI Cloudflare client used by OAuth identity and account listing.
// All calls use the user's OAuth access token.

import { VENDOR_ID } from "./vendor.js";
import { obsContext } from "./observability.js";
import { createCloudflareClient, type CloudflareTokenProvider } from "./cloudflare-client.js";
import {
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareUpstreamError,
} from "./metadata/remediation.js";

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
   * When true, transient and unexpected errors rethrow so legacy identity backfill fails closed
   * instead of silently skipping `CloudflareIdentityMismatchError`. Even structured HTTP 403 errors
   * (including Cloudflare's generic code `10000`) rethrow unless `allowMissingScopeFallback` is
   * also true.
   */
  readonly failClosedOnTransientError?: boolean;
  /**
   * Only set when the caller has verified from stored grant metadata that the existing grant lacks
   * the `user_details:read` scope. Without this, HTTP 403 responses (including code `10000`) fail
   * closed in strict mode instead of bypassing legacy identity verification.
   */
  readonly allowMissingScopeFallback?: boolean;
}

/**
 * Cloudflare numeric error codes that represent an actual authorization / permission denial on
 * `GET /user` (for example a legacy grant lacking `user-details.read`), as opposed to unrelated
 * 403 errors such as code 7003 ("No route for the URI").
 */
const USER_DETAILS_PERMISSION_DENIAL_CODES = new Set<number>([9109, 10000, 10023]);

function isConfirmedUserDetailsPermissionDenial(err: unknown): boolean {
  if (!(err instanceof CloudflareUpstreamError)) return false;
  const { httpStatus, kind, observerIndeterminate, codes } = err.classification;
  if (observerIndeterminate) return false;
  // Keep all HTTP 401 responses fail-closed: a second 401 after a successful OAuth refresh does
  // not prove the legacy grant lacked `user-details.read` or was revoked.
  if (httpStatus === 401 || kind !== "missing_permission") return false;
  // Never treat a routing failure (including nested error_chain code 7000/7003 alongside outer
  // code 10000) as a confirmed missing-scope denial.
  if (codes.some((code) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(code))) return false;
  // Require a known Cloudflare permission-denial error code (not an unrelated 403 code or a
  // non-JSON WAF/proxy 403) before skipping the legacy identity check.
  if (!codes.some((code) => USER_DETAILS_PERMISSION_DENIAL_CODES.has(code))) return false;
  return httpStatus === 403 || err.explicitEnvelopeFailure;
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
    const email = typeof user?.email === "string" ? user.email.trim() : "";
    if (!id || !email) {
      logger.warn("cf-gatekeeper GET /user returned no usable identity", {
        event: "cloudflare.api.get_failed",
        path: "/user",
      });
      if (options?.failClosedOnTransientError) {
        throw new Error("Cloudflare GET /user returned no usable identity.");
      }
      return null;
    }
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
    if (
      options?.failClosedOnTransientError &&
      !(options.allowMissingScopeFallback && isConfirmedUserDetailsPermissionDenial(err))
    ) {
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

/** Outcome of walking `/accounts` pages, including any mid-walk error that left pages unfetched. */
export interface CloudflareAccountListResult {
  readonly accounts: CloudflareAccount[];
  /** Set when pagination stopped early after a failure on page 2 or later. */
  readonly incompleteError?: unknown;
}

/**
 * Walk every `/accounts` page the token can access, preserving accounts from completed pages while
 * recording any later-page failure in `incompleteError` so search callers can distinguish "no
 * match" from an incomplete pagination walk.
 */
export async function listAccountsResult(
  token: CloudflareTokenProvider,
): Promise<CloudflareAccountListResult> {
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
      logger.warn("cf-gatekeeper GET /accounts failed", {
        event: "cloudflare.api.get_failed",
        path: "/accounts",
        error: err,
      });
      const isConfirmedAccessDenial =
        err instanceof CloudflareUpstreamError &&
        !err.classification.observerIndeterminate &&
        !err.classification.codes.some((code) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(code)) &&
        (err.classification.kind === "missing_permission" ||
          err.classification.kind === "product_not_enabled" ||
          err.classification.kind === "plan_upgrade_required" ||
          err.classification.kind === "payment_required" ||
          err.classification.kind === "tos_required" ||
          err.classification.kind === "authentication_failed") &&
        err.classification.codes.length > 0 &&
        (err.classification.httpStatus === 401 ||
          err.classification.httpStatus === 402 ||
          err.classification.httpStatus === 403 ||
          err.explicitEnvelopeFailure);
      if (page === 1) {
        if (!isConfirmedAccessDenial) throw err;
        return { accounts: [] };
      }
      return { accounts, incompleteError: err };
    }
    const rawResult = response?.result;
    // `IamResponseCollectionAccounts` declares `result?: IamAccount[]`. Treat an omitted `result`
    // as an empty page only when `result_info` does not claim non-empty items (still rejecting
    // `result: null`, non-arrays, and contradictory non-zero counts).
    const inconsistentOmittedResult =
      rawResult === undefined &&
      ((response?.result_info?.count ?? 0) > 0 ||
        (page === 1 && (response?.result_info?.total_count ?? 0) > 0));
    const result = rawResult === undefined && !inconsistentOmittedResult ? [] : rawResult;
    if (
      !Array.isArray(result) ||
      result.some(
        (entry) =>
          typeof entry !== "object" ||
          entry === null ||
          typeof entry.id !== "string" ||
          typeof entry.name !== "string",
      )
    ) {
      const err = new Error("Cloudflare GET /accounts returned a malformed account list.");
      logger.warn("cf-gatekeeper GET /accounts returned malformed payload", {
        event: "cloudflare.api.get_failed",
        path: "/accounts",
        error: err,
      });
      if (page === 1) throw err;
      return { accounts, incompleteError: err };
    }
    accounts.push(...result.map((entry) => ({ accountId: entry.id, accountName: entry.name })));
    // The provider reports the page size it actually used, which may be lower than requested.
    const rawPerPage = response.result_info?.per_page;
    const perPage =
      typeof rawPerPage === "number" && rawPerPage > 0 ? rawPerPage : ACCOUNTS_PER_PAGE;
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
  return { accounts };
}

/**
 * List every account the token can access. Requires `account-settings.read`.
 *
 * Deliberately fetches all pages and leaves matching to the caller rather than passing the user's
 * query to the endpoint's `name` parameter: `name` is undocumented as to whether it matches exactly
 * or by substring, and there is no `name.contains` variant, so pushing an exact match server-side
 * would silently break the substring search the configurator offers today.
 */
export async function listAccounts(token: CloudflareTokenProvider): Promise<CloudflareAccount[]> {
  const { accounts, incompleteError } = await listAccountsResult(token);
  if (
    incompleteError !== undefined &&
    (accounts.length === 0 || !(incompleteError instanceof CloudflareUpstreamError))
  ) {
    throw incompleteError;
  }
  return accounts;
}
