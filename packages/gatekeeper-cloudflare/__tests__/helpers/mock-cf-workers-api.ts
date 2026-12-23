/**
 * Shared fail-closed mock Cloudflare Workers API router for Node (`action-table.test.ts`)
 * and workerd (`worker.ts`) tests.
 *
 * Each registered worker config is read dynamically on every request, so tests can mutate
 * config fields (e.g. `worker.secrets`, `worker.deployments`, `worker.versions`) or attach
 * per-endpoint overrides without rewriting the standard Workers API route dispatch table.
 */

/** Normalized parsed upload request from either legacy multipart or modern JSON `POST .../versions`. */
export interface ParsedMockVersionUpload {
  readonly isJson: boolean;
  readonly metadata: Record<string, unknown>;
  readonly filenames: readonly string[];
  readonly moduleBytes: ReadonlyMap<string, Uint8Array>;
  readonly moduleTexts: ReadonlyMap<string, string>;
  readonly moduleContentTypes: ReadonlyMap<string, string>;
}

/**
 * Parses either a legacy multipart `FormData` upload or a modern JSON `WorkersVersionInput`
 * upload from `MockWorkersRouteContext` so test mocks work across both upload endpoints.
 */
export async function readMockVersionUpload(
  ctx: MockWorkersRouteContext,
): Promise<ParsedMockVersionUpload> {
  const contentType = (ctx.req.headers.get("content-type") ?? "").toLowerCase();
  const isForm =
    ctx.init?.body instanceof FormData || contentType.includes("multipart/form-data");
  const moduleBytes = new Map<string, Uint8Array>();
  const moduleTexts = new Map<string, string>();
  const moduleContentTypes = new Map<string, string>();
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

  if (isForm) {
    const form = ctx.init?.body instanceof FormData ? ctx.init.body : await ctx.formData();
    const metaPart = form.get("metadata");
    const metaText = metaPart instanceof Blob ? await metaPart.text() : String(metaPart ?? "{}");
    const metadata = JSON.parse(metaText) as Record<string, unknown>;
    const filenames: string[] = [];
    for (const [key, value] of form.entries()) {
      if (key === "metadata") continue;
      filenames.push(key);
      if (value instanceof Blob) {
        const bytes = new Uint8Array(await value.arrayBuffer());
        moduleBytes.set(key, bytes);
        moduleTexts.set(key, decoder.decode(bytes));
        moduleContentTypes.set(key, value.type);
      } else {
        const text = String(value);
        moduleBytes.set(key, new TextEncoder().encode(text));
        moduleTexts.set(key, text);
        moduleContentTypes.set(key, "text/plain");
      }
    }
    return {
      isJson: false,
      metadata,
      filenames: filenames.toSorted(),
      moduleBytes,
      moduleTexts,
      moduleContentTypes,
    };
  }

  const metadata = await ctx.json<Record<string, unknown>>();
  const rawModules = Array.isArray(metadata.modules) ? metadata.modules : [];
  const filenames: string[] = [];
  for (const rawMod of rawModules) {
    if (!rawMod || typeof rawMod !== "object") continue;
    const mod = rawMod as {
      name?: unknown;
      content_type?: unknown;
      content_base64?: unknown;
    };
    if (typeof mod.name !== "string") continue;
    filenames.push(mod.name);
    if (typeof mod.content_base64 === "string") {
      const binary = atob(mod.content_base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      moduleBytes.set(mod.name, bytes);
      moduleTexts.set(mod.name, decoder.decode(bytes));
    }
    if (typeof mod.content_type === "string") {
      moduleContentTypes.set(mod.name, mod.content_type);
    }
  }
  return {
    isJson: true,
    metadata,
    filenames: filenames.toSorted(),
    moduleBytes,
    moduleTexts,
    moduleContentTypes,
  };
}

/** Parsed HTTP request context passed to mock route handlers. */
export interface MockWorkersRouteContext {
  readonly req: Request;
  readonly url: URL;
  readonly pathname: string;
  readonly method: string;
  readonly input: RequestInfo | URL;
  readonly init: RequestInit | undefined;
  /** Reads the request body as JSON (clones the request so handlers stay safe). */
  json<T = Record<string, unknown>>(): Promise<T>;
  /** Reads the request body as UTF-8 text. */
  text(): Promise<string>;
  /** Reads the request body as FormData. */
  formData(): Promise<FormData>;
}

/** Route handler return type: return a `Response` to handle, or `undefined` to fall through. */
export type MockRouteHandler = (
  ctx: MockWorkersRouteContext,
) => Response | undefined | Promise<Response | undefined>;

/** Standard deployment record returned by `GET /workers/scripts/{name}/deployments`. */
export interface MockDeploymentEntry {
  id: string;
  created_on?: string;
  versions: Array<{ version_id: string; percentage: number }>;
  [key: string]: unknown;
}

/** Standard version summary item returned by `GET /workers/scripts/{name}/versions`. */
export interface MockVersionSummary {
  id: string;
  number?: number;
  created_on?: string;
  [key: string]: unknown;
}

/**
 * Declarative per-Worker mock state and route overrides.
 * All mutable arrays/objects are inspected dynamically on each request.
 */
export interface MockWorkerConfig {
  /** Legacy script name segment (`/workers/scripts/{scriptName}/...`). */
  scriptName: string;
  /** Optional modern Worker UUID/ID (`/workers/workers/{workerId}/...`). Defaults to `worker-${scriptName}`. */
  workerId?: string;
  /** Additional fields merged into the `GET /workers/workers/{id|name}` result. */
  workerExtra?: Record<string, unknown>;
  /** Subdomain object returned by both modern Worker GET and legacy `/subdomain` GET. */
  subdomain?: Record<string, unknown>;
  /** Settings object returned by `GET /workers/scripts/{name}/settings`. */
  settings?: Record<string, unknown>;
  /** Secret list returned by `GET /workers/scripts/{name}/secrets`. */
  secrets?: Array<Record<string, unknown>>;
  /** `has_assets` in `GET /workers/scripts`. Defaults to whether settings or versions show assets. */
  hasAssets?: boolean;
  /** Deployment list returned by `GET /workers/scripts/{name}/deployments`. */
  deployments?: MockDeploymentEntry[];
  /** Version summary items returned by `GET /workers/scripts/{name}/versions`. */
  versions?: MockVersionSummary[];
  /**
   * Detailed version payloads keyed by version ID (or `"latest"`), served for both
   * `GET /workers/workers/{id|name}/versions/{vid}` and `GET /workers/scripts/{name}/versions/{vid}`.
   * Values may be plain objects, `Response` instances, or factories receiving the route context.
   */
  versionDetails?: Record<
    string,
    | Record<string, unknown>
    | Response
    | ((
        ctx: MockWorkersRouteContext,
        versionId: string,
        isModern: boolean,
      ) => Record<string, unknown> | Response)
  >;
  /** When true, modern `GET /workers/workers/{id|name}` returns 404. */
  missingModernWorker?: boolean;
  /** When true, legacy `GET /workers/scripts/{name}/subdomain` returns 404. */
  missingSubdomain?: boolean;
  /** Per-route override hooks (return `undefined` to fall back to the declarative default). */
  onGetWorker?: MockRouteHandler;
  onGetSettings?: MockRouteHandler;
  onGetSecrets?: MockRouteHandler;
  onPutSecret?: MockRouteHandler;
  onDeleteSecret?: (
    ctx: MockWorkersRouteContext,
    secretName: string,
  ) => Response | undefined | Promise<Response | undefined>;
  onGetSubdomain?: MockRouteHandler;
  onPostSubdomain?: MockRouteHandler;
  onGetDeployments?: MockRouteHandler;
  onPostDeployments?: MockRouteHandler;
  onGetVersions?: (
    ctx: MockWorkersRouteContext,
    isModern: boolean,
  ) => Response | undefined | Promise<Response | undefined>;
  onGetVersion?: (
    ctx: MockWorkersRouteContext,
    versionId: string,
    isModern: boolean,
  ) => Response | undefined | Promise<Response | undefined>;
  onPostVersions?: (
    ctx: MockWorkersRouteContext,
    isModern: boolean,
  ) => Response | undefined | Promise<Response | undefined>;
  onDeleteScript?: MockRouteHandler;
  onGetScriptContent?: MockRouteHandler;
}

/** Options for {@link createMockWorkersRouter}. */
export interface MockWorkersRouterOptions {
  /** Declarative Worker definitions served by this router. */
  workers?: MockWorkerConfig[];
  /** Optional hook executed before built-in route matching. */
  before?: MockRouteHandler;
  /** Optional handler for `POST /oauth2/token`. */
  onOAuthToken?: MockRouteHandler;
  /** Optional fallback handler for unmatched requests. Defaults to throwing fail-closed. */
  fallback?: (ctx: MockWorkersRouteContext) => Response | Promise<Response>;
  /** Optional label included in the default fail-closed error message. */
  label?: string;
}

/** Builds a standard Cloudflare API `{ success: true, errors: [], messages: [], result }` JSON response. */
export function cfOk(result: unknown, status = 200): Response {
  return Response.json({ success: true, errors: [], messages: [], result }, { status });
}

/** Builds a standard Cloudflare API `{ success: false, errors: [{ code, message }], messages: [] }` JSON response. */
export function cfErr(status: number, message: string, code = 10000): Response {
  return Response.json({ success: false, errors: [{ code, message }], messages: [] }, { status });
}

/** Builds a standard Cloudflare API 404 (`code: 10007`) JSON response. */
export function cfNotFound(message = "not found"): Response {
  return cfErr(404, message, 10007);
}

/** Builds a standard Cloudflare API 401 (`code: 10000`) JSON response. */
export function cfAuthError(message = "Authentication error"): Response {
  return cfErr(401, message, 10000);
}

/** Default settings payload returned when a worker config omits `settings`. */
export const DEFAULT_WORKER_SETTINGS: Readonly<Record<string, unknown>> = {
  compatibility_date: "2026-01-15",
  compatibility_flags: [],
  usage_model: "standard",
  bindings: [],
};

/** Default subdomain payload returned when a worker config omits `subdomain`. */
export const DEFAULT_WORKER_SUBDOMAIN: Readonly<Record<string, unknown>> = {
  enabled: false,
  previews_enabled: false,
};

/** Parses a `fetch(input, init)` invocation into a normalized route context. */
export function parseMockRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
): MockWorkersRouteContext {
  const urlStr =
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const req = input instanceof Request ? input : new Request(urlStr, init);
  const url = new URL(req.url);
  const method = (init?.method ?? req.method ?? "GET").toUpperCase();
  return {
    req,
    url,
    pathname: url.pathname,
    method,
    input,
    init,
    json: async <T = Record<string, unknown>>() => (await req.clone().json()) as T,
    text: async () => await req.clone().text(),
    formData: async () => await req.clone().formData(),
  };
}

function matchesModernId(segment: string, worker: MockWorkerConfig): boolean {
  const workerId = worker.workerId ?? `worker-${worker.scriptName}`;
  return segment === worker.scriptName || segment === workerId;
}

async function dispatchWorkerRoute(
  ctx: MockWorkersRouteContext,
  worker: MockWorkerConfig,
): Promise<Response | undefined> {
  const { pathname, method } = ctx;
  const workerId = worker.workerId ?? `worker-${worker.scriptName}`;

  // Modern Worker routes: /accounts/{acct}/workers/workers/{id|name}[/versions[/{vid}]]
  const modernMatch = /\/workers\/workers\/([^/]+)(?:\/versions(?:\/([^/]+))?)?$/.exec(pathname);
  if (modernMatch) {
    const [, rawTarget, rawVerId] = modernMatch;
    const target = decodeURIComponent(rawTarget ?? "");
    if (!matchesModernId(target, worker)) return undefined;

    if (rawVerId !== undefined) {
      const versionId = decodeURIComponent(rawVerId);
      if (method === "GET") {
        if (worker.onGetVersion) {
          const res = await worker.onGetVersion(ctx, versionId, true);
          if (res) return res;
        }
        if (versionId === "latest" && worker.versionDetails?.["latest"] === undefined && worker.onGetVersions) {
          const listRes = await worker.onGetVersions(ctx, true);
          if (listRes) {
            if (!listRes.ok) return listRes;
            const body = (await listRes.clone().json()) as { result?: unknown };
            const items = Array.isArray(body.result)
              ? body.result
              : body.result && typeof body.result === "object" && Array.isArray((body.result as { items?: unknown }).items)
                ? (body.result as { items: unknown[] }).items
                : [];
            const first = items[0] as { id?: unknown } | undefined;
            if (!first) return cfNotFound("version latest not found");
            const latestId = typeof first.id === "string" ? first.id : undefined;
            if (latestId && worker.versionDetails?.[latestId] !== undefined) {
              return resolveVersionDetail(ctx, worker, latestId, true);
            }
            return cfOk(first);
          }
        }
        return resolveVersionDetail(ctx, worker, versionId, true);
      }
      return undefined;
    }

    if (pathname.endsWith("/versions")) {
      if (method === "POST" && worker.onPostVersions) {
        const res = await worker.onPostVersions(ctx, true);
        if (res) return res;
      }
      if (method === "GET") {
        if (worker.onGetVersions) {
          const res = await worker.onGetVersions(ctx, true);
          if (res) return res;
        }
        const all = worker.versions ?? [];
        const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
        const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
        return cfOk(all.slice((page - 1) * perPage, page * perPage));
      }
      return undefined;
    }

    if (method === "GET") {
      if (worker.onGetWorker) {
        const res = await worker.onGetWorker(ctx);
        if (res) return res;
      }
      if (worker.missingModernWorker) return cfNotFound("worker not found");
      return cfOk({
        id: workerId,
        name: worker.scriptName,
        ...(worker.subdomain !== undefined ? { subdomain: worker.subdomain } : {}),
        ...worker.workerExtra,
      });
    }
    if (method === "DELETE" && worker.onDeleteScript) {
      return await worker.onDeleteScript(ctx);
    }
    return undefined;
  }

  // Legacy Script routes: /accounts/{acct}/workers/scripts/{scriptName}[/...]
  const legacyMatch = /\/workers\/scripts\/([^/]+)(?:\/(.+))?$/.exec(pathname);
  if (!legacyMatch) return undefined;
  const scriptTarget = decodeURIComponent(legacyMatch[1] ?? "");
  if (scriptTarget !== worker.scriptName) return undefined;
  const tail = legacyMatch[2] ?? "";

  if (tail === "settings" && method === "GET") {
    if (worker.onGetSettings) {
      const res = await worker.onGetSettings(ctx);
      if (res) return res;
    }
    return cfOk(worker.settings ?? DEFAULT_WORKER_SETTINGS);
  }

  if (tail === "secrets") {
    if (method === "GET") {
      if (worker.onGetSecrets) {
        const res = await worker.onGetSecrets(ctx);
        if (res) return res;
      }
      return cfOk(worker.secrets ?? []);
    }
    if (method === "PUT" && worker.onPutSecret) {
      return await worker.onPutSecret(ctx);
    }
    return undefined;
  }

  if (tail.startsWith("secrets/") && method === "DELETE") {
    const secretName = decodeURIComponent(tail.slice("secrets/".length));
    if (worker.onDeleteSecret) {
      return await worker.onDeleteSecret(ctx, secretName);
    }
    return undefined;
  }

  if (tail === "subdomain") {
    if (method === "GET") {
      if (worker.onGetSubdomain) {
        const res = await worker.onGetSubdomain(ctx);
        if (res) return res;
      }
      if (worker.missingSubdomain) return cfNotFound("subdomain not found");
      return cfOk(worker.subdomain ?? DEFAULT_WORKER_SUBDOMAIN);
    }
    if (method === "POST" && worker.onPostSubdomain) {
      return await worker.onPostSubdomain(ctx);
    }
    return undefined;
  }

  if (tail === "deployments") {
    if (method === "GET") {
      if (worker.onGetDeployments) {
        const res = await worker.onGetDeployments(ctx);
        if (res) return res;
      }
      const all = worker.deployments ?? [];
      const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
      const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
      return cfOk({ deployments: all.slice((page - 1) * perPage, page * perPage) });
    }
    if (method === "POST" && worker.onPostDeployments) {
      return await worker.onPostDeployments(ctx);
    }
    return undefined;
  }

  if (tail === "versions") {
    if (method === "GET") {
      if (worker.onGetVersions) {
        const res = await worker.onGetVersions(ctx, false);
        if (res) return res;
      }
      const all = worker.versions ?? [];
      const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
      const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
      const items = all.slice((page - 1) * perPage, page * perPage);
      // Observed live: this route sends null instead of empty arrays when there are no versions.
      if (all.length === 0) return Response.json({ success: true, errors: null, messages: null, result: { items } });
      return cfOk({ items });
    }
    if (method === "POST" && worker.onPostVersions) {
      return await worker.onPostVersions(ctx, false);
    }
    return undefined;
  }

  if (tail.startsWith("versions/") && method === "GET") {
    const versionId = decodeURIComponent(tail.slice("versions/".length));
    if (worker.onGetVersion) {
      const res = await worker.onGetVersion(ctx, versionId, false);
      if (res) return res;
    }
    return resolveVersionDetail(ctx, worker, versionId, false);
  }

  if ((tail === "" || tail === "content/v2") && method === "GET" && worker.onGetScriptContent) {
    return await worker.onGetScriptContent(ctx);
  }

  if (tail === "" && method === "DELETE" && worker.onDeleteScript) {
    return await worker.onDeleteScript(ctx);
  }

  return undefined;
}

function resolveVersionDetail(
  ctx: MockWorkersRouteContext,
  worker: MockWorkerConfig,
  versionId: string,
  isModern: boolean,
): Response {
  const details = worker.versionDetails;
  const direct = details?.[versionId];
  const resolved =
    direct !== undefined
      ? direct
      : versionId === "latest" && worker.versions?.[0]?.id
        ? (details?.[worker.versions[0].id] ?? (isModern ? worker.versions[0] : undefined))
        : undefined;
  if (resolved === undefined) {
    // Codes observed live: the modern route tells an empty Worker from an unknown version.
    if (!isModern) return cfErr(404, `version ${versionId} not found`, 100146);
    return worker.versions?.length
      ? cfErr(404, `version ${versionId} not found`, 10071)
      : cfErr(404, "This Worker has no versions", 10222);
  }
  if (typeof resolved === "function") {
    const value = resolved(ctx, versionId, isModern);
    return value instanceof Response ? value : cfOk(value);
  }
  if (resolved instanceof Response) return resolved;
  if (isModern && typeof resolved === "object" && resolved !== null && "modules" in resolved) {
    const inc = ctx.url.searchParams.get("include");
    if (inc !== "modules" && inc !== "modules,sourcemaps") {
      const copy = { ...(resolved as Record<string, unknown>) };
      delete copy.modules;
      return cfOk(copy);
    }
    if (inc === "modules" && Array.isArray((resolved as { modules?: unknown }).modules)) {
      const filtered = (resolved as { modules: Array<{ name?: string; content_type?: string }> }).modules.filter(
        (m) => m?.content_type !== "application/source-map" && !m?.name?.endsWith(".map"),
      );
      return cfOk({ ...(resolved as Record<string, unknown>), modules: filtered });
    }
  }
  return cfOk(resolved);
}

/**
 * Creates a fail-closed `fetch` implementation that routes Cloudflare Workers API requests
 * to declarative worker configs and optional override hooks.
 */
export function createMockWorkersRouter(
  options: MockWorkersRouterOptions = {},
): typeof fetch {
  const workers = options.workers ?? [];
  const label = options.label ?? "mock Workers API";

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const ctx = parseMockRequest(input, init);

    if (options.before) {
      const res = await options.before(ctx);
      if (res) return res;
    }

    if (ctx.pathname.endsWith("/oauth2/token") && ctx.method === "POST" && options.onOAuthToken) {
      const res = await options.onOAuthToken(ctx);
      if (res) return res;
    }

    for (const worker of workers) {
      const res = await dispatchWorkerRoute(ctx, worker);
      if (res) return res;
    }

    if (ctx.method === "GET" && workers.length > 0 && ctx.pathname.endsWith("/workers/scripts")) {
      const showsAssets = (source: unknown): boolean => /"assets":\{|"type":"assets"/.test(JSON.stringify(source));
      return cfOk(workers.map((worker) => ({
        id: worker.scriptName,
        has_assets: worker.hasAssets ?? showsAssets([worker.settings, worker.versionDetails]),
      })));
    }

    if (options.fallback) {
      return await options.fallback(ctx);
    }

    throw new Error(`Unexpected fetch in ${label}: ${ctx.method} ${ctx.pathname}${ctx.url.search}`);
  }) as typeof fetch;
}
