import { NEXT_UI_VARIANT, UI_VARIANT_COOKIE } from "@gadgets/workshop-shared/feature-flags";

// The new UI's page among the assets. Assets' `html_handling` redirects `/next.html` to `/next`,
// so this asks for `/next` directly.
const NEXT_UI_PAGE = "/next";

// The query parameters of a native app's sign-in handoff (docs/oauth-signin.md). Only the old
// UI's page confirms and completes that handoff, so it is drawn for one whatever the cookie says.
const NATIVE_HANDOFF_PARAMS = ["cfos_native_state", "cfos_native_key"];

// Where the Workshop's assets keep their files: both UIs' builds put their chunks, icons and
// pdf.js's resources in these directories, and their `public/` files (`favicon.svg`, `sw.js`, the
// manifest) at the top level. Any other path, dotted or not, is an app route, whose last segment
// may be an id or a user's file name with a dot in it, such as the template
// `/library/templates/format.document` or a Skills document at
// `/apps/context/collections/<id>/files/config.json`. A new asset directory needs adding here.
const ASSET_DIRECTORIES = new Set(["assets", "next-assets", "pdfjs", "icons"]);

/**
 * Serves a request from the Workshop's assets, where the backend serves the pages itself. A page
 * (a GET or HEAD for HTML at a path that is not an asset file) is the new UI's when the request
 * carries `UI_VARIANT_COOKIE` and is not a native sign-in handoff, and the old UI's otherwise.
 * Both UIs read the same API, which authorizes on its own, so a hand-set cookie only changes which
 * page is drawn.
 */
export async function serveWorkshopPage(req: Request, assets: Fetcher): Promise<Response> {
  if (!isPageRequest(req)) return assets.fetch(req);

  let response = hasNextUiCookie(req) && !isNativeHandoff(req)
    ? await assets.fetch(new Request(new URL(NEXT_UI_PAGE, req.url), req))
    : await assets.fetch(req);
  response = new Response(response.body, response);
  response.headers.append("Vary", "Cookie");
  return response;
}

function isPageRequest(req: Request): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (!req.headers.get("Accept")?.includes("text/html")) return false;
  let [first = "", ...rest] = new URL(req.url).pathname.split("/").filter(Boolean);
  if (rest.length === 0) return !first.includes(".");
  return !ASSET_DIRECTORIES.has(first);
}

function isNativeHandoff(req: Request): boolean {
  let params = new URL(req.url).searchParams;
  return NATIVE_HANDOFF_PARAMS.some((name) => params.has(name));
}

function hasNextUiCookie(req: Request): boolean {
  let cookies = req.headers.get("Cookie") ?? "";
  return cookies.split(";").some((cookie) => cookie.trim() === `${UI_VARIANT_COOKIE}=${NEXT_UI_VARIANT}`);
}
