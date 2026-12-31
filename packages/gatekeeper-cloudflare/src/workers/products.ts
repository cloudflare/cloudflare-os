/**
 * The parts of Cloudflare's API the shell knows, each covering itself and everything below it. `cf`
 * keeps its commands for these, and a request to one that the policy leaves out is refused by name.
 * Imports nothing, because build scripts load it as it is.
 */
export const PRODUCT_PATHS = [
  "/accounts/{account_id}/workers/scripts",
  "/accounts/{account_id}/workers/scripts-search",
  "/accounts/{account_id}/workers/workers",
  "/accounts/{account_id}/workers/observability",
];

export const isProductPath = (path: string) =>
  PRODUCT_PATHS.some((root) => path === root || path.startsWith(`${root}/`));
