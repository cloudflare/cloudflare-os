// Thin client over the Cloudflare REST API used by the gatekeeper: resolve the account's identity
// (email) and enumerate accounts. All calls use the user's OAuth access token.

import { createCloudflareClient } from "./cloudflare-client.js";
import { VENDOR_ID } from "./vendor.js";
import { obsContext } from "./observability.js";

const logger = obsContext.createLogger({ component: "gatekeeper.cloudflare", vendorId: VENDOR_ID });

export interface CloudflareIdentity {
  /** Cloudflare user id (stable). */
  id: string;
  /** Account email — verified by Cloudflare, so safe to use as a sign-in identity. */
  email: string;
  displayName: string;
}

/**
 * Resolve the connected user's identity via the /user API (requires `user-details.read`). We use
 * this rather than an OIDC userinfo endpoint because the dashboard OAuth client isn't permitted the
 * `openid` scope. Returns null if the email is missing, and throws if the lookup fails: sign-in
 * would otherwise report an outage as an account with no verified email.
 */
export async function fetchIdentity(token: string): Promise<CloudflareIdentity | null> {
  const r = (await createCloudflareClient(token).get("/user")).data.result;
  if (!r || !r.id || !r.email) return null;
  const name = [r.first_name, r.last_name].filter(Boolean).join(" ").trim();
  return {
    id: String(r.id),
    email: r.email,
    displayName: name || r.email.split("@")[0],
  };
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
export async function listAccounts(token: string): Promise<CloudflareAccount[]> {
  const client = createCloudflareClient(token);
  const accounts: CloudflareAccount[] = [];
  for (let page = 1; page <= MAX_ACCOUNT_PAGES; page++) {
    const reply = await client.get("/accounts", { query: { page, per_page: ACCOUNTS_PER_PAGE } })
      .catch((error: unknown) => {
        // An empty list would say the user has no accounts.
        if (page === 1) throw error;
        return null;
      });
    // A failed page mid-walk returns what was gathered rather than nothing: a partial account list is
    // more useful than none, and the failure is already logged by the client.
    if (!reply?.data.result) break;
    const { result, result_info: info } = reply.data;
    accounts.push(...result.map(entry => ({ accountId: entry.id, accountName: entry.name })));
    // The provider reports the page size it actually used, which may be lower than requested.
    const perPage = info?.per_page ?? ACCOUNTS_PER_PAGE;
    if (result.length < perPage) break;
    const total = info?.total_count;
    if (total !== undefined && accounts.length >= total) break;
    if (page === MAX_ACCOUNT_PAGES) {
      logger.warn("stopped listing Cloudflare accounts at the page cap", {
        event: "cloudflare.accounts.list.truncated",
        accountsListed: accounts.length, totalCount: total,
      });
    }
  }
  return accounts;
}
