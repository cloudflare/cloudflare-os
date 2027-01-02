// A small stateful stand-in for Cloudflare's API, for tests only. The story it tells: the Worker
// `api` started failing when version 3 went live.

export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const TOKEN = "fake-token";
/** A token that can read Workers settings and logs, but not their code. */
const METADATA_TOKEN = "fake-metadata-token";
/** A token that can read everything about the Worker `web`, but no other Worker, nor all logs. */
const PARTIAL_TOKEN = "fake-partial-token";
/** A token that can read everything, until `/narrow` leaves it with what the partial one can. */
const NARROWING_TOKEN = "fake-narrowing-token";
const WITHDRAWN_TOKEN = "withdrawn-token";
/** A token that can read nothing about Workers. */
const BILLING_TOKEN = "fake-billing-token";
/**
 * Sign-in codes: a normal one, one whose tokens expire at once, one whose token Cloudflare has
 * since revoked, one that granted no Workers access, one that granted everything but reading
 * code and deploying, one whose role covers only some Workers, one whose role can be cut to that,
 * one whose token Cloudflare can withdraw, and one whose renewed tokens expire at once too.
 */
export const CODES = {
  good: "good",
  expiring: "expiring",
  revoked: "revoked",
  billing: "billing",
  metadata: "metadata",
  partial: "partial",
  narrowing: "narrowing",
  withdrawn: "withdrawn",
  brief: "brief",
};
/** The code of every version. */
export const SOURCE = "export default { fetch: () => new Response('ok') };\n";
export const GOOD_VERSION = "2b6f0c1e-7d1a-4c55-9a53-3f0a5b1c2d02";
/** The version an upload makes. */
export const UPLOADED_VERSION = "5d9e1b7a-4c3f-4e21-9a80-6b2f7c1d8e04";
export const BAD_VERSION = "3c7a1d2f-8e2b-4d66-8b64-4a1b6c2d3e03";

type Deployment = {
  id: string;
  created_on: string;
  source: string;
  strategy: string;
  author_email: string;
  versions: { version_id: string; percentage: number }[];
};

export type Sent = { method: string; path: string; authorization: string | null; body: string };

const reply = (result: unknown, status = 200) =>
  Response.json({ success: true, errors: [], messages: [], result }, { status });
const fail = (status: number, code: number, message: string) =>
  Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });

export function createFakeCloudflare(now = Date.now()) {
  let made = 0;
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const deployment = (id: string, version: string, minutes: number): Deployment => ({
    id,
    created_on: ago(minutes),
    source: "wrangler",
    strategy: "percentage",
    author_email: "dev@example.com",
    versions: [{ version_id: version, percentage: 100 }],
  });
  const versions = [
    { id: BAD_VERSION, number: 3, message: "Read cart totals from the new schema", minutes: 30 },
    { id: GOOD_VERSION, number: 2, message: "Cache product lookups", minutes: 2880 },
  ].map(({ id, number, message, minutes }) => ({
    id,
    number,
    metadata: { created_on: ago(minutes), author_email: "dev@example.com", source: "wrangler" },
    annotations: { "workers/message": message },
  }));
  const workers: Record<string, Deployment[]> = {
    api: [
      deployment("d0000000-0000-4000-8000-000000000003", BAD_VERSION, 30),
      deployment("d0000000-0000-4000-8000-000000000002", GOOD_VERSION, 2880),
    ],
    web: [deployment("d0000000-0000-4000-8000-000000000001", GOOD_VERSION, 9000)],
  };
  const event = (minutes: number, version: string, level: string, message: string) => ({
    timestamp: now - minutes * 60_000,
    dataset: "cloudflare-workers",
    source: { level, message },
    $metadata: { id: `event-${minutes}`, service: "api", level, message },
    $workers: {
      scriptName: "api",
      scriptVersion: { id: version },
      outcome: level === "error" ? "exception" : "ok",
      event: { request: { method: "GET", path: "/cart" } },
    },
  });
  const crash = "TypeError: Cannot read properties of undefined (reading 'total')";
  const events = [
    event(4, BAD_VERSION, "error", crash),
    event(11, BAD_VERSION, "error", crash),
    event(26, BAD_VERSION, "error", crash),
    event(41, GOOD_VERSION, "info", "GET /cart 200"),
    event(55, GOOD_VERSION, "info", "GET /cart 200"),
  ];
  const sent: Sent[] = [];

  let refreshes = 0;
  /** How often a Worker was deleted and created again, which gives it another permanent ID. */
  const replaced = new Map<string, number>();
  const permanentId = (name: string) => `${name}-permanent-id${replaced.get(name) ?? ""}`;
  let narrowed = false;
  let withdrawn = false;
  let lost: { lands: boolean } | undefined;
  // Each refresh token works once.
  const live = new Set<string>();

  function tokens(form: URLSearchParams): Response {
    const code = form.get("code");
    const old = form.get("refresh_token");
    const known = code !== null ? code in CODES && form.has("code_verifier") : live.delete(old ?? "");
    if (!known) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const brief = code === CODES.brief || !!old?.startsWith("brief-");
    const refreshToken = `${brief ? "brief" : "refresh"}-${(refreshes += 1)}`;
    live.add(refreshToken);
    const billing = "offline_access aig.read aig.run user-details.read account-settings.read";
    const metadata = "workers-observability.read workers-scripts.metadata_read";
    const workers = code === CODES.metadata ? metadata : `${metadata} workers-scripts.edit`;
    const token =
      {
        [CODES.metadata]: METADATA_TOKEN,
        [CODES.partial]: PARTIAL_TOKEN,
        [CODES.narrowing]: NARROWING_TOKEN,
        [CODES.billing]: BILLING_TOKEN,
        [CODES.withdrawn]: WITHDRAWN_TOKEN,
      }[code ?? ""] ?? TOKEN;
    return Response.json({
      access_token: code === CODES.revoked ? "revoked" : token,
      refresh_token: refreshToken,
      expires_in: brief || code === CODES.expiring ? 1 : 3600,
      scope: code === CODES.billing ? billing : `${billing} ${workers}`,
    });
  }

  async function handle(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const path = pathname.replace("/client/v4", "");
    const authorization = request.headers.get("authorization");
    const body = await request.text();
    sent.push({ method: request.method, path, authorization, body });
    if (pathname === "/oauth2/token") return tokens(new URLSearchParams(body));
    if (pathname === "/oauth2/expire-all") {
      live.clear();
      return reply(null);
    }
    if (pathname === "/replace") {
      const worker = searchParams.get("worker")!;
      replaced.set(worker, (replaced.get(worker) ?? 0) + 1);
      return reply(null);
    }
    if (pathname === "/narrow") {
      narrowed = true;
      return reply(null);
    }
    // The next deployment gets no clear answer. Whether it takes effect is up to the caller.
    if (pathname === "/lose-answer") {
      lost = { lands: searchParams.has("lands") };
      return reply(null);
    }
    if (pathname === "/withdraw") {
      withdrawn = true;
      return reply(null);
    }
    if (authorization === `Bearer ${BILLING_TOKEN}`) {
      return path === "/accounts" ? reply([{ id: ACCOUNT, name: "Fake Shop" }]) : fail(403, 10000, "Authentication error");
    }
    const narrowing = authorization === `Bearer ${NARROWING_TOKEN}`;
    const partial = authorization === `Bearer ${PARTIAL_TOKEN}` || (narrowing && narrowed);
    const visible = Object.keys(workers).filter((worker) => !partial || worker === "web");
    const withdrawable = authorization === `Bearer ${WITHDRAWN_TOKEN}` && !withdrawn;
    const canReadCode = authorization === `Bearer ${TOKEN}` || narrowing || partial || withdrawable;
    if (!canReadCode && authorization !== `Bearer ${METADATA_TOKEN}`) {
      return fail(401, 10000, "Authentication error");
    }
    if (path === "/accounts") return reply([{ id: ACCOUNT, name: "Fake Shop" }]);

    const workersPath = `/accounts/${ACCOUNT}/workers`;
    if (!path.startsWith(`${workersPath}/`)) return fail(403, 9109, "Unauthorized to access account");
    const [group, named, resource, id] = path.slice(workersPath.length + 1).split("/");
    // Only the newer path also takes a Worker's permanent ID.
    const ids = Object.keys(workers).map((worker) => [permanentId(worker), worker]);
    const name = (group === "workers" && Object.fromEntries(ids)[named!]) || named;
    if (group === "observability" && name === "queries") {
      return partial ? fail(403, 10000, "Authentication error") : reply([]);
    }
    // Asked by a role that covers only some Workers, it leaves the others out and does not say so.
    if (group === "observability") return telemetry(resource!, body);
    if (name && workers[name] && !visible.includes(name)) return fail(403, 10000, "Authentication error");
    if (group === "workers" && !name) {
      const size = Number(searchParams.get("per_page") ?? 10);
      const start = (Number(searchParams.get("page") ?? 1) - 1) * size;
      // `api` calls `web`, so `web` says that `api` uses it, on whichever page it is.
      const usedBy = { web: { workers: [{ id: permanentId("api"), name: "api" }] } };
      return reply(
        visible.slice(start, start + size).map((worker) => ({
          id: permanentId(worker), name: worker, references: usedBy[worker as "web"] ?? {},
        })),
      );
    }
    // `cf workers versions` uses this newer path, which lists versions without a wrapper.
    if (group === "workers" && workers[name!] && resource === "versions" && request.method === "GET") {
      // This path has no `metadata` wrapper either.
      const flat = ({ metadata, ...version }: (typeof versions)[number]) => ({
        ...version,
        created_on: metadata.created_on,
      });
      if (!id) return reply(versions.map(flat));
      const version = id === "latest" ? versions[0] : versions.find((v) => v.id.startsWith(id));
      if (!version) return fail(404, 10021, "Version not found.");
      if (!canReadCode) return fail(403, 10000, "Authentication error");
      const module = { name: "main.js", content_type: "application/javascript+module" };
      const modules = [{ ...module, content_base64: btoa(SOURCE) }];
      const included = searchParams.get("include")?.startsWith("modules") ? { modules } : {};
      return reply({ ...flat(version), ...included });
    }
    if (group === "workers" && workers[name!] && resource === "versions" && request.method === "POST") {
      const version = { ...versions[0]!, id: UPLOADED_VERSION, number: versions[0]!.number + 1 };
      versions.unshift(version);
      return reply(version);
    }
    if (group === "workers" && workers[name!] && !resource) {
      return reply({ id: permanentId(name!), name });
    }
    if (group === "workers" && name && !workers[name]) {
      return fail(404, 10007, "This Worker does not exist on your account.");
    }
    // What `cf` reads before it uploads, to warn about changes made elsewhere.
    if (group === "services" && name) {
      const script = { id: name, tag: permanentId(name), last_deployed_from: "cf_cli" };
      return workers[name]
        ? reply({ id: name, default_environment: { environment: "production", script } })
        : fail(404, 10090, "This Worker does not exist on your account.");
    }
    if (group !== "scripts") return fail(501, 1, "The fake Cloudflare API does not cover this.");
    if (!name) return reply(visible.map((worker) => ({ id: worker, tag: permanentId(worker) })));
    const deployments = workers[name];
    if (!deployments) return fail(404, 10007, "This Worker does not exist on your account.");
    if (resource === "content" && request.method === "GET") {
      return canReadCode ? new Response(SOURCE) : fail(403, 10000, "Authentication error");
    }
    if (resource === "deployments" && request.method === "POST") return deploy(deployments, body);
    if (resource === "deployments") return reply({ deployments });
    if (resource === "versions" && request.method === "GET") {
      if (!id) return reply({ items: versions });
      const version = versions.find((v) => v.id === id);
      return version ? reply(version) : fail(404, 10021, "Version not found.");
    }
    if (resource === "versions") {
      const version = { ...versions[0]!, id: UPLOADED_VERSION, number: versions[0]!.number + 1 };
      versions.unshift(version);
      return reply({ ...version, startup_time_ms: 3 });
    }
    if (resource === "settings") return reply({ bindings: [], compatibility_date: "2026-01-01", tags: [] });
    if (resource === "secrets") return reply([{ name: "KEY", type: "secret_text" }]);
    if (resource === "subdomain") return reply({ enabled: true, previews_enabled: true });
    if (resource === "script-settings") return reply({ logpush: false });
    return fail(501, 1, "The fake Cloudflare API does not cover this.");
  }

  function deploy(deployments: Deployment[], body: string): Response {
    const wanted = (JSON.parse(body) as Pick<Deployment, "versions">).versions;
    if (!wanted?.every((w) => versions.some((v) => v.id === w.version_id))) {
      return fail(400, 10021, "No such version.");
    }
    const created = {
      ...deployment(`d1000000-0000-4000-8000-${String((made += 1)).padStart(12, "0")}`, "", 0),
      created_on: new Date(now).toISOString(),
      source: "api",
      versions: wanted,
    };
    const unclear = lost;
    lost = undefined;
    if (!unclear || unclear.lands) deployments.unshift(created);
    return unclear ? fail(502, 10013, "Unknown error") : reply(created);
  }

  function telemetry(kind: string, body: string): Response {
    if (kind === "keys") {
      return reply(
        ["$metadata.level", "$metadata.message", "$metadata.service", "$workers.scriptVersion.id"].map(
          (key) => ({ key, type: "string", lastSeenAt: now }),
        ),
      );
    }
    const query = JSON.parse(body) as {
      view?: string;
      timeframe: { from: number; to: number };
      limit?: number;
      parameters?: object;
    };
    // The real API looks for a saved query then.
    if (!query.parameters) return fail(400, 1, "Query not found");
    if (kind !== "query" || query.view !== "events") {
      return fail(400, 1, 'The fake Cloudflare API answers only telemetry queries with view "events".');
    }
    const { from, to } = query.timeframe;
    const found = events.filter((e) => e.timestamp >= from && e.timestamp <= to);
    return reply({
      events: { events: found.slice(0, query.limit), count: found.length },
      run: { status: "COMPLETED", timeframe: query.timeframe },
    });
  }

  return { handle, sent };
}
