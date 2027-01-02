import { WorkerEntrypoint, DurableObject, RpcStub } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import {
  GatekeeperVendor as GatekeeperVendorIface, Gatekeeper, GatekeeperUserVerifier, VendorDescription,
  GatekeeperConnectCallback, GatekeeperConnectOptions, AccountDescription,
  SupportedResource, ResourceConfiguratorFrame, ResourceDescription, ApprovalQueue, ActionKind,
  GitCache, stripTrailingSlashes, workerVersionTag, type ConnectHandoff,
  resourceTypeUrlPattern, requestedResourceUrlPatterns, getGrantedResourceTypeIds,
} from "@gadgets/workshop-shared/gatekeeper";
import { KvTtlCache } from "@gadgets/gatekeeper-kit/cache";
import { connectHandoffPageHtml, htmlResponse } from "@gadgets/gatekeeper-kit/connect-pages";
import { commitStagedCredentials, stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { CloudflareGatekeeperUser } from "@gadgets/workshop-shared/cloudflare-gatekeeper";
import {
  getOAuthConfig, buildAuthorizeUrl, generatePkce, exchangeCode, refreshTokens, isGrantDeath,
  AUTH_SCOPES, BILLING_SCOPES, persistentScopesForResources,
} from "./oauth";
import { fetchIdentity } from "./cloudflare-api";
import {
  RESOURCES,
  ACCOUNT_OBSERVABILITY_RESOURCE,
  WORKER_OBSERVABILITY_RESOURCE,
  grantedResourcePatterns,
  accountObservabilityUrl,
  workerObservabilityUrl,
  parseObservabilityResourceUrl,
  observabilitySubresourceId,
  parseObservabilitySubresourceId,
} from "./resources.js";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { canRead, connect, pin } from "./workers/connection";
import {
  ACCOUNT_WORKERS_RESOURCE,
  WORKER_RESOURCE,
  parseSubresource,
  parseWorkersResourceUrl,
} from "./workers/resources";
import {
  CloudflareObservabilityApi, CloudflareObservabilityApiError, deniesAccess,
} from "./observability-api.js";
import { CloudflareObservabilitySessionImpl } from "./observability-session.js";
import {
  CloudflareAccountConfiguratorUI,
  CloudflareWorkerConfiguratorUI, CloudflareDeployedWorkerConfiguratorUI,
} from "./cloudflare-configurators.js";
import ACCOUNT_CONFIGURATOR_HTML from "./generated/cloudflare-account-configurator-ui.txt";
import WORKER_CONFIGURATOR_HTML from "./generated/cloudflare-worker-configurator-ui.txt";
import type { CloudflareObservabilitySession } from "./types.js";
import { VENDOR_ID } from "./vendor.js";
import WORKERS_ACCOUNT_CONFIGURATOR_HTML from "./generated/cloudflare-workers-account-configurator-ui.txt";
import WORKERS_WORKER_CONFIGURATOR_HTML from "./generated/cloudflare-workers-worker-configurator-ui.txt";
import TYPES_CODE from "./types.txt";
import WORKERS_TYPES_CODE from "./workers-types.txt";
import { obsContext } from "./observability.js";

export { CloudflareWorkersGatekeeper } from "./workers/gatekeeper";

const logger = obsContext.createLogger({
  component: "gatekeeper.cloudflare", vendorId: VENDOR_ID,
});

// A nonce stored in UserAccount KV to protect the OAuth flow. Only one is active at a time; `stage`
// tracks where we are. For the OAuth stage we also stash the PKCE verifier alongside the nonce.
type StoredNonce = {
  value: string;
  expiresAt: number;
  stage: "initiation" | "oauth";
  /**
   * Set when this flow reconnects an existing account, so its grant is staged rather than made
   * live. The mode travels with the flow instead of living on the account: committing one
   * reconnect while another is in flight must not change how that other flow lands.
   */
  reconnect?: true;
  verifier?: string;
  scopes?: string[];
};

// A cached access token plus its absolute expiry (unix ms).
type StoredAccessToken = { token: string; expires: number };
/** The live keys a completed OAuth exchange writes, as one value so a reconnect can stage it. */
type StoredGrant = { refreshToken: string; accessToken: StoredAccessToken; grantedScopes: string[] };

const NONCE_BYTES = 32;
const INITIATION_NONCE_LIFETIME_MS = 10 * 60 * 1000;
const OAUTH_NONCE_LIFETIME_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_EXPIRY_SAFETY_MS = 60 * 1000;

/** How long Cloudflare may take over one request of a Workers connection. */
const WORKERS_TIMEOUT_MS = 60 * 1000;
// How long an observer's account reuses its answer about reading an account's telemetry, counted
// from when it asked Cloudflare. Cloudflare doesn't say when access changes: a revoked role is
// noticed only once the answer that allowed it expires, while a denial is kept briefly so that a
// new grant is noticed soon.
const TELEMETRY_ACCESS_ALLOWED_TTL_MS = 15 * 60_000;
const TELEMETRY_ACCESS_DENIED_TTL_MS = 15_000;

// Official Cloudflare logomark (orange cloud on a transparent background), as a data URI so it can
// be rendered directly as the vendor/account avatar.
const CLOUDFLARE_LOGO_URL = "data:image/svg+xml," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 209.51 94.74">` +
  `<path fill="#f4801f" d="M143.05,93.42l1.07-3.71c1.27-4.41.8-8.48-1.34-11.48-2-2.76-5.26-4.38-9.25-4.57L58,72.7a1.47,1.47,0,0,1-1.35-2,2,2,0,0,1,1.75-1.34l76.26-1c9-.41,18.84-7.75,22.27-16.71l4.34-11.36a2.68,2.68,0,0,0,.18-1,3.31,3.31,0,0,0-.06-.54,49.67,49.67,0,0,0-95.49-5.14,22.35,22.35,0,0,0-35,23.42A31.73,31.73,0,0,0,.34,93.45a1.47,1.47,0,0,0,1.45,1.27l139.49,0h0A1.83,1.83,0,0,0,143.05,93.42Z"/>` +
  `<path fill="#f9ab41" d="M168.22,41.15q-1,0-2.1.06a.88.88,0,0,0-.32.07,1.17,1.17,0,0,0-.76.8l-3,10.26c-1.28,4.41-.81,8.48,1.34,11.48a11.65,11.65,0,0,0,9.24,4.57l16.11,1a1.44,1.44,0,0,1,1.14.62,1.5,1.5,0,0,1,.17,1.37,2,2,0,0,1-1.75,1.34l-16.73,1c-9.09.42-18.88,7.75-22.31,16.7l-1.21,3.16a.9.9,0,0,0,.79,1.22h57.63A1.55,1.55,0,0,0,208,93.63a41.34,41.34,0,0,0-39.76-52.48Z"/>` +
  `</svg>`,
);

function hexEncode(bytes: Uint8Array): string {
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function generateNonce(): string {
  return hexEncode(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const bufA = enc.encode(a);
  const bufB = enc.encode(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  return crypto.subtle.timingSafeEqual(bufA, bufB);
}

// Optional env vars (may be omitted from wrangler.jsonc; secrets come from .dev.vars / dashboard).
type Env = Cloudflare.Env & {
  BASE_URL?: string;
  CLIENT_ID?: string;
  CLIENT_SECRET?: string;
};

function getBaseUrl(env: Env) {
  return stripTrailingSlashes(env.BASE_URL || "http://localhost:8787/gatekeeper/cloudflare");
}

function getBasePath(env: Env) {
  const path = new URL(getBaseUrl(env)).pathname;
  return path === "/" ? "" : path;
}

const INVALID_LINK_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Authorization Link Expired</title></head>
<body style="font-family: system-ui, sans-serif; text-align: center; padding: 3rem;">
<h1 style="color:#d97706;">Authorization Link Expired</h1>
<p>This authorization link is invalid or has expired. Please return to Cloudflare OS and try again.</p>
<button onclick="window.close()">Close</button></body></html>`;

const NOT_CONFIGURED_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Configuration Required</title></head>
<body style="font-family: system-ui, sans-serif; text-align: center; padding: 3rem;">
<h1 style="color:#d97706;">Cloudflare Gatekeeper Not Configured</h1>
<p>Please see the README.md for instructions on configuring an OAuth client ID and secret.</p>
</body></html>`;

/** Main HTTP entrypoint — used only to initiate and complete the OAuth flow. */
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(req.url);
    const basePath = getBasePath(env);
    if (!url.pathname.startsWith(basePath + "/") && url.pathname !== basePath) {
      throw new Error(`Request path ${url.pathname} does not match BASE_URL path ${basePath}`);
    }
    const relPath = url.pathname.slice(basePath.length);
    const path = relPath.slice(1).split("/");

    if (path.length === 2 && path[0].length === 64 && path[1].length === NONCE_BYTES * 2) {
      if (!env.CLIENT_ID || !env.CLIENT_SECRET) {
        return new Response(NOT_CONFIGURED_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      const doId = path[0];
      const initiationNonce = path[1];
      const stub = ctx.exports.UserAccount.get(ctx.exports.UserAccount.idFromString(doId));
      const begun = await stub.beginOAuthFlow(initiationNonce);
      if (begun === null) {
        return new Response(INVALID_LINK_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      const config = getOAuthConfig(env.CLIENT_ID, env.CLIENT_SECRET, getBaseUrl(env))!;
      const authUrl = buildAuthorizeUrl(config, `${doId}:${begun.oauthNonce}`, begun.challenge, begun.scopes);
      return Response.redirect(authUrl, 302);
    } else if (relPath === "/oauth") {
      const error = url.searchParams.get("error");
      if (error) {
        return new Response(`${error}: ${url.searchParams.get("error_description")}`);
      }
      const state = url.searchParams.get("state");
      if (!state) return new Response("Error: no 'state' provided");
      const colonIdx = state.indexOf(":");
      if (colonIdx < 0) return new Response("Error: malformed state");
      const doId = state.slice(0, colonIdx);
      const oauthNonce = state.slice(colonIdx + 1);
      const code = url.searchParams.get("code");
      if (!code) return new Response("Error: no 'code' provided");

      const stub = ctx.exports.UserAccount.get(ctx.exports.UserAccount.idFromString(doId));
      const handoff = await stub.acceptAuthCode(code, oauthNonce);
      if (!handoff) {
        return new Response(INVALID_LINK_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      return htmlResponse(connectHandoffPageHtml(handoff));
    }
    return new Response("Not Found", { status: 404 });
  },
};

// =======================================================================================

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "Cloudflare",
      url: "https://cloudflare.com",
      logo: { url: CLOUDFLARE_LOGO_URL },
      color: "#fbece0",
      tagline: "Sign in, use AI Gateway, inspect Workers, upload versions and roll back",
      description:
          "Sign in with your Cloudflare account and use your own Cloudflare AI Gateway credits for " +
          "usage beyond the free tier. You can also connect Workers Observability to inspect logs, " +
          "invocations, traces, and aggregate metrics. Agents can also read Worker code, and upload a new " +
          "version or roll back a bad deployment once you approve it.",
      providesAuth: true,
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  async connectAccount(callback: Fetcher<GatekeeperConnectCallback>,
                       options?: GatekeeperConnectOptions): Promise<{ url: string }> {
    const userObjectId = this.ctx.exports.UserAccount.newUniqueId();
    const initiationNonce = generateNonce();
    const authOnly = options?.scopes === "auth";
    const scopes = authOnly
      ? AUTH_SCOPES
      : persistentScopesForResources(requestedResourceUrlPatterns(options, RESOURCES));
    await this.ctx.exports.UserAccount.get(userObjectId)
        .setCallback(callback, initiationNonce, scopes, authOnly);
    return { url: `${getBaseUrl(this.env)}/${userObjectId.toString()}/${initiationNonce}` };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return RESOURCES;
  }

  async getTypeScriptTypes(): Promise<string> {
    return `${TYPES_CODE}\n${WORKERS_TYPES_CODE}`;
  }
}

/** A deployment that was started, by an ID that says nothing about it, and has no known outcome. */
type OpenDeployment = { id: string; startedAt: string };

export class UserAccount extends DurableObject<Env> {
  #refreshing: { generation: number; token: Promise<string | null> } | undefined;
  // Bumped by every grant write. It keys and fences refreshes, so a replaced grant is detected even
  // when the new grant reuses the refresh token.
  #grantGeneration = 0;
  // This account's answers about reading accounts' telemetry (see checkTelemetryAccess). One
  // partition while connected: every install of credentials invalidates it instead (#writeGrant),
  // so no answer outlives the grant that learned it.
  readonly #access = new KvTtlCache(this.ctx.storage.kv,
    () => this.hasRefreshToken() ? "connected" : undefined, { name: "access" });

  #config() {
    const config = getOAuthConfig(this.env.CLIENT_ID, this.env.CLIENT_SECRET, getBaseUrl(this.env));
    if (!config) throw new Error("The Cloudflare Gatekeeper is not configured.");
    return config;
  }

  async setCallback(callback: Fetcher<GatekeeperConnectCallback>, initiationNonce: string,
                    scopes: string[], ephemeral?: boolean) {
    if (!this.ctx.storage.kv.get<string>("refreshToken")) {
      this.ctx.storage.setAlarm(Date.now() + 3600 * 1000);
    }
    this.ctx.storage.kv.put("callback", callback);
    // Scopes to request (auth-only for sign-in, or the full capability set). Reused on reconnect.
    this.ctx.storage.kv.put<string[]>("scopes", scopes);
    // Auth-only sign-in grants are transient: dropped shortly after the email is read.
    this.ctx.storage.kv.put<boolean>("ephemeral", ephemeral ?? false);
    this.ctx.storage.kv.put<StoredNonce>("nonce", {
      value: initiationNonce,
      expiresAt: Date.now() + INITIATION_NONCE_LIFETIME_MS,
      stage: "initiation",
    });
  }

  async prepareReconnect(initiationNonce: string, scopes: string[]) {
    this.ctx.storage.kv.put<string[]>("scopes", scopes);
    this.ctx.storage.kv.put<StoredNonce>("nonce", {
      value: initiationNonce,
      expiresAt: Date.now() + INITIATION_NONCE_LIFETIME_MS,
      stage: "initiation",
      reconnect: true,
    });
  }

  async getGrantedScopes(): Promise<string[]> {
    // Accounts connected before resource grants existed had exactly the billing scopes.
    return this.ctx.storage.kv.get<string[]>("grantedScopes") ?? [...BILLING_SCOPES];
  }

  /**
   * Verify+consume the initiation nonce; mint a fresh OAuth nonce + PKCE pair. Returns the OAuth
   * nonce (for the `state`) and the PKCE challenge (for the authorize URL), or null if invalid.
   */
  async beginOAuthFlow(initiationNonce: string): Promise<{ oauthNonce: string; challenge: string; scopes: string[] } | null> {
    const stored = this.ctx.storage.kv.get<StoredNonce>("nonce");
    if (!stored || stored.stage !== "initiation" ||
        Date.now() >= stored.expiresAt || !constantTimeEqual(stored.value, initiationNonce)) {
      return null;
    }
    const oauthNonce = generateNonce();
    const { verifier, challenge } = await generatePkce();
    this.ctx.storage.kv.put<StoredNonce>("nonce", {
      value: oauthNonce,
      expiresAt: Date.now() + OAUTH_NONCE_LIFETIME_MS,
      stage: "oauth",
      reconnect: stored.reconnect,
      verifier,
    });
    // Fail closed: a missing `scopes` key is legacy or corrupted state, so request only the billing
    // set rather than silently asking for observability the user never chose.
    const scopes = this.ctx.storage.kv.get<string[]>("scopes") ?? [...BILLING_SCOPES];
    return { oauthNonce, challenge, scopes };
  }

  /**
   * Finishes the OAuth code exchange and returns the handoff for the page the browser lands on, or
   * null when the callback's nonce doesn't match.
   */
  async acceptAuthCode(code: string, oauthNonce: string): Promise<ConnectHandoff | null> {
    const stored = this.ctx.storage.kv.get<StoredNonce>("nonce");
    if (!stored || stored.stage !== "oauth" || !stored.verifier ||
        Date.now() >= stored.expiresAt || !constantTimeEqual(stored.value, oauthNonce)) {
      return null;
    }
    this.ctx.storage.kv.delete("nonce");

    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (!callback) {
      throw new Error("Took too long to complete the authorization. Please try again.");
    }

    const tokens = await exchangeCode(this.#config(), code, stored.verifier).catch((cause: unknown) => {
      throw new Error("Cloudflare OAuth exchange failed.", { cause });
    });
    if (!tokens.refreshToken) {
      throw new Error("Cloudflare OAuth exchange returned no refresh token.");
    }

    // An omitted `scope` means the grant is exactly what this flow requested (RFC 6749 §5.1), so
    // record the request, never the full capability set: a billing-only flow must not advertise an
    // observability grant, or `ensureResources` would short-circuit into a binding that 403s with no
    // way to fix it. A missing request fails closed to billing, as in `beginOAuthFlow`.
    const grant: StoredGrant = {
      refreshToken: tokens.refreshToken,
      accessToken: { token: tokens.accessToken, expires: tokens.expiresAt ?? 0 },
      grantedScopes: tokens.scopes ?? this.ctx.storage.kv.get<string[]>("scopes") ?? [...BILLING_SCOPES],
    };

    let handoff: ConnectHandoff;
    if (stored.reconnect) {
      // The reconnect URL is a bearer capability, so the new grant is only staged until the Workshop
      // has confirmed the browser that finished the flow is the owner's (see commitReconnect). Bound
      // gadgets keep reading the current token meanwhile.
      const stageId = stageCredentials(this.ctx.storage.kv, grant, Date.now());
      handoff = await callback.reconnectComplete(stageId);
    } else {
      this.#writeGrant(grant);
      try {
        handoff = await callback.complete(this.ctx.exports.GatekeeperUserImpl({ props: { userObjectId: this.ctx.id.toString() } }));
      } catch (err) {
        this.ctx.storage.kv.delete("refreshToken");
        throw err;
      }
      // Auth-only sign-in grants are transient: the caller read the email via complete(), so
      // schedule a prompt self-destruct. We do NOT call a provider revoke endpoint; we just drop
      // our local copy.
      if (this.ctx.storage.kv.get<boolean>("ephemeral")) {
        this.ctx.storage.setAlarm(Date.now() + 2 * 60 * 1000);
      }
    }
    return handoff;
  }

  /** Makes the grant staged under `stageId` live; see GatekeeperUser.commitReconnect. */
  async commitReconnect(stageId: string): Promise<void> {
    const grant = commitStagedCredentials<StoredGrant>(this.ctx.storage.kv, Date.now(), stageId);
    if (!grant) throw new Error("No reconnect is awaiting confirmation. Please try again.");
    this.#writeGrant(grant);
  }

  #writeGrant(grant: StoredGrant) {
    this.#grantGeneration++;
    this.ctx.storage.kv.put<string>("refreshToken", grant.refreshToken);
    this.ctx.storage.kv.put<string>("signIn", crypto.randomUUID());
    this.ctx.storage.kv.put<StoredAccessToken>("accessToken", grant.accessToken);
    this.ctx.storage.kv.put<string[]>("grantedScopes", grant.grantedScopes);
    this.#access.invalidateAll();
  }

  /**
   * A usable token and the sign-in it came from, or null when the connection is gone. Queued changes
   * are pinned to the sign-in, so reconnecting as someone else cannot send them. Refreshes keep it.
   */
  async getConnection(): Promise<{ token: string; generation: string } | null> {
    const token = await this.getAccessToken();
    return token ? { token, generation: this.getSignIn() } : null;
  }

  /**
   * Sends one request that carries a token of the sign-in `signIn`. "replaced" means the user has
   * since disconnected or signed in again, so it was not sent, and "lapsed" that Cloudflare turned
   * the token away.
   */
  async fetchAs(signIn: string, request: Request): Promise<Response | "replaced" | "lapsed"> {
    // Nothing may be awaited between this and `fetch()`. This object also handles disconnecting and
    // reconnecting, so neither can come between the check and the request.
    if (!this.hasRefreshToken() || this.getSignIn() !== signIn) return "replaced";
    const response = await fetch(new Request(request, { signal: AbortSignal.timeout(WORKERS_TIMEOUT_MS) }));
    if (response.status !== 401) return response;
    // Revoked before its hour was up. Forgetting it makes the next call renew the
    // sign-in, or find it dead and tell the Workshop to offer a reconnect.
    this.dropAccessToken(request.headers.get("authorization")?.replace("Bearer ", "") ?? "");
    // Only frees the connection. The sign-in has lapsed whether or not that works.
    await response.body?.cancel().catch(() => undefined);
    return "lapsed";
  }

  readonly #turns = new SerialTaskQueue();

  /**
   * Runs one caller at a time. Approved changes are sent this way: two that both looked at what is
   * live first would both send, and the second would undo a change it never saw. Called only on an
   * instance named after a Worker, which holds no sign-in. The queue is in memory, so a restart
   * ends the turn of a change still being sent. `startDeployment` is what then stops the next.
   */
  async inTurn(run: () => Promise<void>): Promise<void> {
    await this.#turns.run(async () => run());
  }

  /**
   * Marks the Worker this instance is named after as being deployed to by `attempt`, until
   * `settleDeployment`. Gives the time of any deployment already marked instead, as what became of
   * that one is not known: it may still take effect, and would undo this one. Stored, so a restart
   * does not forget it.
   */
  startDeployment(attempt: string): string | undefined {
    const open = this.ctx.storage.kv.get<OpenDeployment>("openDeployment");
    if (open) return open.startedAt;
    const started: OpenDeployment = { id: attempt, startedAt: new Date().toISOString() };
    this.ctx.storage.kv.put("openDeployment", started);
    return undefined;
  }

  /** Removes the mark of that attempt only, once it is known to have happened, or never to. */
  settleDeployment(attempt: string): void {
    if (this.ctx.storage.kv.get<OpenDeployment>("openDeployment")?.id === attempt)
      this.ctx.storage.kv.delete("openDeployment");
  }

  /** Names the current sign-in, whether or not it still works. */
  getSignIn(): string {
    // Accounts connected before this key existed have none until they next sign in.
    return this.ctx.storage.kv.get<string>("signIn") ?? "first";
  }

  /** Forgets an access token Cloudflare refused before it expired, unless it was replaced since. */
  dropAccessToken(token: string) {
    if (this.ctx.storage.kv.get<StoredAccessToken>("accessToken")?.token === token) {
      this.ctx.storage.kv.delete("accessToken");
    }
  }

  hasRefreshToken() {
    return this.ctx.storage.kv.get<string>("refreshToken") !== undefined;
  }

  /**
   * Whether these credentials have account-wide telemetry access in each account, in order.
   * Unless bypassed for admission, reuses an allowed answer for up to TELEMETRY_ACCESS_ALLOWED_TTL_MS
   * and a denial for up to TELEMETRY_ACCESS_DENIED_TTL_MS. A connection with no usable credentials
   * or whose grant lacks telemetry is denied without consulting the cache. Throws when Cloudflare
   * can't answer or when the account is reconnected mid-check; errors are never cached.
   */
  async checkTelemetryAccess(accountIds: string[], useCache = true): Promise<boolean[]> {
    // Every answer must come from the grant installed when the check began, or one principal's
    // answer for one account could be paired with another's for the next.
    const generation = this.#grantGeneration;
    const token = await this.getAccessToken();
    // Read after the token, since a refresh records the scopes it returned, which may have narrowed.
    const scopes = await this.getGrantedScopes();
    const assertSameGrant = () => {
      if (this.#grantGeneration !== generation) {
        throw new Error("This Cloudflare connection was reconnected while its access was being checked.");
      }
    };
    const allowed: boolean[] = [];
    if (!token || !grantedResourcePatterns(scopes)
        .includes(ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern)) {
      allowed.push(...accountIds.map(() => false));
    } else {
      // Ask one account at a time and use the same token for both requests in each probe.
      for (const accountId of accountIds) {
        const probe = () => {
          assertSameGrant();
          return canReadTelemetry(token, accountId);
        };
        // The canonical subresource key also excludes older, keys-only verdicts.
        allowed.push(useCache
          ? await this.#access.cached(observabilitySubresourceId(accountId),
            granted => granted ? TELEMETRY_ACCESS_ALLOWED_TTL_MS : TELEMETRY_ACCESS_DENIED_TTL_MS,
            probe)
          : await probe());
      }
    }
    assertSameGrant();
    return allowed;
  }

  /**
   * Returns a usable access token (refreshing if needed), or null if the credentials are gone or
   * can no longer be refreshed (in which case the workshop is notified via credentialsExpired()).
   * A refresh that fails without proving the grant dead falls back to the still-unexpired cached
   * token, or throws.
   */
  async getAccessToken(): Promise<string | null> {
    const refreshToken = this.ctx.storage.kv.get<string>("refreshToken");
    if (!refreshToken) return null;

    const cached = this.ctx.storage.kv.get<StoredAccessToken>("accessToken");
    if (cached && cached.expires > Date.now() + ACCESS_TOKEN_EXPIRY_SAFETY_MS) {
      return cached.token;
    }

    // Reads of one grant share a refresh, so a rotating refresh token is never redeemed twice. A read
    // after a reconnect starts its own rather than joining one whose result will be fenced out.
    const generation = this.#grantGeneration;
    if (this.#refreshing?.generation !== generation) {
      const flight = {
        generation,
        token: this.#refresh(refreshToken, generation).finally(() => {
          if (this.#refreshing === flight) this.#refreshing = undefined;
        }),
      };
      this.#refreshing = flight;
    }
    return this.#refreshing.token;
  }

  async #refresh(refreshToken: string, generation: number): Promise<string | null> {
    const outcome = await refreshTokens(this.#config(), refreshToken)
      .then(tokens => ({ tokens }), (error: unknown) => ({ error }));
    // A reconnect or revoke landed mid-flight, so its grant supersedes whatever this refresh got.
    if (this.#grantGeneration !== generation
      || this.ctx.storage.kv.get<string>("refreshToken") !== refreshToken) {
      return this.ctx.storage.kv.get<StoredAccessToken>("accessToken")?.token ?? null;
    }

    if ("error" in outcome) {
      const { error } = outcome;
      if (isGrantDeath(error)) {
        logger.info("refresh rejected; grant expired", { event: "credentials.refresh.expired", error });
        const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
        callback?.credentialsExpired().catch(err =>
          logger.warn("failed to notify credential expiry", {
            event: "credentials.expiry.notify.failed", error: err,
          }));
        return null;
      }
      logger.warn("access token refresh failed", { event: "credentials.refresh.failed", error });
      const cached = this.ctx.storage.kv.get<StoredAccessToken>("accessToken");
      if (cached && cached.expires > Date.now()) return cached.token;
      throw error;
    }

    const refreshed = outcome.tokens;
    if (refreshed.refreshToken) {
      this.ctx.storage.kv.put<string>("refreshToken", refreshed.refreshToken);
    }
    if (refreshed.scopes) {
      this.ctx.storage.kv.put<string[]>("grantedScopes", refreshed.scopes);
    }
    const token: StoredAccessToken = {
      token: refreshed.accessToken,
      expires: refreshed.expiresAt ?? 0,
    };
    this.ctx.storage.kv.put<StoredAccessToken>("accessToken", token);
    return token.token;
  }

  async alarm(): Promise<void> {
    // Drop the account if the flow never completed, or if this was a transient auth-only sign-in
    // grant (used once to read the email for login).
    if (!this.hasRefreshToken() || this.ctx.storage.kv.get<boolean>("ephemeral")) {
      this.ctx.storage.deleteAll();
    }
  }

  async revoke(): Promise<void> {
    this.ctx.storage.deleteAlarm();
    this.ctx.storage.deleteAll();
  }
}

type GatekeeperUserImplProps = { userObjectId: string };

@validateRpc()
export class GatekeeperUserImpl extends WorkerEntrypoint<Env, GatekeeperUserImplProps>
                                implements CloudflareGatekeeperUser {
  #account() {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    return this.ctx.exports.UserAccount.get(id);
  }

  async describe(): Promise<AccountDescription> {
    const account = this.#account();
    // Both reads start before either is awaited, and settle together so a failure in one cannot
    // abandon the other as an unhandled rejection.
    const [token, grantedScopes] = await Promise.all([
      account.getAccessToken().catch(() => null), account.getGrantedScopes(),
    ]);
    const identity = token ? await fetchIdentity(token) : null;
    const grantedResourceUrlPatterns = grantedResourcePatterns(grantedScopes);
    return {
      displayName: identity?.displayName,
      uniqueName: identity?.email,
      avatar: { url: CLOUDFLARE_LOGO_URL },
      grantedResourceUrlPatterns,
      grantedResourceTypeIds: getGrantedResourceTypeIds({ grantedResourceUrlPatterns }, RESOURCES),
    };
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    const token = await this.#account().getAccessToken();
    if (!token) return null;
    const identity = await fetchIdentity(token);
    return identity?.email ?? null;
  }

  async ensureResources(resourceUrlPatterns: string[]): Promise<{url?: string}> {
    resourceUrlPatterns = resourceUrlPatterns.map(value => resourceTypeUrlPattern(RESOURCES, value));
    const account = this.#account();
    const grantedPatterns = new Set(grantedResourcePatterns(await account.getGrantedScopes()));
    if (resourceUrlPatterns.every(pattern => grantedPatterns.has(pattern))) return {};

    const union = [...new Set([...grantedPatterns, ...resourceUrlPatterns])];
    const initiationNonce = generateNonce();
    await account.prepareReconnect(initiationNonce, persistentScopesForResources(union));
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
  }

  async getUsableAccessToken(): Promise<string | null> {
    return this.#account().getAccessToken().catch(() => null);
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return RESOURCES;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    const workers = parseWorkersResourceUrl(url);
    if (workers) {
      const { resource } = workers;
      const binding = await pin(await connect(this.#account()), workers.binding);
      const props = { userObjectId: this.ctx.props.userObjectId, binding };
      return { class: this.ctx.exports.CloudflareWorkersGatekeeper({ props }), resource };
    }
    const parsed = parseObservabilityResourceUrl(url);
    return {
      class: this.ctx.exports.CloudflareObservabilityGatekeeper({
        props: { userObjectId: this.ctx.props.userObjectId, ...parsed },
      }),
      resource: parsed.workerName ? WORKER_OBSERVABILITY_RESOURCE : ACCOUNT_OBSERVABILITY_RESOURCE,
    };
  }

  async startResourceConfigurator(resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    const getToken = () => this.#account().getAccessToken();
    if (resourceUrlPattern === ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern) {
      return {
        iframeHtml: ACCOUNT_CONFIGURATOR_HTML,
        ui: new RpcStub(new CloudflareAccountConfiguratorUI(getToken)),
      };
    }
    if (resourceUrlPattern === WORKER_OBSERVABILITY_RESOURCE.urlPattern) {
      return {
        iframeHtml: WORKER_CONFIGURATOR_HTML,
        ui: new RpcStub(new CloudflareWorkerConfiguratorUI(getToken)),
      };
    }
    if (resourceUrlPattern === ACCOUNT_WORKERS_RESOURCE.urlPattern) {
      return {
        iframeHtml: WORKERS_ACCOUNT_CONFIGURATOR_HTML,
        ui: new RpcStub(new CloudflareAccountConfiguratorUI(getToken)),
      };
    }
    if (resourceUrlPattern === WORKER_RESOURCE.urlPattern) {
      return {
        iframeHtml: WORKERS_WORKER_CONFIGURATOR_HTML,
        ui: new RpcStub(new CloudflareDeployedWorkerConfiguratorUI(getToken)),
      };
    }
    throw new Error(`Unsupported Cloudflare resource configurator type: ${resourceUrlPattern}`);
  }

  async revoke(): Promise<void> {
    await this.#account().revoke();
  }

  async reconnect(): Promise<{ url: string }> {
    const initiationNonce = generateNonce();
    const scopes = await this.#account().getGrantedScopes();
    await this.#account().prepareReconnect(initiationNonce, scopes);
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
  }

  async commitReconnect(stageId: string): Promise<void> {
    await this.#account().commitReconnect(stageId);
  }

  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.CloudflareVerifier({
      props: { userObjectId: this.ctx.props.userObjectId },
    });
  }
}

/**
 * Whether these credentials have account-wide telemetry access: false when Cloudflare denies
 * access, throwing when it can't tell.
 */
async function canReadTelemetry(token: string, accountId: string): Promise<boolean> {
  const api = new CloudflareObservabilityApi(async () => token, accountId);
  const failure = await api.assertAccountTelemetryAccess()
    .then(() => undefined, (error: unknown) => ({ error }));
  if (!failure) return true;
  const { error } = failure;
  if (deniesAccess(error)) {
    logger.info("observer denied access to bound telemetry", {
      event: "observer.denied", status: error.status,
    });
    return false;
  }
  // Whoever asked may log this, and Cloudflare's own message can quote what it was sent. So the
  // error is not attached as the cause either.
  const reason = error instanceof CloudflareObservabilityApiError
    ? [`HTTP ${error.status}`, ...error.codes.map((code) => `code ${code}`)].join(", ")
    : "no answer";
  throw new Error(`Could not check access to Workers logs (${reason}).`);
}

/** How many requests a Worker can wait for at once. The runtime holds back the rest. */
const OPEN_REQUESTS = 6;

/** Vendor-specific verifier methods trusted only after the overseer's same-vendor handoff. */
export interface CloudflareVerifierApi extends GatekeeperUserVerifier {
  /** Check account-wide telemetry access without using cached verdicts. */
  hasObservabilityAccess(accountId: string, workerName?: string): Promise<boolean>;

  /**
   * Whether this connected Cloudflare account can read telemetry in each account, in order,
   * reusing recent answers (see UserAccount.checkTelemetryAccess). Throws when access can't be
   * determined.
   */
  checkTelemetryAccess(accountIds: string[]): Promise<boolean[]>;

  /** Whether this account can itself read each subresource a Workers connection reported. */
  canReadWorkers(subresources: string[]): Promise<boolean[]>;
}

/** Verifies an observer's access using that observer's own Cloudflare credentials. */
@validateRpc()
export class CloudflareVerifier extends WorkerEntrypoint<Env, GatekeeperUserImplProps>
    implements CloudflareVerifierApi {
  async hasObservabilityAccess(accountId: string, _workerName?: string): Promise<boolean> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    const account = this.ctx.exports.UserAccount.get(id);
    // Use the same live token and scope gate, bypassing the verification cache for admission.
    const [allowed] = await account.checkTelemetryAccess([accountId], false);
    return allowed;
  }

  async checkTelemetryAccess(accountIds: string[]): Promise<boolean[]> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    return this.ctx.exports.UserAccount.get(id).checkTelemetryAccess(accountIds);
  }

  async canReadWorkers(subresources: string[]): Promise<boolean[]> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    const account = this.ctx.exports.UserAccount.get(id);
    const signIn = await connect(account);
    const check = async (subresource: string) => {
      const resource = parseSubresource(subresource);
      if (!resource.logs) return canRead(signIn, resource);
      // Cloudflare answers a log search 200 while leaving out Workers the caller cannot see, so only
      // account-wide access proves access to one Worker's. Never from the cache: this is the only check
      // made before a collaborator is let in, since addObserver() does nothing on this connection.
      const [allLogs] = await account.checkTelemetryAccess([resource.accountId], false);
      // Last, because it throws for a lapsed or revoked sign-in. The telemetry check answers "no",
      // which tells collaborators they lack access when they only need to reconnect.
      return await canRead(signIn, resource) && allLogs;
    };
    // A list can report hundreds of Workers. Only so many requests leave at once, and one that waits
    // for its turn is already running out of time.
    const allowed: boolean[] = [];
    for (let i = 0; i < subresources.length; i += OPEN_REQUESTS) {
      allowed.push(...await Promise.all(subresources.slice(i, i + OPEN_REQUESTS).map(check)));
    }
    // The telemetry check uses whichever sign-in is current, and the user can sign in as someone else
    // at any point. An answer put together from two sign-ins is nobody's, and an old one is stale.
    // One that expired meanwhile says nothing about access either, and connect() throws for it.
    if ((await connect(account)).generation !== signIn.generation) {
      throw new Error("This Cloudflare connection changed while its access was being checked.");
    }
    return allowed;
  }
}

// For either binding type, each reported account requires the observer's own connection to pass
// /queries?perPage=5 then /telemetry/keys. UserAccount caches these verdicts for verification;
// addObserver runs the same check uncached. Unknown IDs fail before any probe runs.
const verifyObservabilityAccess = observerAccessVerifier({
  hasCollectionAccess: (verifier: Fetcher<CloudflareVerifierApi>, subresources: readonly string[]) =>
    verifier.checkTelemetryAccess(subresources.map(parseObservabilitySubresourceId)),
});

type CloudflareObservabilityGatekeeperProps = {
  userObjectId: string;
  accountId: string;
  workerName?: string;
};

@validateRpc()
export class CloudflareObservabilityGatekeeper
    extends DurableObject<Env, CloudflareObservabilityGatekeeperProps>
    implements Gatekeeper<CloudflareObservabilitySession> {
  #account() {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    return this.ctx.exports.UserAccount.get(id);
  }

  #api(): CloudflareObservabilityApi {
    const account = this.#account();
    return new CloudflareObservabilityApi(
      () => account.getAccessToken(),
      this.ctx.props.accountId,
      this.ctx.props.workerName,
    );
  }

  async describe(): Promise<ResourceDescription> {
    const workerName = this.ctx.props.workerName;
    return {
      url: workerName
        ? workerObservabilityUrl(this.ctx.props.accountId, workerName)
        : accountObservabilityUrl(this.ctx.props.accountId),
      title: workerName ? `${workerName} observability` : "Workers Observability",
      snippet: workerName
        ? `Read logs, invocations, metrics, and traces for ${workerName}.`
        : "Read logs, invocations, metrics, and traces across this Cloudflare account.",
      suggestedBindingName: workerName ? "WORKER_OBSERVABILITY" : "CLOUDFLARE_OBSERVABILITY",
      tsType: "CloudflareObservabilitySession",
    };
  }

  async getTypeScriptTypes(): Promise<string> { return TYPES_CODE; }
  async getAutoApprovableActions(): Promise<ActionKind[]> { return []; }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<CloudflareObservabilitySession> {
    const target = this.ctx.props.workerName
      ? `Worker ${this.ctx.props.workerName}`
      : `Cloudflare account ${this.ctx.props.accountId}`;
    return new CloudflareObservabilitySessionImpl(this.#api(), approvalQueue.dup(), target,
      observabilitySubresourceId(this.ctx.props.accountId));
  }

  async addObserver(_id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    // The overseer only hands a verifier back to its own vendor. Both bindings require
    // account-wide access for collaborators.
    const verifier = user as unknown as Fetcher<CloudflareVerifierApi>;
    if (!(await verifier.hasObservabilityAccess(this.ctx.props.accountId, this.ctx.props.workerName))) {
      throw new Error("This collaborator does not have access to the bound Workers telemetry.");
    }
  }

  async removeObserver(_id: string): Promise<void> {
    // Strategy B verifies on each admission and retains no observer state to remove.
  }

  /**
   * Both binding types report `account/<accountId>`. Both this method and addObserver() require
   * account-wide access via /queries?perPage=5 then /telemetry/keys; only verification uses the cache.
   */
  async verifyObserverAccess(
      observers: {id: string, verifier: Fetcher<GatekeeperUserVerifier>}[],
      subresources: string[]): Promise<{allowedObserverIds: string[]}> {
    return verifyObservabilityAccess(observers, subresources);
  }

  /**
   * `_cache` is unused (a read-only resource applies nothing), but declaring it keeps the
   * signature aligned with the `Gatekeeper` interface, which is also what lets the workerd test
   * suite pass a stand-in cache through the class-typed facet stub.
   */
  async applyAction(_action: number, _cache: RpcStub<GitCache>): Promise<void> {
    throw new Error("This resource is read-only.");
  }
  async rejectAction(_action: number): Promise<void> { throw new Error("This resource is read-only."); }
  async revertAction(_action: number): Promise<void> { throw new Error("This resource is read-only."); }
}
