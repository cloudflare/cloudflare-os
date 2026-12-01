// The public origin of a gadgets instance. Routes by path prefix to the workshop backend and
// whichever gatekeepers are bound, and serves the workshop frontend for everything else.
//
// Routing config IS the binding set: gatekeepers are discovered by scanning `GATEKEEPER_*` env
// keys, so installing a gatekeeper only requires re-deploying this worker with one more service
// binding — no code or config changes here.
//
// The same worker doubles as the dev router (`pnpm dev-server` at the repo root): dev has no
// `ASSETS` binding, so frontend requests fall through to the backend instead.

// gatekeeper-email's entrypoint: a WorkerEntrypoint whose optional email() handler is present.
type EmailEntrypoint = CloudflareWorkersModule.WorkerEntrypoint &
    Required<Pick<CloudflareWorkersModule.WorkerEntrypoint, "email">>;

export interface Env {
  WORKSHOP_BACKEND: Fetcher;
  /** Present in production (wrangler.jsonc assets stanza); absent in dev. */
  ASSETS?: Fetcher;
  /** Dormant until custom domains + Email Routing exist; the handler ships anyway. */
  GATEKEEPER_EMAIL?: Service<EmailEntrypoint>;
  /**
   * This Worker's version, injected by the service that installed the deployment (no config here
   * declares it). Typed structurally because its shape is not ours to guarantee.
   */
  CF_VERSION_METADATA?: { tag?: unknown };
  [key: string]: unknown;
}

/**
 * Carries the router's version tag to the backend, which reports it to admins as part of the
 * deployment's "modified" check. The backend's copy of this name is ROUTER_VERSION_HEADER in
 * packages/workshop-backend/src/deployment-updates.ts (the router does not depend on
 * workshop-shared). It is a display label, never authority: any request reaching the backend could
 * carry it, which is why the router overwrites whatever value a client sent.
 */
const ROUTER_VERSION_HEADER = "Cloudflare-OS-Router-Version";

/** Forwards `req` to the backend, stamped with this router's version tag. */
function forwardToBackend(req: Request, env: Env): Promise<Response> {
  const tag = env.CF_VERSION_METADATA?.tag;
  const headers = new Headers(req.headers);
  headers.set(ROUTER_VERSION_HEADER, typeof tag === "string" ? tag : "");
  return env.WORKSHOP_BACKEND.fetch(new Request(req, { headers }));
}

/**
 * Where a Workshop browser asks what a fresh request reaches; the copy of VERSION_PATH in
 * workshop-shared. The backend answers its own version, to which a router serving the frontend
 * adds `assets`, the build id of the frontend it serves.
 */
const VERSION_PATH = "/api/version";

/** The file holding the build id, at the root of the assets (ASSETS_BUILD_ID_FILE in scripts/assets-build-id.ts). */
const ASSETS_BUILD_ID_PATH = "/assets-build-id";

/** A build id as scripts/assets-build-id.ts names one. */
const ASSETS_BUILD_ID = /^[0-9a-f]+$/;

/** Answers VERSION_PATH: the backend's answer, with the build id of the frontend `assets` serve. */
async function answerVersion(req: Request, env: Env, assets: Fetcher): Promise<Response> {
  const [backend, build] = await Promise.all([
    forwardToBackend(req, env),
    assets.fetch(new URL(ASSETS_BUILD_ID_PATH, req.url)),
  ]);
  if (!backend.ok) return backend;
  // A build without the file is answered with its index.html, which is no build id.
  const id = build.ok ? (await build.text()).trim() : "";
  return Response.json({ ...await backend.json<object>(), assets: ASSETS_BUILD_ID.test(id) ? id : null },
      { headers: { "Cache-Control": "no-store" } });
}

/**
 * The cookie that asks for the new Workshop UI's page; copies of UI_VARIANT_COOKIE and
 * NEXT_UI_VARIANT in workshop-shared/src/feature-flags.ts.
 */
const NEXT_UI_COOKIE = "cfos-ui=next";

/**
 * The new UI's page among the assets, where they hold both UIs (workshop-app's
 * `build:workshop-assets`). `html_handling` redirects `/next.html` to `/next`, so this asks for
 * `/next` directly. Assets holding only the old UI answer it with their SPA fallback, the old page.
 */
const NEXT_UI_PAGE = "/next";

/**
 * Serves `req` from the assets. A page (a GET or HEAD for HTML at a path with no file extension)
 * is the new UI's when the request carries NEXT_UI_COOKIE. Both UIs read the same API, which
 * authorizes on its own, so a hand-set cookie only changes which page is drawn. Pages reach this
 * only where the assets run the worker first for every path (a preview: see applyRouter in
 * scripts/preview/staging-config.ts); elsewhere the assets answer them before the worker runs.
 */
async function serveAssets(req: Request, assets: Fetcher): Promise<Response> {
  if (!isPageRequest(req)) return assets.fetch(req);
  const cookies = req.headers.get("Cookie") ?? "";
  const response = cookies.split(";").some((cookie) => cookie.trim() === NEXT_UI_COOKIE)
    ? await assets.fetch(new Request(new URL(NEXT_UI_PAGE, req.url), req))
    : await assets.fetch(req);
  const varied = new Response(response.body, response);
  varied.headers.append("Vary", "Cookie");
  return varied;
}

function isPageRequest(req: Request): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (!req.headers.get("Accept")?.includes("text/html")) return false;
  return !(new URL(req.url).pathname.split("/").pop() ?? "").includes(".");
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    for (const key of Object.keys(env)) {
      if (!key.startsWith("GATEKEEPER_")) continue;
      const suffix = key.slice("GATEKEEPER_".length).toLowerCase().replaceAll("_", "-");
      const prefix = `/gatekeeper/${suffix}`;
      if (url.pathname === prefix || url.pathname.startsWith(prefix + "/")) {
        return (env[key] as Fetcher).fetch(req);
      }
    }

    if (url.pathname === VERSION_PATH && req.method === "GET" && env.ASSETS) {
      return answerVersion(req, env, env.ASSETS);
    }

    if (url.pathname === "/api" || url.pathname.startsWith("/api/") ||
        url.pathname === "/blueprint-screenshot" ||
        url.pathname.startsWith("/blueprint-screenshot/")) {
      return forwardToBackend(req, env);
    }

    // Note: gatekeeper OAuth redirects land on the gatekeeper Workers themselves, at
    // `/gatekeeper/<name>/oauth` (handled by the loop above) — there are no backend /auth
    // callbacks.

    if (env.ASSETS) {
      return serveAssets(req, env.ASSETS);
    }

    // Dev only: with no assets binding here, everything else goes to the backend.
    //
    // In `run-local` mode the backend has a static `assets` binding configured (with
    // `run_worker_first` for the API routes), so it serves the pre-built single-page app for these
    // frontend requests. In normal dev mode the backend has no assets and frontend requests aren't
    // expected here -- run the Vite dev server with `pnpm dev-client` and open localhost:3000
    // directly instead. (We don't try to forward to localhost:3000 becaues it doesn't work well:
    // Vite's HMR socket gets disconnected every time wrangler restarts workerd.)
    return forwardToBackend(req, env);
  },

  async email(message, env) {
    if (!env.GATEKEEPER_EMAIL) {
      message.setReject("No email gatekeeper is installed on this instance.");
      return;
    }
    await env.GATEKEEPER_EMAIL.email(message);
  },
} satisfies ExportedHandler<Env>;
