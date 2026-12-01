import { NEXT_UI_VARIANT, UI_VARIANT_COOKIE } from "@gadgets/workshop-shared/feature-flags";

// The new UI's page among the assets. Assets' `html_handling` redirects `/next.html` to `/next`,
// so this asks for `/next` directly.
const NEXT_UI_PAGE = "/next";

// The query parameters of a native app's sign-in handoff (docs/oauth-signin.md). Only the old
// UI's page confirms and completes that handoff, so it is drawn for one whatever the cookie says.
const NATIVE_HANDOFF_PARAMS = ["cfos_native_state", "cfos_native_key"];

// The extensions of the files the Workshop's assets hold (both UIs' builds, their `public/`
// directories and pdf.js's resources). A path ending in one is a file; any other path, dotted or
// not, is an app route, since app routes carry ids with dots in them, such as the template
// `/library/templates/format.document`. A new kind of file in the assets needs its extension here.
const ASSET_EXTENSIONS = new Set([
  "bcmap", "css", "html", "icc", "ico", "js", "json", "map", "mjs", "pfb", "png", "svg", "ttf",
  "txt", "wasm", "webmanifest", "webp", "woff", "woff2",
]);

/**
 * Serves a request from the Workshop's assets, where the backend serves the pages itself. A page
 * (a GET or HEAD for HTML at a path that is not an asset file) is the new UI's when the request
 * carries `UI_VARIANT_COOKIE` and is not a native sign-in handoff, and the old UI's otherwise. Both UIs read the same API, which
 * authorizes on its own, so a hand-set cookie only changes which page is drawn.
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
  let lastSegment = new URL(req.url).pathname.split("/").pop() ?? "";
  let dot = lastSegment.lastIndexOf(".");
  return dot < 0 || !ASSET_EXTENSIONS.has(lastSegment.slice(dot + 1).toLowerCase());
}

function isNativeHandoff(req: Request): boolean {
  let params = new URL(req.url).searchParams;
  return NATIVE_HANDOFF_PARAMS.some((name) => params.has(name));
}

function hasNextUiCookie(req: Request): boolean {
  let cookies = req.headers.get("Cookie") ?? "";
  return cookies.split(";").some((cookie) => cookie.trim() === `${UI_VARIANT_COOKIE}=${NEXT_UI_VARIANT}`);
}
