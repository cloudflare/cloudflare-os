import {
  stripTrailingSlashes,
  type GatekeeperUser,
  type GatekeeperConnectCallback,
} from "@gadgets/workshop-shared/gatekeeper";
import { createLogger } from "@gadgets/observability/logger";
import { McpAccountBase, type ConnectedServer } from "@gadgets/mcp-shared/account";
import type { McpLogFields } from "@gadgets/mcp-shared/log";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "@gadgets/mcp-shared/fetch";
import { handleMcpHttpRequest } from "@gadgets/mcp-shared/http";
import {
  connectHandoffPageHtml,
  escapeHtml,
  htmlResponse,
  INVALID_LINK_HTML,
  PAGE_STYLE,
} from "@gadgets/mcp-shared/html";
import { formPageResponse } from "@gadgets/gatekeeper-kit/connect-pages";
import { readTextCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { McpAuthRequiredError, McpClient } from "@gadgets/mcp-shared/client";
import { resources, site, requestedScopes, type Root } from "./resources";
import { bylineProbe, canRead } from "./access";
import { EmDashApi, endpoint, parseJson, obj, sessionEnv, type WritePermission } from "./wire";

export const baseUrl = (env: Env) =>
  stripTrailingSlashes(env.BASE_URL ?? "http://localhost:8787/gatekeeper/emdash");
const logger = createLogger<McpLogFields>({ component: "gatekeeper.emdash", vendorId: "emdash" });

class TokenRejected extends Error {
  constructor() {
    super("EmDash rejected this personal token.");
  }
}

const slots = ["pat:", "extra:", "scopes:", "actor:", "types:", "expansion:"];

// Personal tokens have no scope introspection. Verify the selected card's
// reads on first connect and the whole proposed grant on expansion.
// Plugin calls have no side-effect-free scope check, so use OAuth or a
// separate connection for those. The provider still checks every write.
const tokenReads: Record<Root, string[]> = {
  // Public search ignores bearer credentials. Taxonomy reads enforce content:read.
  Site: ["schema/collections", "media", "menus", "taxonomies"],
  Collection: ["taxonomies"],
  Entry: ["taxonomies"],
  MediaLibrary: ["media"],
  MediaFolder: ["media/folders"],
  Asset: ["media"],
  Bylines: ["byline_list"],
  Byline: ["byline_list"],
  Taxonomies: ["taxonomies"],
  Taxonomy: ["taxonomies"],
  Layout: ["menus", "sections", "widget-areas"],
  Menu: ["menus"],
  Section: ["sections"],
  WidgetArea: ["widget-areas"],
  Schema: ["schema/collections"],
  CollectionModel: ["schema/collections"],
  BlockType: ["schema/block-types"],
  Moderation: ["admin/comments/counts"],
  Administration: ["auth/me", "settings"],
  Users: ["admin/users"],
  // Activation status enforces admin before indexing starts and on sites
  // without full-text search. Neither progress nor search stats does both.
  Maintenance: ["admin/media-usage/activation"],
  Redirects: ["redirects", "redirects/404s"],
  // Capabilities accepts any transfer scope. A particular operation card
  // also needs the inventory for that direction.
  Transfers: ["admin/transfer/capabilities"],
  Export: ["admin/transfer/exports"],
  Import: ["admin/transfer/imports"],
  PluginTools: [],
};

// The MCP client can include server-written JSON-RPC messages in its errors.
// Only the initial 401 challenge is needed by the OAuth discovery flow.
function probeMcp<T>(request: Promise<T>, discover = false) {
  return request.catch((error: unknown) => {
    if (discover && error instanceof McpAuthRequiredError) throw error;
    throw new Error("The EmDash MCP connection check failed.");
  });
}

function scopeCheck(scopes: string[]) {
  const granted = new Set(scopes);
  // EmDash keeps plugin calls separate from admin. Older content writers
  // already hold the two granular permissions for menus and taxonomies.
  if (granted.has("content:write")) {
    granted.add("menus:manage");
    granted.add("taxonomies:manage");
  }
  return (s: string) =>
    granted.has(s) ||
    (s === "mcp:tools" || s.startsWith("mcp:tools:")
      ? granted.has("mcp:tools")
      : granted.has("admin"));
}

export class EmDashAccount extends McpAccountBase<Env> {
  protected baseUrl() {
    return baseUrl(this.env);
  }
  protected log() {
    return logger;
  }
  protected override fetchOptions() {
    // The initial handshake and the byline permission probe create MCP
    // clients directly. Each client converts this to an absolute deadline.
    // A site is always a public HTTPS origin (see `site()` and the Worker's
    // `global_fetch_strictly_public` flag), so the MCP connectors' local-development
    // switch is ignored here.
    return { ...super.fetchOptions(), allowInsecure: false, timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS };
  }
  /** EmDash issues an independent refresh grant for each authorization code. */
  protected override readonly independentOAuthGrants = true;

  /**
   * EmDash 1.7 omits revocation_endpoint and reads a JSON body. Use this
   * convention only for EmDash's own issuer and token endpoint.
   */
  protected override async revokeOAuthToken(
    ...args: Parameters<McpAccountBase<Env>["revokeOAuthToken"]>
  ) {
    const [discovery, , token, , request] = args;
    const metadata = discovery.authorizationServerMetadata;
    const tokenEndpoint = metadata?.token_endpoint;
    if (tokenEndpoint && !("revocation_endpoint" in metadata && metadata.revocation_endpoint)) {
      const issuer = new URL(tokenEndpoint).origin + "/_emdash";
      if (metadata.issuer === issuer && tokenEndpoint === issuer + "/api/oauth/token") {
        const response = await request(tokenEndpoint + "/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }),
        });
        if (!response.ok) throw new Error("EmDash revocation failed with HTTP " + response.status);
        return;
      }
    }
    await super.revokeOAuthToken(...args);
  }
  protected mintAccount(): Fetcher<GatekeeperUser> {
    return this.ctx.exports.GatekeeperUserImpl({
      props: { accountObjectId: this.ctx.id.toString() },
    });
  }
  async beginSite(
    callback: Fetcher<GatekeeperConnectCallback>,
    nonce: string,
    ids: string[],
    selected: boolean,
  ) {
    this.ctx.storage.kv.put("selectedCards", selected);
    this.ctx.storage.kv.put("requestedTypes", ids);
    await this.setCallback(callback, nonce);
  }
  #types(id = this.requireServer().serverId) {
    return this.ctx.storage.kv.get<string[]>("types:" + id) ?? [];
  }
  async grants() {
    return this.#granted(this.#types(), this.grantedOAuthScope());
  }
  #granted(types: string[], scope: string | undefined) {
    // A PAT has no scope introspection. Restrict it to the types selected in Workshop.
    // OAuth may narrow consent. Omitted scope means the requested scope was granted.
    if (scope === undefined) return types;
    const held = scopeCheck(scope.split(" "));
    return types.filter((id) => {
      const scopes = requestedScopes([id], false);
      // Transfer operations have independent scopes. A user can stage an
      // import with analyze alone and seek one-time approval via MCP.
      if (id === "transfers" || id === "import") return scopes.some(held);
      return scopes.every(held);
    });
  }
  async expand(nonce: string, ids: string[]) {
    const current = this.#granted(this.#types(), this.grantedOAuthScope());
    const additions = ids.filter((id) => !current.includes(id));
    if (!additions.length) return false;
    await this.#prepare(nonce, [...new Set([...current, ...ids])], additions);
    return true;
  }
  override async prepareReconnect(nonce: string) {
    await this.#prepare(nonce, this.#types());
  }
  async #prepare(nonce: string, ids: string[], additions: string[] = []) {
    // Replacing a token retains the advertised cards, including cards
    // selected before Workshop supported explicit first-connect selections.
    this.ctx.storage.kv.put("selectedCards", true);
    this.ctx.storage.kv.put("requestedExpansion", additions);
    const live = this.requireServer().serverId;
    const staged = this.stagedServerId();
    for (const prefix of slots) {
      for (const [key] of this.ctx.storage.kv.list({ prefix })) {
        if (key !== prefix + live && key !== prefix + staged) this.ctx.storage.kv.delete(key);
      }
    }
    this.ctx.storage.kv.put("requestedTypes", ids);
    await super.prepareReconnect(nonce);
  }
  /** Without access to auth/me, bind only to this particular connection. */
  async identity() {
    return this.#identity();
  }
  #identity() {
    const id = this.requireServer().serverId;
    const actor = this.ctx.storage.kv.get<string>("actor:" + id);
    return actor ? "user:" + actor : "connection:" + id;
  }
  /** Probe with the local account so each site request can use the current
   * credentials without a round trip to a second Worker. */
  async checkObserverBatch(ids: string[]) {
    const { endpoint: siteEndpoint, serverId } = this.requireServer();
    const api = new EmDashApi(
      new URL(siteEndpoint).origin, this, undefined, undefined, sessionEnv(this.env));
    // A refresh can narrow consent without changing the server ID.
    const scope = this.grantedOAuthScope();
    const allowed = await canRead(api, ids, serverId);
    if (scope !== this.grantedOAuthScope()) return null;
    return { generation: serverId, scope, allowed };
  }
  #writeDenial(permission: WritePermission) {
    const granted = this.grantedOAuthScope()?.split(" ");
    if (permission === "visitor" && !granted)
      return "Visitor comments require confirmed OAuth content:write access. Use the site's comment form.";
    const scope =
      permission === "media"
        ? "media:write"
        : permission === "content" || permission === "visitor"
          ? "content:write"
          : permission;
    if (granted && !granted.includes(scope) && !granted.includes("admin"))
      return "Reconnect with " + scope + " to submit changes to this resource.";
    return undefined;
  }
  /** A refresh may remove plugin access without changing the connection ID.
   * EmDash checks the individual plugin and the user's role on every call. */
  async hasPluginScope() {
    const scope = this.grantedOAuthScope();
    return (
      scope === undefined ||
      scope.split(" ").some((value) => value === "mcp:tools" || value.startsWith("mcp:tools:"))
    );
  }
  async canWrite(identity: string, permission: WritePermission) {
    return identity === this.#identity() && !this.#writeDenial(permission);
  }
  async epoch(expectedIdentity?: string, permission?: WritePermission) {
    const denial = permission && this.#writeDenial(permission);
    // RPC does not preserve custom error classes. The binding turns this
    // confirmed denial into a terminal action error on its own side.
    if (denial) return { denied: denial };
    if (expectedIdentity && expectedIdentity !== this.#identity())
      throw new Error("EmDash identity changed or could not be verified. Create a fresh binding.");
    return this.requireServer().serverId;
  }
  /** Only an OAuth grant can prove that a REST step needs no MCP approval. */
  async transferScopes() {
    const server = this.requireServer();
    if (server.auth !== "oauth") return [];
    // Refresh first, since the previous grant may still include a removed scope.
    await this.getConnection(server.endpoint);
    if (this.requireServer().serverId !== server.serverId)
      throw new Error("EmDash reconnected. Check transfer permissions again.");
    const held = scopeCheck(this.#oauthPermissions(server.serverId, this.grantedOAuthScope()));
    return ["transfer:export", "transfer:analyze", "transfer:execute"].filter(held);
  }
  #expandingOAuth() {
    const additions = this.ctx.storage.kv.get<string[] | boolean>("requestedExpansion");
    return (
      this.server()?.auth === "oauth" && !!(Array.isArray(additions) ? additions.length : additions)
    );
  }
  #consentScopes(types: string[]) {
    const scopes = new Set(requestedScopes(types));
    // An editor can hold schema:read without enough access for the Schema
    // card. Include such grants in the displayed and submitted request.
    if (this.#expandingOAuth()) {
      const live = this.requireServer().serverId;
      for (const s of this.#oauthPermissions(live, this.grantedOAuthScope())) scopes.add(s);
    }
    return [...scopes];
  }
  async selection(nonce: string) {
    if (!this.awaitingSelection(nonce)) return null;
    return {
      origin: this.hasConnectedServer() ? new URL(this.requireServer().endpoint).origin : "",
      oauthOnly: this.#expandingOAuth(),
      unverified: this.hasConnectedServer() && this.#identity().startsWith("connection:"),
      scopes: this.#consentScopes(this.ctx.storage.kv.get<string[]>("requestedTypes") ?? []),
      extra: this.hasConnectedServer()
        ? (this.ctx.storage.kv.get<string[]>("extra:" + this.requireServer().serverId) ?? [])
        : [],
    };
  }
  /** Each staged server ID selects a separate token slot until reconnect commits. */
  protected override staticToken(server: ConnectedServer) {
    return this.ctx.storage.kv.get<string>("pat:" + server.serverId) ?? null;
  }
  async connectSite(nonce: string, input: string, token: string, extra: string[]) {
    if (!this.awaitingSelection(nonce)) return { kind: "invalid" } as const;
    const origin = this.hasConnectedServer()
      ? new URL(this.requireServer().endpoint).origin
      : site(input);
    const id = crypto.randomUUID();
    const key = "pat:" + id;
    if (token) {
      if (this.#expandingOAuth()) throw new Error("Use OAuth to add permissions to this account.");
      if (!/^ec_pat_[a-zA-Z0-9_-]+$/.test(token)) throw new Error("Invalid EmDash token.");
      this.ctx.storage.kv.put(key, token);
    }
    const additions = this.ctx.storage.kv.get<string[] | boolean>("requestedExpansion");
    const expanding = Array.isArray(additions) ? additions.length > 0 : !!additions;
    // OAuth may have consented to fewer cards than the original request.
    // Keep that request for OAuth retries, but a PAT has no scope response
    // to filter it. Only probe and advertise the currently granted cards.
    const types =
      token && !expanding && this.hasConnectedServer()
        ? this.#granted(this.#types(), this.grantedOAuthScope())
        : (this.ctx.storage.kv.get<string[]>("requestedTypes") ?? []);
    const scopes = new Set(this.#consentScopes(types));
    this.ctx.storage.kv.put("types:" + id, types);
    if (expanding) this.ctx.storage.kv.put("expansion:" + id, additions);
    try {
      const outcome = await this.beginConnect(nonce, {
        endpoint: endpoint(origin),
        serverId: id,
        serverName: new URL(origin).host,
        auth: token ? "token" : "oauth",
        provenance: "user",
      });
      if (outcome.kind === "invalid") this.#forget(id);
      if (outcome.kind === "redirect") {
        const url = new URL(outcome.url);
        for (const s of extra) if (optionalScopes.some(([name]) => name === s)) scopes.add(s);
        // A later popup or token refresh may change the live grant. Keep
        // exactly what this request sent, including carried permissions.
        this.ctx.storage.kv.put("scopes:" + id, [...scopes]);
        const base = new Set(requestedScopes(types));
        this.ctx.storage.kv.put(
          "extra:" + id,
          [...scopes].filter((s) => !base.has(s)),
        );
        url.searchParams.set("scope", [...scopes].join(" "));
        return { ...outcome, url: url.href };
      }
      return outcome;
    } catch (error) {
      this.#forget(id);
      throw error;
    }
  }
  #forget(id: string) {
    for (const prefix of slots) this.ctx.storage.kv.delete(prefix + id);
  }
  // An omitted OAuth scope confirms the permissions requested in this popup.
  #oauthPermissions(id: string, scope: string | undefined) {
    if (scope !== undefined) return scope.split(" ").filter(Boolean);
    return (
      this.ctx.storage.kv.get<string[]>("scopes:" + id) ?? [
        ...requestedScopes(this.#types(id)),
        ...(this.ctx.storage.kv.get<string[]>("extra:" + id) ?? []),
      ]
    );
  }
  protected override validateReconnectGrant(serverId: string, scope: string | undefined) {
    // Another popup may have committed between showing consent and this
    // handoff. Only an explicit reconnect may narrow the current grant.
    const additions = this.ctx.storage.kv.get<string[] | boolean>("expansion:" + serverId);
    if (!additions) return;
    // A different popup can commit an OAuth grant while a personal token is
    // staged. Read probes cannot prove that the token preserves write access.
    const active = this.requireServer();
    if (active.auth === "oauth" && this.ctx.storage.kv.get("pat:" + serverId)) {
      this.#forget(serverId);
      throw new Error(
        "Use OAuth to add permissions. To switch to a personal token, reconnect explicitly or connect a separate account.",
      );
    }
    const next = this.#granted(this.#types(serverId), scope);
    const current = this.grantedOAuthScope();
    const live = this.#granted(this.#types(), current);
    // Optional permissions can also keep a binding usable. In particular,
    // admin may be what lets auth/me verify the existing identity.
    const lostScope =
      active.auth === "oauth" &&
      !this.#oauthPermissions(active.serverId, current).every(
        scopeCheck(this.#oauthPermissions(serverId, scope)),
      );
    if (lostScope || !live.every((id) => next.includes(id))) {
      this.#forget(serverId);
      throw new Error(
        "This consent no longer covers all connected resources. Reopen EmDash permissions in Workshop.",
      );
    }
    // Check the additions requested by this popup. Granting a previously
    // withheld resource unrelated to this expansion does not satisfy it.
    if (
      !Array.isArray(additions) ||
      !additions.some((id) => next.includes(id) && !live.includes(id))
    ) {
      this.#forget(serverId);
      throw new Error(
        "No requested resource was added. The current EmDash connection is unchanged.",
      );
    }
  }
  override async commitReconnect(stageId: string) {
    const old = this.requireServer().serverId;
    await super.commitReconnect(stageId);
    if (this.server()?.serverId !== old) this.#forget(old);
  }
  /** A dropped stage never becomes live. Release its personal token, selection and identity
   * here, since no later step would: the next reconnect may never come. */
  protected override stageDiscarded(serverId: string) {
    if (serverId !== this.server()?.serverId) this.#forget(serverId);
  }
  protected override async probe(server: ConnectedServer, accessToken: string | null) {
    const expansion = this.ctx.storage.kv.get("expansion:" + server.serverId);
    const paths = new Set<string>();
    const types = server.auth === "token" ? this.#types(server.serverId) : [];
    const discover =
      server.auth === "token" && !expansion && this.ctx.storage.kv.get("selectedCards") === false;
    if (server.auth === "token") {
      for (const id of types) {
        const spec = resources.find(({ resource }) => resource.id === id);
        if (!spec || (expansion && !tokenReads[spec.kind].length))
          throw new Error("Cannot verify this permission with a personal token.");
        for (const path of tokenReads[spec.kind]) paths.add(path);
      }
    }
    // Read the profile once. The same response verifies the Administration
    // card and pins a verified actor to this connection.
    const needsProfile = paths.delete("auth/me");
    const requireMcp = !discover && types.includes("plugin-tools");
    const result = await this.#probeAccess(server, accessToken, paths, discover, requireMcp);
    const token = accessToken ?? this.staticToken(server);
    if (!token) throw new Error("EmDash requires authentication.");
    // Onboarding does not select a card. Retain only the types with a
    // successful authenticated read, so rotating a token needs the same access.
    const denied = new Set<string>();
    for (const path of paths) {
      let readable: boolean;
      if (path === "byline_list") {
        const client = new McpClient(
          server.endpoint,
          async () => token,
          result.sessionId,
          this.fetchOptions(),
        );
        readable = await client.callTool(path, bylineProbe()).then(
          (response) => !response.isError,
          (error: unknown) => {
            if (error instanceof McpAuthRequiredError) throw new TokenRejected();
            return false;
          },
        );
      } else readable = await this.#tokenRead(server, token, path, "permission", discover);
      if (!readable) {
        if (!discover) throw new Error("Cannot verify EmDash access to the selected resources.");
        denied.add(path);
      }
    }
    const identified = await this.#profile(server, token, discover);
    if (needsProfile && !identified) {
      if (!discover) throw new Error("Cannot verify EmDash access to the selected resources.");
      denied.add("auth/me");
    }
    if (discover) {
      const granted = resources
        .filter(
          ({ kind, resource }) =>
            types.includes(resource.id) &&
            tokenReads[kind].length &&
            tokenReads[kind].every((path) => !denied.has(path)),
        )
        .map(({ resource }) => resource.id);
      if (!granted.length) throw new Error("Cannot verify access to any EmDash resources.");
      this.ctx.storage.kv.put("types:" + server.serverId, granted);
    }
    return result;
  }
  async #profile(server: ConnectedServer, token: string, discover: boolean) {
    try {
      const profile = await fetch(new URL("/_emdash/api/auth/me", server.endpoint), {
        headers: { Authorization: "Bearer " + token },
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
      if (!profile.ok) {
        await profile.body?.cancel().catch(() => {});
        if (profile.status === 401 && server.auth === "token") throw new TokenRejected();
        if (![403, 404, 405].includes(profile.status))
          throw new Error("Cannot confirm EmDash identity.");
        return false;
      }
      const user = parseJson(await readTextCapped(profile, 65536)) as { data?: { id?: string } };
      if (typeof user.data?.id !== "string" || !user.data.id) return false;
      this.ctx.storage.kv.put("actor:" + server.serverId, user.data.id);
      return true;
    } catch (error) {
      // Without a verified profile, onboarding can retain the other cards
      // but bindings stay pinned to this connection. A 401 rejects the token.
      if (!discover || error instanceof TokenRejected) throw error;
      return false;
    }
  }
  async #tokenRead(
    server: ConnectedServer,
    token: string,
    path: string,
    mode: "connect" | "permission",
    discover: boolean,
  ) {
    const url = new URL("/_emdash/api/" + path, server.endpoint);
    url.searchParams.set("limit", "1");
    try {
      const response = await fetch(url, {
        headers: { Authorization: "Bearer " + token },
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
      if (response.status === 401) {
        await response.body?.cancel().catch(() => {});
        throw new TokenRejected();
      }
      // The initial probe establishes that this is EmDash. An additional
      // permission only needs the status. Widget inventories ignore limit.
      if (!response.ok || mode === "permission") {
        await response.body?.cancel();
        return response.ok;
      }
      return obj(parseJson(await readTextCapped(response))).success === true;
    } catch (error) {
      // An unavailable inventory cannot establish access. Onboarding can
      // still retain other cards, but a rejected token invalidates all of them.
      if (!discover || error instanceof TokenRejected) throw error;
      return false;
    }
  }
  async #probeAccess(
    server: ConnectedServer,
    accessToken: string | null,
    paths: Set<string>,
    discover: boolean,
    requireMcp: boolean,
  ) {
    try {
      const result = await probeMcp(
        super.probe(server, accessToken),
        !accessToken && server.auth !== "token",
      );
      if (!accessToken && server.auth !== "token")
        throw new Error("This site did not require authentication.");
      return { ...result, info: {} };
    } catch (error) {
      if (server.auth !== "token" || requireMcp) throw error;
      // EmDash can disable MCP independently of the REST API. Require a real
      // authenticated read before accepting a REST-only personal token.
      const token = this.staticToken(server);
      if (!token) throw error;
      // A scoped token may only be able to read its selected card.
      for (const path of new Set([
        ...paths,
        "schema/collections",
        "media",
        "menus",
        "settings",
        "admin/transfer/capabilities",
      ])) {
        if (path === "byline_list") continue;
        try {
          if (await this.#tokenRead(server, token, path, "connect", discover)) {
            paths.delete(path);
            return { info: {}, sessionId: null };
          }
        } catch (probeError) {
          // Some authenticated inventories ignore limit. Try another
          // endpoint, still requiring a complete EmDash success envelope.
          if (!(probeError instanceof ResponseTooLargeError)) throw probeError;
        }
      }
      throw new Error("Cannot validate EmDash access.", { cause: error });
    }
  }
}
const optionalScopes = [
  ["schema:write", "Change schemas"],
  ["settings:read", "Read settings and 404 logs"],
  ["settings:manage", "Change settings and redirects"],
  ["transfer:export", "Export the site"],
  ["transfer:analyze", "Stage and analyze imports"],
  ["transfer:execute", "Run site imports"],
  ["mcp:tools", "Use plugin tools"],
  ["admin", "Full administration, including users and moderation"],
];
function form(
  path: string,
  selection: {
    origin: string;
    oauthOnly: boolean;
    unverified: boolean;
    scopes: string[];
    extra: string[];
  },
  failed = false,
) {
  const { origin, scopes } = selection;
  const extras = optionalScopes
    .filter(([key]) => !scopes.includes(key))
    .map(
      ([key, label]) =>
        '<label><input type="checkbox" name="scope" value="' +
        key +
        '"' +
        (selection.extra.includes(key) ? " checked" : "") +
        "> " +
        label +
        "</label>",
    )
    .join("");
  // Not `htmlResponse`: under its `no-referrer` policy a browser posts the page's forms with
  // `Origin: null`, which the handler below refuses, so the form could never be submitted.
  return formPageResponse(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Connect EmDash</title><style>${PAGE_STYLE}
    label{display:block;font-weight:600;margin:16px 0 6px} input,button{width:100%;box-sizing:border-box;padding:11px;font:inherit;border:1px solid var(--line);border-radius:8px;background:var(--control);color:var(--text)}
    summary{cursor:pointer} details{margin-top:1rem}details label{font-weight:400;margin:6px 0}input[type=checkbox]{width:auto}
    button{margin-top:20px;background:var(--contrast);color:var(--on-contrast);cursor:pointer}</style></head>
    <body><main><h1>${origin ? "Reconnect" : "Connect"} EmDash</h1>
    <p class="sub">${
      selection.oauthOnly
        ? "Sign in with OAuth to add permissions. Workshop cannot verify that a personal token preserves existing permissions. To switch to one, reconnect explicitly or connect a separate account."
        : "Sign in on your EmDash site or use a personal access token from your profile. Only connect sites you trust."
    }</p>
    ${scopes.includes("mcp:tools") ? "<p>Plugin tools require MCP. Enable MCP on the site before connecting or replacing a personal token for this card.</p>" : ""}
    ${failed ? '<p class="err" role="alert">Could not connect. Check the HTTPS site address and account access.' + (selection.oauthOnly ? "" : " Use a token that can read the selected card. To add permissions, use a token that can read both the existing and requested resources, sign in with OAuth, or connect a separate account.") + "</p>" : ""}
    <form method="post" action="${escapeHtml(path)}">
    <label for="site">EmDash site</label><input type="url" id="site" name="site" placeholder="https://example.com" required value="${escapeHtml(origin)}" ${origin ? "readonly" : "autofocus"}>
    ${selection.oauthOnly ? "" : '<label for="token">Personal access token (optional)</label><input id="token" name="token" type="password" autocomplete="off" placeholder="Leave blank to sign in">'}
    <details><summary>OAuth permissions</summary><p>Requested scopes include ${escapeHtml(scopes.join(", "))}.</p>${extras}</details>
    ${
      origin
        ? `<p><strong>${
            selection.unverified
              ? "Reconnecting will stop existing gadget bindings from working."
              : "Reconnecting may stop existing gadget bindings from working."
          }</strong></p>
    <p>${
      selection.unverified
        ? "EmDash could not verify the user on this connection. Even if you sign in as the same user, you will need to bind those resources again."
        : "If EmDash cannot verify the same user after you sign in, you will need to bind those resources again."
    }</p>
    <p>To keep the current connection, close this window and choose <strong>Connect new account</strong> in Workshop.</p>
    <label><input type="checkbox" name="replace" value="yes" required> I want to replace this connection.</label>`
        : ""
    }
    <button type="submit">${origin ? "Reconnect EmDash" : "Continue"}</button></form></main></body></html>`,
    failed ? 400 : 200,
  );
}
/** Sends the browser on to the site's sign-in. A page and not a redirect: the form's page lets
 * its forms target only this origin, and some browsers apply that to a redirect of the POST. */
function continuePage(url: string) {
  const href = escapeHtml(url);
  return htmlResponse(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="refresh" content="0;url=${href}">
    <title>Continue to EmDash</title><style>${PAGE_STYLE}</style></head>
    <body><main><h1>Continue to your EmDash site</h1>
    <p class="sub"><a id="continue" href="${href}">Sign in on the site</a> to finish connecting.</p>
    </main></body></html>`,
  );
}
export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext) {
    return handleMcpHttpRequest(req, {
      baseUrl: baseUrl(env),
      log: logger,
      accountForId: (id) =>
        ctx.exports.EmDashAccount.get(ctx.exports.EmDashAccount.idFromString(id)),
      async connect(request, account, nonce, path) {
        const selection = await account.selection(nonce);
        if (selection === null) return htmlResponse(INVALID_LINK_HTML, 400);
        if (request.method === "GET") return form(path, selection);
        if (request.method !== "POST") return new Response(null, { status: 405 });
        if (request.headers.get("Origin") !== new URL(baseUrl(env)).origin)
          return new Response(null, { status: 403 });
        try {
          const data = new URLSearchParams(await readTextCapped(request, 16384));
          if (selection.origin && data.get("replace") !== "yes") return form(path, selection);
          const result = await account.connectSite(
            nonce,
            data.get("site") ?? "",
            data.get("token")?.trim() ?? "",
            data.getAll("scope"),
          );
          if (result.kind === "invalid") return htmlResponse(INVALID_LINK_HTML, 400);
          if (result.kind === "redirect") return continuePage(result.url);
          return htmlResponse(connectHandoffPageHtml(result.handoff));
        } catch (error) {
          logger.warn("EmDash connection failed", { event: "connect.site.failed", error });
          return form(path, selection, true);
        }
      },
    });
  },
};
