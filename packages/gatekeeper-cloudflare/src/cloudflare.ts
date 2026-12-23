import { WorkerEntrypoint, DurableObject, RpcStub } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import {
  GatekeeperVendor as GatekeeperVendorIface,
  Gatekeeper,
  GatekeeperUserVerifier,
  VendorDescription,
  GatekeeperConnectCallback,
  GatekeeperConnectOptions,
  AccountDescription,
  SupportedResource,
  ResourceConfiguratorFrame,
  ResourceDescription,
  ApprovalQueue,
  ActionKind,
  ActionDescription,
  GitCache,
  stripTrailingSlashes,
  workerVersionTag,
  type ConnectHandoff,
  resourceTypeUrlPattern,
  requestedResourceUrlPatterns,
  getGrantedResourceTypeIds,
} from "@gadgets/workshop-shared/gatekeeper";
import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import { KvTtlCache } from "@gadgets/gatekeeper-kit/cache";
import {
  NONCE_KEY,
  advanceToOAuth,
  claimOAuth,
  isConnectAttempted,
  markConnectAttempted,
  putInitiation,
  type StoredNonce,
} from "@gadgets/gatekeeper-kit/connect-handshake";
import {
  ACCESS_TOKEN_SAFETY_MS,
  CONNECT_TIMEOUT_MS,
  NONCE_BYTES,
  generateNonce,
} from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  INVALID_LINK_HTML,
  connectHandoffPageHtml,
  errorPageHtml,
  htmlResponse,
} from "@gadgets/gatekeeper-kit/connect-pages";
import {
  PreviewOAuth,
  PreviewOAuthConfigurationError,
  type PreviewOAuthEnv,
} from "@gadgets/gatekeeper-kit/preview-oauth";
import {
  commitStagedCredentials,
  discardStagedCredentials,
  stageCredentials,
} from "@gadgets/gatekeeper-kit/credential-stage";
import {
  clearCredentialExpiryLatch,
  notifyCredentialsExpiredOnce,
} from "@gadgets/gatekeeper-kit/credential-expiry";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { OAuthResponseError } from "@gadgets/gatekeeper-kit/oauth-client";
import { SingleFlight } from "@gadgets/gatekeeper-kit/single-flight";
import { CloudflareAuthUnavailableError, type AccessTokenOptions } from "./cloudflare-client.js";
import { CloudflareGatekeeperUser } from "@gadgets/workshop-shared/cloudflare-gatekeeper";
import {
  getOAuthConfig,
  buildAuthorizeUrl,
  generatePkce,
  exchangeCode,
  refreshTokens,
  isGrantDeath,
  AUTH_SCOPES,
  BILLING_SCOPES,
  persistentScopesForResources,
} from "./oauth";
import { fetchIdentity, type CloudflareIdentity } from "./cloudflare-api";
import {
  ALL_CLOUDFLARE_RESOURCES,
  ACCOUNT_OBSERVABILITY_RESOURCE,
  WORKER_OBSERVABILITY_RESOURCE,
  WORKER_SCRIPT_RESOURCE,
  WORKER_READ_ONLY_SLICE, WORKER_SCRIPT_SCOPES,
  WORKER_CREATION_SCOPES,
  OBSERVABILITY_SCOPE,
  OBSERVABILITY_SCOPES,
  WORKERS_METADATA_READ_SCOPE,
  assertCreatableWorkerScriptName,
  grantedCloudflarePatternsWithPrivateGrants,
  grantedCloudflareResourcePatterns,
  hasAccountTelemetryProbeScopes,
  hasWorkerEditorScopes,
  hasWorkerReadScopes,
  isPrivateCloudflareGrant,
  requiredOAuthScopesForResources,
  accountObservabilityUrl,
  workerObservabilityUrl,
  parseCloudflareResourceUrl,
  observabilitySubresourceId,
  parseObservabilitySubresourceId,
} from "./resources.js";
import { CloudflareObservabilityApi, deniesAccess } from "./observability-api.js";
import { CloudflareObservabilityApiError } from "./observability-parse.js";
import { createCloudflareClient, scopeTo } from "./cloudflare-client.js";
import {
  hasWorkerContentReadOAuthScope,
  isWorkerContentProbeTarget,
  parseCloudflareProbeTarget,
  probeCloudflareSubresourceAccess,
  type ParsedCloudflareProbeTarget,
} from "./observer-probe.js";
import { CloudflareObservabilitySessionImpl } from "./observability-session.js";
import {
  CloudflareAccountConfiguratorUI,
  CloudflarePlatformConfiguratorUI,
  CloudflareWorkerConfiguratorUI,
  CloudflareWorkerCreationConfiguratorUI,
} from "./cloudflare-configurators.js";

import ACCOUNT_CONFIGURATOR_HTML from "./generated/cloudflare-account-configurator-ui.txt";
import WORKER_CONFIGURATOR_HTML from "./generated/cloudflare-worker-configurator-ui.txt";
import WORKER_SCRIPT_CONFIGURATOR_HTML from "./generated/cloudflare-worker-script-configurator-ui.txt";
import WORKER_CREATION_CONFIGURATOR_HTML from "./generated/cloudflare-worker-creation-configurator-ui.txt";
import { VENDOR_ID } from "./vendor.js";
import type { CloudflareObservabilitySession } from "./types.js";
import TYPES_CODE from "./types.txt";
import WORKER_SCRIPT_TYPES_CODE from "./worker-script-types.txt";
import { obsContext } from "./observability.js";
import type { CloudflareVerifierApi } from "./observer-verifier.js";
export type { CloudflareVerifierApi } from "./observer-verifier.js";
export {
  CloudflareWorkerScriptGatekeeper,
  type CloudflareWorkerScriptGatekeeperProps,
} from "./gatekeepers/worker-script-gatekeeper.js";

const ALL_TYPES_CODE = [TYPES_CODE, WORKER_SCRIPT_TYPES_CODE].join("\n\n");

const logger = obsContext.createLogger({
  component: "gatekeeper.cloudflare",
  vendorId: VENDOR_ID,
});

// Bumped whenever the scope-to-resource-grant mapping narrows for existing connections so
// Workshop's cached AccountDescription is refreshed via callback.refreshDescription().
const LEGACY_GRANT_DESCRIPTION_SYNC_VERSION = 1;
const GRANT_DESCRIPTION_SYNC_VERSION_KEY = "grantDescriptionSyncVersion";
const GRANT_DESCRIPTION_SYNC_REQUIRED_KEY = "grantDescriptionSyncRequired";


type NonceExtra = {
  /**
   * Set when this flow reconnects an existing account, so its grant is staged rather than made
   * live. The mode travels with the flow instead of living on the account: committing one
   * reconnect while another is in flight must not change how that other flow lands.
   */
  reconnect?: boolean;
  verifier?: string;
  scopes?: string[];
  requestedResourcePatterns?: string[];
  redirectUri?: string;
};

// A cached access token plus its absolute expiry (unix ms).
type StoredAccessToken = { token: string; expires: number };
/** The live keys a completed OAuth exchange writes, as one value so a reconnect can stage it. */
type StoredGrant = {
  refreshToken: string;
  accessToken: StoredAccessToken;
  grantedScopes: string[];
  identity?: CloudflareIdentity;
  identityVerifiedAt?: number;
};

const IDENTITY_MISMATCH_MESSAGE =
  "This connection is pinned to a different Cloudflare account. Sign in with the original Cloudflare account and reconnect, or add the other Cloudflare account separately.";

class CloudflareIdentityMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudflareIdentityMismatchError";
  }
}

class CloudflareMissingScopesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudflareMissingScopesError";
  }
}

class CloudflareOAuthAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudflareOAuthAuthorizationError";
  }
}

class TelemetryProbeTokenRotatedError extends Error {
  constructor() {
    super("Cloudflare telemetry probe rotated its access token.");
    this.name = "TelemetryProbeTokenRotatedError";
  }
}

function safeOAuthRefreshLogFields(error: unknown): { status?: number; error?: unknown } {
  if (error instanceof OAuthResponseError) {
    return { status: error.httpStatus };
  }
  return { error };
}

function toSafeAuthRefreshError(): Error {
  return new Error("Could not refresh Cloudflare credentials.");
}

// How long an observer's account reuses its answer about reading an account's telemetry, counted
// from when it asked Cloudflare. Cloudflare doesn't say when access changes: a revoked role is
// noticed only once the answer that allowed it expires, while a denial is kept briefly so that a
// new grant is noticed soon.
const TELEMETRY_ACCESS_ALLOWED_TTL_MS = 15 * 60_000;
const TELEMETRY_ACCESS_DENIED_TTL_MS = 15_000;
// Reuse the identity just verified by OAuth callback during the immediate sign-in/reconnect
// handoff (`getAuthenticatedEmail()` + `describe()`) before refreshing `/user` on later reads.
const IDENTITY_FRESH_TTL_MS = 60_000;

const USER_DETAILS_READ_SCOPES = new Set([
  "user-details:read",
  "user-details.read",
  "user_details:read",
  "user_details.read",
]);

function grantIncludesIdentityScope(scopes: readonly string[]): boolean {
  return scopes.some((scope) => USER_DETAILS_READ_SCOPES.has(scope));
}

function sameScopeSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const scope of setA) {
    if (!setB.has(scope)) return false;
  }
  return true;
}

// Official Cloudflare logomark (orange cloud on a transparent background), as a data URI so it can
// be rendered directly as the vendor/account avatar.
const CLOUDFLARE_LOGO_URL =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 209.51 94.74">` +
      `<path fill="#f4801f" d="M143.05,93.42l1.07-3.71c1.27-4.41.8-8.48-1.34-11.48-2-2.76-5.26-4.38-9.25-4.57L58,72.7a1.47,1.47,0,0,1-1.35-2,2,2,0,0,1,1.75-1.34l76.26-1c9-.41,18.84-7.75,22.27-16.71l4.34-11.36a2.68,2.68,0,0,0,.18-1,3.31,3.31,0,0,0-.06-.54,49.67,49.67,0,0,0-95.49-5.14,22.35,22.35,0,0,0-35,23.42A31.73,31.73,0,0,0,.34,93.45a1.47,1.47,0,0,0,1.45,1.27l139.49,0h0A1.83,1.83,0,0,0,143.05,93.42Z"/>` +
      `<path fill="#f9ab41" d="M168.22,41.15q-1,0-2.1.06a.88.88,0,0,0-.32.07,1.17,1.17,0,0,0-.76.8l-3,10.26c-1.28,4.41-.81,8.48,1.34,11.48a11.65,11.65,0,0,0,9.24,4.57l16.11,1a1.44,1.44,0,0,1,1.14.62,1.5,1.5,0,0,1,.17,1.37,2,2,0,0,1-1.75,1.34l-16.73,1c-9.09.42-18.88,7.75-22.31,16.7l-1.21,3.16a.9.9,0,0,0,.79,1.22h57.63A1.55,1.55,0,0,0,208,93.63a41.34,41.34,0,0,0-39.76-52.48Z"/>` +
      `</svg>`,
  );

// Optional env vars (may be omitted from wrangler.jsonc; secrets come from .dev.vars / dashboard).
type Env = Cloudflare.Env &
  PreviewOAuthEnv & {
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

const NOT_CONFIGURED_HTML = errorPageHtml(
  "Cloudflare Gatekeeper Not Configured",
  "Please see the README.md for instructions on configuring an OAuth client ID and secret.",
);

function oauthErrorHtml(error: string, errorDescription: string | null): string {
  const details = errorDescription ? `${error}: ${errorDescription}` : error;
  const needsAdminScopeHint =
    error === "invalid_scope" && (errorDescription ?? "").includes("workers-scripts.admin");
  const hint = needsAdminScopeHint
    ? " To create or delete Workers, enable the Workers Admin (workers-scripts.admin) scope on this Cloudflare OAuth client in the Cloudflare Dashboard (Manage Account -> Configurations -> OAuth clients), then retry."
    : "";
  return errorPageHtml("Cloudflare Authorization Failed", `${details}${hint}`);
}

function previewOAuthFor(env: Env): PreviewOAuth | Response {
  try {
    return new PreviewOAuth({
      callbackUri: `${getBaseUrl(env)}/oauth`,
      env,
    });
  } catch (err) {
    if (err instanceof PreviewOAuthConfigurationError) {
      return htmlResponse(errorPageHtml("Cloudflare Gatekeeper Misconfigured", err.message), 503);
    }
    throw err;
  }
}

function userAccountStub(
  ctx: ExecutionContext,
  doId: string,
): DurableObjectStub<UserAccount> | null {
  let id: DurableObjectId;
  try {
    id = ctx.exports.UserAccount.idFromString(doId);
  } catch {
    return null;
  }
  return ctx.exports.UserAccount.get(id);
}

/** Main HTTP entrypoint -- used only to initiate and complete the OAuth flow. */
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
      if (req.method !== "GET") {
        return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
      }
      if (!env.CLIENT_ID || !env.CLIENT_SECRET) {
        return htmlResponse(NOT_CONFIGURED_HTML, 503);
      }
      const previewOAuth = previewOAuthFor(env);
      if (previewOAuth instanceof Response) return previewOAuth;
      const doId = path[0];
      const initiationNonce = path[1];
      const stub = userAccountStub(ctx, doId);
      if (!stub) return htmlResponse(INVALID_LINK_HTML, 400);
      const begun = await stub.beginOAuthFlow(initiationNonce, previewOAuth.redirectUri);
      if (begun === null) {
        return htmlResponse(INVALID_LINK_HTML, 400);
      }
      const config = getOAuthConfig(
        env.CLIENT_ID,
        env.CLIENT_SECRET,
        getBaseUrl(env),
        previewOAuth.redirectUri,
      )!;
      const state = await previewOAuth.createAuthorizationState({
        userObjectId: doId,
        oauthNonce: begun.oauthNonce,
      });
      const authUrl = buildAuthorizeUrl(config, state, begun.challenge, begun.scopes);
      return Response.redirect(authUrl, 302);
    } else if (relPath === "/oauth") {
      if (req.method !== "GET") {
        return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
      }
      const previewOAuth = previewOAuthFor(env);
      if (previewOAuth instanceof Response) return previewOAuth;

      const error = url.searchParams.get("error");
      if (error) {
        const rawState = url.searchParams.get("state");
        if (rawState) {
          try {
            const resolved = await previewOAuth.handleCallback(url);
            if (resolved.kind === "relay") return resolved.response;
            const stub = userAccountStub(ctx, resolved.state.userObjectId);
            if (stub) {
              await stub.consumeOAuthNonce(
                resolved.state.oauthNonce,
                "Cloudflare authorization failed. Please try again.",
              );
            }
          } catch {
            // Still render the provider OAuth error details below if state was omitted or expired.
          }
        }
        return htmlResponse(oauthErrorHtml(error, url.searchParams.get("error_description")), 400);
      }

      const rawState = url.searchParams.get("state");
      if (!rawState) return new Response("Error: no 'state' provided", { status: 400 });
      let doId: string;
      let oauthNonce: string;
      try {
        const resolved = await previewOAuth.handleCallback(url);
        if (resolved.kind === "relay") return resolved.response;
        ({ userObjectId: doId, oauthNonce } = resolved.state);
      } catch (err) {
        if (err instanceof PreviewOAuthConfigurationError) {
          return htmlResponse(
            errorPageHtml("Cloudflare Gatekeeper Misconfigured", err.message),
            503,
          );
        }
        return new Response("Error: malformed state", { status: 400 });
      }
      const code = url.searchParams.get("code");
      if (!code) return new Response("Error: no 'code' provided", { status: 400 });

      const stub = userAccountStub(ctx, doId);
      if (!stub) return htmlResponse(INVALID_LINK_HTML, 400);
      try {
        const handoff = await stub.acceptAuthCode(code, oauthNonce);
        if (!handoff) {
          return htmlResponse(INVALID_LINK_HTML, 400);
        }
        return htmlResponse(connectHandoffPageHtml(handoff));
      } catch (err) {
        if (
          err instanceof CloudflareIdentityMismatchError ||
          (err instanceof Error && err.name === "CloudflareIdentityMismatchError")
        ) {
          return htmlResponse(
            errorPageHtml(
              "That's a different Cloudflare account",
              "The Cloudflare account you signed in with does not match the account this connection was originally set up for. Sign in with the original Cloudflare account and try reconnecting again, or add the other Cloudflare account as a separate connection.",
            ),
            409,
          );
        }
        if (
          err instanceof CloudflareMissingScopesError ||
          (err instanceof Error && err.name === "CloudflareMissingScopesError")
        ) {
          return htmlResponse(errorPageHtml("Missing Cloudflare Permissions", err.message), 403);
        }
        if (
          err instanceof CloudflareOAuthAuthorizationError ||
          (err instanceof Error && err.name === "CloudflareOAuthAuthorizationError")
        ) {
          return htmlResponse(errorPageHtml("Cloudflare Authorization Failed", err.message), 503);
        }
        logger.error("unexpected error while completing Cloudflare OAuth callback", {
          event: "oauth.callback_failed",
          error: err,
        });
        return htmlResponse(
          errorPageHtml(
            "Cloudflare Authorization Failed",
            "Could not finish connecting your Cloudflare account. Please try again.",
          ),
          503,
        );
      }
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
      tagline: "Sign in, use AI Gateway, Workers Observability & Worker Scripts",
      description:
        "Sign in with your Cloudflare account and use your own Cloudflare AI Gateway credits for " +
        "usage beyond the free tier. You can also connect Workers Observability to inspect logs, " +
        "invocations, traces, and aggregate metrics, and Worker Scripts to inspect Cloudflare Workers.",
      providesAuth: true,
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  async connectAccount(
    callback: Fetcher<GatekeeperConnectCallback>,
    options?: GatekeeperConnectOptions,
  ): Promise<{ url: string }> {
    const userObjectId = this.ctx.exports.UserAccount.newUniqueId();
    const initiationNonce = generateNonce();
    const authOnly = options?.scopes === "auth";
    const requestedPatterns = requestedResourceUrlPatterns(options, ALL_CLOUDFLARE_RESOURCES)?.map(
      (pattern) => resourceTypeUrlPattern(ALL_CLOUDFLARE_RESOURCES, pattern),
    );
    const scopes = authOnly ? AUTH_SCOPES : persistentScopesForResources(requestedPatterns);
    // Omitting resource selectors means "all advertised resource types" (AGENTS.md), while
    // explicit `[]` preserves billing-only connections.
    const requiredPatterns = authOnly
      ? undefined
      : (requestedPatterns ?? ALL_CLOUDFLARE_RESOURCES.map((resource) => resource.urlPattern));
    await this.ctx.exports.UserAccount.get(userObjectId).setCallback(
      callback,
      initiationNonce,
      scopes,
      authOnly,
      requiredPatterns,
    );
    return { url: `${getBaseUrl(this.env)}/${userObjectId.toString()}/${initiationNonce}` };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return ALL_CLOUDFLARE_RESOURCES;
  }

  async createResource(
    resourceTypeId: string,
    title: string,
  ): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
    action: ActionDescription;
  }> {
    const resourceUrlPattern = resourceTypeUrlPattern(ALL_CLOUDFLARE_RESOURCES, resourceTypeId);
    if (resourceUrlPattern !== WORKER_SCRIPT_RESOURCE.urlPattern) {
      throw new Error(`Unsupported creatable Cloudflare resource type: ${resourceTypeId}`);
    }
    const scriptName = assertCreatableWorkerScriptName(title);
    const desc = buildDescription(
      "Creates a new Cloudflare Worker script in the Cloudflare account you choose. " +
        "No code is deployed until a version is uploaded and deployed.",
    )
      .inline("Worker name", scriptName)
      .finish();
    return {
      class: this.ctx.exports.CloudflareWorkerScriptGatekeeper({
        props: { creation: { scriptName } },
      }),
      resource: WORKER_SCRIPT_RESOURCE,
      action: {
        title: sanitizeTitle(`Create Cloudflare Worker "${scriptName}"`),
        ...desc,
        implementsRevert: false,
        autoApprovable: false,
        awaitDecision: true,
      },
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return ALL_TYPES_CODE;
  }
}

export class UserAccount extends DurableObject<Env> {
  #refreshing:
    | { generation: number; ignoreCachedFallback: boolean; token: Promise<string | null> }
    | undefined;
  readonly #descriptionSyncFlights = new SingleFlight<number>();
  // Bumped by every grant write. It keys and fences refreshes, so a replaced grant is detected even
  // when the new grant reuses the refresh token.
  #grantGeneration = 0;
  // Monotonic sequence for `/user` identity lookups within a DO instance so a slower overlapping
  // lookup cannot overwrite a newer cached profile on the same grant.
  #identityLookupSeq = 0;
  #identitySyncedSeq = 0;
  // In-flight `credentialsExpired()` notifications so `commitReconnect()` can finish draining any
  // old-grant notification before returning to Workshop (which then marks the account restored).
  readonly #expiryNotifications = new Set<Promise<void>>();
  // This account's answers about reading accounts' telemetry (see checkTelemetryAccess). Partitioned
  // by a per-grant random authority stored in KV (#writeGrant) so an in-flight probe from a revoked
  // grant cannot populate a replacement grant's cache even after deleteAll() resets cache generation.
  readonly #access = new KvTtlCache(
    this.ctx.storage.kv,
    () =>
      this.hasRefreshToken() ? (this.ctx.storage.kv.get<string>("grantAuthority") ?? "legacy") : undefined,
    { name: "accessV2" },
  );
  readonly #subresourceAccess = new KvTtlCache(
    this.ctx.storage.kv,
    () =>
      this.hasRefreshToken() ? (this.ctx.storage.kv.get<string>("grantAuthority") ?? "legacy") : undefined,
    { name: "subresourceAccess" },
  );
  #config(redirectUriOverride?: string) {
    const baseUrl = getBaseUrl(this.env);
    let redirectUri = redirectUriOverride;
    if (!redirectUri) {
      try {
        redirectUri = new PreviewOAuth({ callbackUri: `${baseUrl}/oauth`, env: this.env })
          .redirectUri;
      } catch {
        redirectUri = undefined;
      }
    }
    const config = getOAuthConfig(this.env.CLIENT_ID, this.env.CLIENT_SECRET, baseUrl, redirectUri);
    if (!config) throw new Error("The Cloudflare Gatekeeper is not configured.");
    return config;
  }

  async setCallback(
    callback: Fetcher<GatekeeperConnectCallback>,
    initiationNonce: string,
    scopes: string[],
    ephemeral?: boolean,
    requestedResourcePatterns?: string[],
  ) {
    if (!this.hasRefreshToken()) {
      this.ctx.storage.setAlarm(Date.now() + CONNECT_TIMEOUT_MS);
    }
    this.ctx.storage.kv.put("callback", callback);
    // Auth-only sign-in grants are transient: dropped shortly after the email is read.
    this.ctx.storage.kv.put<boolean>("ephemeral", ephemeral ?? false);
    putInitiation<NonceExtra>(this.ctx.storage.kv, initiationNonce, Date.now(), {
      reconnect: false,
      scopes,
      ...(requestedResourcePatterns && requestedResourcePatterns.length > 0
        ? { requestedResourcePatterns }
        : {}),
    });
  }

  async prepareReconnect(
    initiationNonce: string,
    scopes: string[],
    requestedResourcePatterns?: string[],
  ) {
    putInitiation<NonceExtra>(this.ctx.storage.kv, initiationNonce, Date.now(), {
      reconnect: true,
      scopes,
      ...(requestedResourcePatterns && requestedResourcePatterns.length > 0
        ? { requestedResourcePatterns }
        : {}),
    });
  }

  #getGrantedScopesSync(): string[] {
    // Accounts connected before resource grants existed had exactly the billing scopes.
    return this.ctx.storage.kv.get<string[]>("grantedScopes") ?? [...BILLING_SCOPES];
  }

  async getGrantedScopes(): Promise<string[]> {
    return this.#getGrantedScopesSync();
  }

  async getStoredIdentityWithGeneration(): Promise<{
    identity: CloudflareIdentity | null;
    generation: number;
    lookupSeq: number;
    fresh: boolean;
  }> {
    const identity = this.ctx.storage.kv.get<CloudflareIdentity>("identity") ?? null;
    const verifiedAt = this.ctx.storage.kv.get<number>("identityVerifiedAt");
    const ageMs = typeof verifiedAt === "number" ? Date.now() - verifiedAt : undefined;
    const fresh =
      identity !== null &&
      ageMs !== undefined &&
      ageMs >= 0 &&
      ageMs < IDENTITY_FRESH_TTL_MS;
    return {
      identity,
      generation: this.#grantGeneration,
      lookupSeq: ++this.#identityLookupSeq,
      fresh,
    };
  }

  async syncStoredIdentity(
    identity: CloudflareIdentity,
    generation: number,
    lookupSeq?: number,
  ): Promise<CloudflareIdentity | null> {
    const stored = this.ctx.storage.kv.get<CloudflareIdentity>("identity") ?? null;
    if (
      this.#grantGeneration !== generation ||
      !this.hasRefreshToken() ||
      (lookupSeq !== undefined && lookupSeq <= this.#identitySyncedSeq) ||
      (stored && stored.id !== identity.id)
    ) {
      return stored;
    }
    if (!stored || stored.email !== identity.email || stored.displayName !== identity.displayName) {
      this.ctx.storage.kv.put<CloudflareIdentity>("identity", identity);
    }
    this.ctx.storage.kv.put<number>("identityVerifiedAt", Date.now());
    if (lookupSeq !== undefined) {
      this.#identitySyncedSeq = lookupSeq;
    }
    return identity;
  }

  #getAuthorityIdSync(): string {
    const stored = this.ctx.storage.kv.get<CloudflareIdentity>("identity");
    return stored ? `cf-user:${stored.id}` : `account-do:${this.ctx.id.toString()}`;
  }

  async getAuthorityId(): Promise<string> {
    if (!this.hasRefreshToken()) {
      throw new Error(
        "Cloudflare account is disconnected or missing OAuth credentials. Reconnect Cloudflare to continue.",
      );
    }
    return this.#getAuthorityIdSync();
  }

  /**
   * Verify+consume the initiation nonce; mint a fresh OAuth nonce + PKCE pair. Returns the OAuth
   * nonce (for the `state`) and the PKCE challenge (for the authorize URL), or null if invalid.
   */
  async beginOAuthFlow(
    initiationNonce: string,
    redirectUri?: string,
  ): Promise<{ oauthNonce: string; challenge: string; scopes: string[] } | null> {
    const stored = this.ctx.storage.kv.get<StoredNonce<NonceExtra>>(NONCE_KEY);
    // Carry scopes on the nonce so a concurrent prepareReconnect/setCallback cannot overwrite the
    // scopes of an already-started OAuth flow. Fall back to the legacy shared "scopes" key only for
    // flows initiated before this field existed, and fail closed to billing if missing.
    const scopes = stored?.scopes ??
      this.ctx.storage.kv.get<string[]>("scopes") ?? [...BILLING_SCOPES];
    const { verifier, challenge } = await generatePkce();
    const oauthNonce = advanceToOAuth<NonceExtra>(
      this.ctx.storage.kv,
      initiationNonce,
      Date.now(),
      {
        ...(stored?.reconnect ? { reconnect: true } : {}),
        verifier,
        scopes,
        ...(stored?.requestedResourcePatterns && stored.requestedResourcePatterns.length > 0
          ? { requestedResourcePatterns: stored.requestedResourcePatterns }
          : {}),
        ...(redirectUri ? { redirectUri } : {}),
      },
    );
    if (oauthNonce === null) return null;
    return { oauthNonce, challenge, scopes };
  }

  async #notifyConnectFailed(
    callback: Fetcher<GatekeeperConnectCallback>,
    reason: string,
  ): Promise<void> {
    if (typeof callback.connectFailed !== "function") return;
    try {
      await callback.connectFailed(reason);
    } catch (error) {
      logger.warn("failed to notify connect callback of OAuth failure", {
        event: "oauth.connect_failed_notify_failed",
        error,
      });
    }
  }

  /** Ends an in-flight OAuth attempt when the provider returned an OAuth refusal (`?error=...`). */
  async consumeOAuthNonce(oauthNonce: string, reason?: string): Promise<boolean> {
    const stored = claimOAuth<NonceExtra>(this.ctx.storage.kv, oauthNonce, Date.now());
    if (!stored) return false;
    if (!stored.reconnect && !isConnectAttempted(this.ctx.storage.kv)) {
      const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
      if (callback) {
        await this.#notifyConnectFailed(
          callback,
          reason ?? "Cloudflare authorization failed. Please try again.",
        );
      }
    }
    return true;
  }

  /**
   * Finishes the OAuth code exchange and returns the handoff for the page the browser lands on, or
   * null when the callback's nonce doesn't match.
   */
  async acceptAuthCode(code: string, oauthNonce: string): Promise<ConnectHandoff | null> {
    const stored = claimOAuth<NonceExtra>(this.ctx.storage.kv, oauthNonce, Date.now());
    if (!stored || !stored.verifier) {
      return null;
    }
    const requestedScopes = stored.scopes ??
      this.ctx.storage.kv.get<string[]>("scopes") ?? [...BILLING_SCOPES];
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (!callback) {
      throw new CloudflareOAuthAuthorizationError(
        "Took too long to complete the authorization. Please try again.",
      );
    }
    const failAuthorization = async (reason: string): Promise<never> => {
      if (!stored.reconnect && !isConnectAttempted(this.ctx.storage.kv)) {
        await this.#notifyConnectFailed(callback, reason);
      }
      throw new CloudflareOAuthAuthorizationError(reason);
    };

    const tokens = await exchangeCode(
      this.#config(stored.redirectUri),
      code,
      stored.verifier,
    ).catch(async (err: unknown) => {
      logger.warn("Cloudflare OAuth code exchange failed", {
        event: "credentials.exchange_failed",
        ...safeOAuthRefreshLogFields(err),
      });
      return failAuthorization("Cloudflare OAuth exchange failed.");
    });
    if (!tokens.refreshToken) {
      return failAuthorization("Cloudflare OAuth exchange returned no refresh token.");
    }

    const identity = await fetchIdentity(tokens.accessToken);
    if (!identity) {
      return failAuthorization(
        "Could not verify which Cloudflare user authorized this connection. Please try again.",
      );
    }
    const identityVerifiedAt = Date.now();
    let pinned = this.ctx.storage.kv.get<CloudflareIdentity>("identity");
    if (stored.reconnect && !pinned && this.hasRefreshToken()) {
      // reconnect or revoke cannot have its newer pin overwritten by a stale `/user` result.
      const legacyGeneration = this.#grantGeneration;
      // Distinguish a genuinely dead/unscoped legacy token (falls through so the user can
      // reconnect) from a transient refresh or `/user` outage (fails closed instead of
      // skipping the mismatch check). Use a refresh-capable token provider so a locally
      // unexpired token that Cloudflare already rejects gets a single 401 refresh before
      // falling back.
      let existingToken: string | null;
      try {
        existingToken = await this.getAccessToken({ forceRefresh: false });
      } catch {
        return failAuthorization(
          "Could not verify the existing Cloudflare connection identity. Please try again.",
        );
      }
      if (existingToken) {
        // Only allow a 403 permission-denial fallback when stored grant metadata confirms the
        // existing grant omitted the identity scope. Pre-resource-grants accounts (no stored
        // `grantedScopes` key) had `BILLING_SCOPES`, which already included `user-details.read`, so
        // a generic 403 `10000` must fail closed rather than bypassing identity verification.
        const storedGrantedScopes = this.ctx.storage.kv.get<string[]>("grantedScopes");
        const grantKnownToLackIdentityScope =
          Array.isArray(storedGrantedScopes) && !grantIncludesIdentityScope(storedGrantedScopes);
        let legacyGrantRevoked = false;
        const legacyTokenProvider = async (options?: AccessTokenOptions): Promise<string> => {
          let token: string | null;
          try {
            token = options?.forceRefresh ? await this.getAccessToken(options) : existingToken;
          } catch {
            throw new CloudflareAuthUnavailableError(
              "Cloudflare access token is unavailable before request dispatch.",
            );
          }
          if (!token) {
            legacyGrantRevoked = true;
            throw new CloudflareAuthUnavailableError(
              "Existing Cloudflare credentials are no longer active.",
            );
          }
          return token;
        };
        try {
          pinned =
            (await fetchIdentity(legacyTokenProvider, {
              failClosedOnTransientError: true,
              allowMissingScopeFallback: grantKnownToLackIdentityScope,
            })) ?? undefined;
        } catch {
          if (legacyGrantRevoked) {
            pinned = undefined;
          } else {
            return failAuthorization(
              "Could not verify the existing Cloudflare connection identity. Please try again.",
            );
          }
        }
        if (this.#grantGeneration !== legacyGeneration) {
          return failAuthorization(
            "Cloudflare credentials changed while verifying the existing connection. Please try again.",
          );
        }
        if (pinned) {
          this.ctx.storage.kv.put<CloudflareIdentity>("identity", pinned);
          this.#identitySyncedSeq = ++this.#identityLookupSeq;
        }
      }
    }
    if (pinned && pinned.id !== identity.id) {
      if (!stored.reconnect && !isConnectAttempted(this.ctx.storage.kv)) {
        await this.#notifyConnectFailed(
          callback,
          "The Cloudflare account you signed in with does not match this connection.",
        );
      }
      throw new CloudflareIdentityMismatchError(IDENTITY_MISMATCH_MESSAGE);
    }

    // An omitted `scope` means the grant is exactly what this flow requested (RFC 6749 §5.1), so
    // record the request, never the full capability set: a billing-only flow must not advertise an
    // observability grant, or `ensureResources` would short-circuit into a binding that 403s with no
    // way to fix it. A missing request fails closed to billing, as in `beginOAuthFlow`.
    const grantedScopes = tokens.scopes ?? requestedScopes;
    const requestedPatterns = stored.requestedResourcePatterns ?? [];
    if (requestedPatterns.length > 0) {
      const grantedPatterns = new Set(grantedCloudflarePatternsWithPrivateGrants(grantedScopes));
      const missingPatterns = requestedPatterns.filter((pattern) => !grantedPatterns.has(pattern));
      if (missingPatterns.length > 0) {
        const missingScopes = requiredOAuthScopesForResources(missingPatterns).filter(
          (scope) => !grantedScopes.includes(scope),
        );
        const scopeHint = missingScopes.length > 0 ? ` (${missingScopes.join(", ")})` : "";
        const reason =
          `Cloudflare did not grant the required permissions${scopeHint} for the requested resource. ` +
          "Approve all requested permissions and try again.";
        if (!stored.reconnect && !isConnectAttempted(this.ctx.storage.kv)) {
          await this.#notifyConnectFailed(callback, reason);
        }
        throw new CloudflareMissingScopesError(reason);
      }
    }

    const grant: StoredGrant = {
      refreshToken: tokens.refreshToken,
      accessToken: { token: tokens.accessToken, expires: tokens.expiresAt ?? 0 },
      grantedScopes,
      identity,
      identityVerifiedAt,
    };

    let handoff: ConnectHandoff;
    if (stored.reconnect || isConnectAttempted(this.ctx.storage.kv)) {
      // The reconnect URL is a bearer capability, so the new grant is only staged until the Workshop
      // has confirmed the browser that finished the flow is the owner's (see commitReconnect). Bound
      // gadgets keep reading the current token meanwhile.
      const stageId = stageCredentials(this.ctx.storage.kv, grant, Date.now());
      try {
        handoff = await callback.reconnectComplete(stageId);
      } catch (err) {
        discardStagedCredentials(this.ctx.storage.kv, stageId);
        throw err;
      }
    } else {
      markConnectAttempted(this.ctx.storage.kv);
      this.#writeGrant(grant);
      try {
        handoff = await callback.complete(
          this.ctx.exports.GatekeeperUserImpl({ props: { userObjectId: this.ctx.id.toString() } }),
        );
      } catch (err) {
        this.#grantGeneration++;
        this.#refreshing = undefined;
        this.ctx.storage.kv.delete("refreshToken");
        this.ctx.storage.kv.delete("accessToken");
        this.ctx.storage.kv.delete("grantAuthority");
        this.ctx.storage.kv.delete("grantedScopes");
        this.ctx.storage.kv.delete(GRANT_DESCRIPTION_SYNC_VERSION_KEY);
        this.ctx.storage.kv.delete(GRANT_DESCRIPTION_SYNC_REQUIRED_KEY);
        this.ctx.storage.kv.delete("identity");
        this.ctx.storage.kv.delete("identityVerifiedAt");
      this.#access.invalidateAll();
      this.#subresourceAccess.invalidateAll();
      throw err;
    }
    if (this.ctx.storage.kv.get<boolean>("ephemeral")) {
        this.ctx.storage.setAlarm(Date.now() + 2 * 60 * 1000);
      } else {
        this.ctx.storage.deleteAlarm();
      }
    }
    return handoff;
  }

  async #notifyCredentialsExpired(): Promise<void> {
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    const stageId = this.ctx.storage.kv.get<string>("grantStageId");
    const target =
      callback !== undefined && stageId !== undefined
        ? ({
            credentialsExpired: () => callback.credentialsExpired(stageId),
          } as Fetcher<GatekeeperConnectCallback>)
        : callback;
    const pending = notifyCredentialsExpiredOnce(this.ctx.storage.kv, target, VENDOR_ID);
    this.#expiryNotifications.add(pending);
    try {
      await pending;
    } finally {
      this.#expiryNotifications.delete(pending);
    }
  }

  async #drainExpiryNotifications(inFlightExpiry: readonly Promise<void>[]): Promise<void> {
    if (inFlightExpiry.length === 0) return;
    await Promise.allSettled(inFlightExpiry);
  }

  /** Makes the grant staged under `stageId` live; see GatekeeperUser.commitReconnect. */
  async commitReconnect(stageId: string): Promise<void> {
    const inFlightExpiry = Array.from(this.#expiryNotifications);
    const grant = commitStagedCredentials<StoredGrant>(this.ctx.storage.kv, Date.now(), stageId);
    if (!grant) throw new Error("No reconnect is awaiting confirmation. Please try again.");
    if (!grant.identity || typeof grant.identity.id !== "string" || grant.identity.id.length === 0) {
      throw new Error(
        "This reconnect could not verify the Cloudflare account identity. Please start the reconnect again.",
      );
    }
    const pinned = this.ctx.storage.kv.get<CloudflareIdentity>("identity");
    if (pinned && pinned.id !== grant.identity.id) {
      throw new CloudflareIdentityMismatchError(IDENTITY_MISMATCH_MESSAGE);
    }
    this.#writeGrant(grant, { requireDescriptionSync: true, stageId });
    if (!this.ctx.storage.kv.get<boolean>("ephemeral")) {
      this.ctx.storage.deleteAlarm();
    }
    await this.#drainExpiryNotifications(inFlightExpiry);
  }

  #writeGrant(grant: StoredGrant, options?: { requireDescriptionSync?: boolean; stageId?: string }) {
    this.#grantGeneration++;
    this.#identitySyncedSeq = ++this.#identityLookupSeq;
    this.ctx.storage.kv.put<string>("grantAuthority", generateNonce());
    if (options?.stageId !== undefined) {
      this.ctx.storage.kv.put<string>("grantStageId", options.stageId);
    } else {
      this.ctx.storage.kv.delete("grantStageId");
    }
    this.ctx.storage.kv.put<string>("refreshToken", grant.refreshToken);
    this.ctx.storage.kv.put<StoredAccessToken>("accessToken", grant.accessToken);
    this.ctx.storage.kv.put<string[]>("grantedScopes", grant.grantedScopes);
    this.ctx.storage.kv.put<number>(
      GRANT_DESCRIPTION_SYNC_VERSION_KEY,
      LEGACY_GRANT_DESCRIPTION_SYNC_VERSION,
    );
    if (options?.requireDescriptionSync) {
      // Keep the reconnect marked pending until Workshop confirms refreshDescription() persisted
      // the updated grant set, so a transient describe() failure during handoff still repairs.
      this.ctx.storage.kv.put<boolean>(GRANT_DESCRIPTION_SYNC_REQUIRED_KEY, true);
    } else {
      this.ctx.storage.kv.delete(GRANT_DESCRIPTION_SYNC_REQUIRED_KEY);
    }
    if (grant.identity) {
      this.ctx.storage.kv.put<CloudflareIdentity>("identity", grant.identity);
      if (typeof grant.identityVerifiedAt === "number") {
        this.ctx.storage.kv.put<number>("identityVerifiedAt", grant.identityVerifiedAt);
      } else {
        this.ctx.storage.kv.delete("identityVerifiedAt");
      }
    }
    this.ctx.storage.kv.delete("credentialsExpiryPending");
    clearCredentialExpiryLatch(this.ctx.storage.kv);
    this.#access.invalidateAll();
    this.#subresourceAccess.invalidateAll();
  }

  hasRefreshToken() {
    return this.ctx.storage.kv.get<string>("refreshToken") !== undefined;
  }

  #needsGrantDescriptionSync(): boolean {
    return (
      this.ctx.storage.kv.get<number>(GRANT_DESCRIPTION_SYNC_VERSION_KEY) !==
        LEGACY_GRANT_DESCRIPTION_SYNC_VERSION ||
      Boolean(this.ctx.storage.kv.get<boolean>(GRANT_DESCRIPTION_SYNC_REQUIRED_KEY))
    );
  }

  /**
   * Refreshes Workshop's cached `AccountDescription` when a legacy connection needs its
   * resource-grant mapping updated or after a token refresh narrows granted resource patterns.
   */
  async syncLegacyGrantDescription(options?: { tokenConfirmed?: boolean }): Promise<void> {
    if (!this.#needsGrantDescriptionSync()) {
      return;
    }
    const generation = this.#grantGeneration;
    const synced = await this.#descriptionSyncFlights.run(generation, () =>
      this.#runSyncLegacyGrantDescription(generation, Boolean(options?.tokenConfirmed)),
    );
    // If a concurrent token refresh narrowed scopes while the flight was running, coalesce a
    // single follow-up sync on the same generation. Never auto-retry a failed flight per waiter.
    if (
      synced &&
      this.#grantGeneration === generation &&
      this.#needsGrantDescriptionSync()
    ) {
      await this.#descriptionSyncFlights.run(generation, () =>
        this.#runSyncLegacyGrantDescription(generation, Boolean(options?.tokenConfirmed)),
      );
    }
  }

  async #runSyncLegacyGrantDescription(
    generation: number,
    tokenConfirmed: boolean,
  ): Promise<boolean> {
    if (!this.#needsGrantDescriptionSync()) {
      return false;
    }
    if (
      this.#grantGeneration !== generation ||
      !this.hasRefreshToken() ||
      this.ctx.storage.kv.get<boolean>("credentialsExpiryPending")
    ) {
      return false;
    }
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (!callback) return false;
    // Confirm a live token before refreshing the cached description unless a refresh just
    // succeeded, so expired grants do not churn describe() unnecessarily.
    let confirmedToken: string | null = null;
    if (!tokenConfirmed) {
      try {
        confirmedToken = await this.getAccessToken();
      } catch {
        return false;
      }
      if (!confirmedToken) return false;
    }
    if (
      this.#grantGeneration !== generation ||
      !this.hasRefreshToken() ||
      this.ctx.storage.kv.get<boolean>("credentialsExpiryPending")
    ) {
      return false;
    }
    const postTokenScopes = this.#getGrantedScopesSync();

    // Pre-upgrade accounts have no stored identity in KV. When the grant includes
    // `user-details.read`, backfill identity before calling refreshDescription so a
    // transient `/user` outage defers migration instead of wiping displayName/uniqueName.
    if (
      this.ctx.storage.kv.get<CloudflareIdentity>("identity") === undefined &&
      grantIncludesIdentityScope(postTokenScopes)
    ) {
      let currentIdentityToken = confirmedToken;
      let useStoredOnFirstCall = currentIdentityToken !== null;
      const identityTokenProvider = async (tokenOptions?: AccessTokenOptions): Promise<string> => {
        if (
          this.#grantGeneration !== generation ||
          !this.hasRefreshToken() ||
          this.ctx.storage.kv.get<boolean>("credentialsExpiryPending")
        ) {
          throw new CloudflareAuthUnavailableError(
            "Cloudflare credentials changed before /user identity backfill.",
          );
        }
        if (useStoredOnFirstCall && !tokenOptions?.forceRefresh && currentIdentityToken !== null) {
          useStoredOnFirstCall = false;
          return currentIdentityToken;
        }
        useStoredOnFirstCall = false;
        const refreshed = await this.getAccessToken(tokenOptions);
        if (
          !refreshed ||
          this.#grantGeneration !== generation ||
          !this.hasRefreshToken() ||
          this.ctx.storage.kv.get<boolean>("credentialsExpiryPending")
        ) {
          throw new CloudflareAuthUnavailableError(
            "Cloudflare access token is unavailable for /user identity backfill.",
          );
        }
        currentIdentityToken = refreshed;
        return refreshed;
      };
      const lookupSeq = ++this.#identityLookupSeq;
      let backfilled: CloudflareIdentity | null = null;
      try {
        backfilled = await fetchIdentity(identityTokenProvider, {
          failClosedOnTransientError: true,
          allowMissingScopeFallback: true,
        });
      } catch (error) {
        logger.warn(
          "proceeding with legacy Cloudflare grant description sync without /user backfill",
          {
            event: "grant.description_sync.identity_unavailable",
            error,
          },
        );
      }
      if (
        this.#grantGeneration !== generation ||
        !this.hasRefreshToken() ||
        this.ctx.storage.kv.get<boolean>("credentialsExpiryPending")
      ) {
        return false;
      }
      if (backfilled && lookupSeq > this.#identitySyncedSeq) {
        this.ctx.storage.kv.put<CloudflareIdentity>("identity", backfilled);
        this.ctx.storage.kv.put<number>("identityVerifiedAt", Date.now());
        this.#identitySyncedSeq = lookupSeq;
      }
    }

    const syncedPatterns = grantedCloudflareResourcePatterns(this.#getGrantedScopesSync());
    if (typeof callback.refreshDescription !== "function") return false;
    try {
      // Never call credentialsRestored() for a description-only sync: that clears
      // credentialsExpired in Workshop and can mask a concurrent terminal refresh failure.
      await callback.refreshDescription();
    } catch (error) {
      logger.warn("failed to refresh legacy Cloudflare grant description", {
        event: "grant.description_sync.failed",
        error,
      });
      return false;
    }
    if (
      this.#grantGeneration === generation &&
      this.hasRefreshToken() &&
      !this.ctx.storage.kv.get<boolean>("credentialsExpiryPending")
    ) {
      this.ctx.storage.kv.put<number>(
        GRANT_DESCRIPTION_SYNC_VERSION_KEY,
        LEGACY_GRANT_DESCRIPTION_SYNC_VERSION,
      );
      const latestPatterns = grantedCloudflareResourcePatterns(this.#getGrantedScopesSync());
      if (sameScopeSet(syncedPatterns, latestPatterns)) {
        this.ctx.storage.kv.delete(GRANT_DESCRIPTION_SYNC_REQUIRED_KEY);
      }
      return true;
    }
    return false;
  }

  /**
   * Whether these credentials have account-wide telemetry access in each account, in order.
   *
   * Unless bypassed for admission (`useCache: false`), reuses an allowed answer for up to
   * `TELEMETRY_ACCESS_ALLOWED_TTL_MS` and a denial for up to `TELEMETRY_ACCESS_DENIED_TTL_MS`.
   * A connection with no usable credentials or whose grant lacks telemetry is denied without
   * consulting the cache. Throws when Cloudflare can't answer or the account is reconnected
   * mid-check; errors are never cached.
   */
  #hasProbeScopesOrExplain(scopes: string[], explainMissingScopes: boolean): boolean {
    if (hasAccountTelemetryProbeScopes(scopes)) return true;
    if (explainMissingScopes && scopes.includes(OBSERVABILITY_SCOPE)) {
      throw new Error(
        "This Cloudflare connection lacks Workers Metadata Read permission (workers-scripts.metadata_read), which is required to verify Workers Observability access. Re-authenticate this Cloudflare account to grant Workers Metadata Read and try again.",
      );
    }
    return false;
  }

  async checkTelemetryAccess(
    accountIds: string[],
    options?: { useCache?: boolean; explainMissingScopes?: boolean },
  ): Promise<boolean[]> {
    const useCache = options?.useCache ?? true;
    const explainMissingScopes = options?.explainMissingScopes ?? false;
    const generation = this.#grantGeneration;
    const assertSameGrant = () => {
      if (this.#grantGeneration !== generation) {
        throw new Error(
          "This Cloudflare connection was reconnected while its access was being checked.",
        );
      }
    };
    const token = await this.#getAccessTokenSanitized({ forceRefresh: false });
    // Read after the token, since a refresh records the scopes it returned, which may have narrowed.
    const scopes = await this.getGrantedScopes();
    assertSameGrant();
    if (!token || !this.#hasProbeScopesOrExplain(scopes, explainMissingScopes)) {
      return accountIds.map(() => false);
    }
    const allowed: boolean[] = [];
    // Asked one at a time, so a long list doesn't trip Cloudflare's per-user rate limit.
    for (const accountId of accountIds) {
      const probe = () =>
        this.#probeAccountTelemetryAccess(accountId, generation, explainMissingScopes);
      // The `accessV2` cache namespace excludes older verdicts from before the `/workers/domains` gate.
      const granted = useCache
        ? await this.#access.cached(
            observabilitySubresourceId(accountId),
            (allowedAccess) =>
              allowedAccess ? TELEMETRY_ACCESS_ALLOWED_TTL_MS : TELEMETRY_ACCESS_DENIED_TTL_MS,
            probe,
          )
        : await probe();
      assertSameGrant();
      allowed.push(granted);
    }
    return allowed;
  }

  /**
   * Run both account-level telemetry probes (`GET /workers/domains` and `POST /telemetry/keys`)
   * against the same access token and scope snapshot. If a 401 refresh rotates the token
   * mid-probe, recheck scopes and restart the full probe under the refreshed token rather than
   * combining an older `/workers/domains` result with a newer `/telemetry/keys` result.
   */
  async #probeAccountTelemetryAccess(
    accountId: string,
    generation: number,
    explainMissingScopes = false,
  ): Promise<boolean> {
    const assertSameGrant = () => {
      if (this.#grantGeneration !== generation) {
        throw new Error(
          "This Cloudflare connection was reconnected while its access was being checked.",
        );
      }
    };
    let hasRefreshed = false;
    let restartedForConcurrentRotation = false;
    for (let probeAttempt = 0; probeAttempt < 3; probeAttempt++) {
      const current = await this.#getAccessTokenSanitized({ forceRefresh: false });
      assertSameGrant();
      const scopes = await this.getGrantedScopes();
      assertSameGrant();
      if (!current || !this.#hasProbeScopesOrExplain(scopes, explainMissingScopes)) {
        return false;
      }
      let rotated = false;
      let nextToken: string | null = null;
      const pinnedToken = async (options?: AccessTokenOptions): Promise<string | null> => {
        assertSameGrant();
        if (options?.forceRefresh) {
          if (!hasRefreshed) {
            const refreshed = await this.#getAccessTokenSanitized(options);
            assertSameGrant();
            // Set `rotated` and `hasRefreshed` only after the refresh settles so a transient
            // refresh outage propagates as an indeterminate error instead of caching a false denial.
            hasRefreshed = true;
            rotated = true;
            nextToken = refreshed;
            // Throw a sentinel so `#request` aborts cleanly without synthesizing a local 401 and
            // the outer loop restarts both probe requests under the refreshed token.
            throw new TelemetryProbeTokenRotatedError();
          }
          // Cloudflare still returned 401 after we already refreshed once in this probe. Throw an
          // indeterminate error instead of returning `null` and risking a false cached denial.
          throw new Error(
            "Cloudflare credentials remained unauthorized after refreshing during telemetry access check.",
          );
        }
        return current;
      };
      try {
        await new CloudflareObservabilityApi(pinnedToken, accountId).assertAccountTelemetryAccess();
      } catch (error) {
        assertSameGrant();
        if (error instanceof TelemetryProbeTokenRotatedError || rotated) {
          if (!nextToken) return false;
          continue;
        }
        if (deniesAccess(error)) {
          logger.info("Observer denied access to bound telemetry", {
            event: "observer.denied",
            status: error.status,
          });
          return false;
        }
        // The overseer logs whatever a verifier throws, and Cloudflare's own error text is not ours to put there, so only the status crosses the boundary without attaching a cause.
        if (error instanceof CloudflareObservabilityApiError && error.fromProvider) {
          // oxlint-disable-next-line eslint/preserve-caught-error -- the cause would carry Cloudflare's text.
          throw new Error(`Cloudflare could not confirm telemetry access (HTTP ${error.status}).`);
        }
        throw error;
      }
      assertSameGrant();
      const postScopes = await this.getGrantedScopes();
      assertSameGrant();
      if (!this.#hasProbeScopesOrExplain(postScopes, explainMissingScopes)) {
        return false;
      }
      const postToken = await this.#getAccessTokenSanitized({ forceRefresh: false });
      assertSameGrant();
      if (postToken !== current) {
        if (!restartedForConcurrentRotation) {
          restartedForConcurrentRotation = true;
          continue;
        }
        throw new Error("Cloudflare credentials changed while checking telemetry access.");
      }
      return true;
    }
    throw new Error("Cloudflare credentials changed while checking telemetry access.");
  }

  #holdsSubresourceGrant(target: ParsedCloudflareProbeTarget): boolean {
    const scopes = this.#getGrantedScopesSync();
    if (grantedCloudflareResourcePatterns(scopes).includes(WORKER_SCRIPT_RESOURCE.urlPattern)) {
      return true;
    }
    if (isWorkerContentProbeTarget(target) || target.kind === "account") {
      return scopes.includes(WORKERS_METADATA_READ_SCOPE) && hasWorkerContentReadOAuthScope(scopes);
    }
    if (target.kind === "worker" || target.kind === "worker-version" || target.kind === "worker-versions" || target.kind === "worker-legacy-version") {
      return scopes.includes(WORKERS_METADATA_READ_SCOPE);
    }
    return false;
  }

  /**
   * Check Worker script subresource access (canonical `account/<accountId>/worker/<workerId>`,
   * etc.), caching allowed answers for 15m and denials for 15s under the current grant's authority.
   * Snapshots `#grantGeneration`, active token, and granted scopes before the batch and verifies
   * all three afterwards (even on cache hits), restarting from index 0 on mid-batch drift up to
   * a bounded retry cap before failing closed.
   */
  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    const MAX_BATCH_ATTEMPTS = 3;
    for (let batchAttempt = 0; batchAttempt < MAX_BATCH_ATTEMPTS; batchAttempt++) {
      const generation = this.#grantGeneration;
      const initialToken = await this.#getAccessTokenSanitized({ forceRefresh: false });
      if (this.#grantGeneration !== generation) {
        continue;
      }
      const initialScopes = this.#getGrantedScopesSync();
      if (!initialToken) {
        if (this.#grantGeneration !== generation) {
          continue;
        }
        return subresources.map(() => false);
      }

      const allowed: boolean[] = [];
      let drifted = false;
      for (const sub of subresources) {
        const target = parseCloudflareProbeTarget(sub);
        if (!target || !this.#holdsSubresourceGrant(target)) {
          if (this.#grantGeneration !== generation) {
            drifted = true;
            break;
          }
          allowed.push(false);
          continue;
        }
        const cached = await this.#subresourceAccess.cached(
          sub,
          (granted) =>
            granted ? TELEMETRY_ACCESS_ALLOWED_TTL_MS : TELEMETRY_ACCESS_DENIED_TTL_MS,
          () => this.#probeSubresourceAccess(sub, generation, target),
        );
        if (this.#grantGeneration !== generation) {
          drifted = true;
          break;
        }
        allowed.push(cached);
      }
      if (drifted) {
        continue;
      }

      const postToken = await this.#getAccessTokenSanitized({ forceRefresh: false });
      const postScopes = this.#getGrantedScopesSync();
      if (
        this.#grantGeneration !== generation ||
        postToken !== initialToken ||
        !sameScopeSet(initialScopes, postScopes)
      ) {
        continue;
      }
      return allowed;
    }
    throw new Error("Cloudflare credentials changed while checking subresource access.");
  }

  async #probeSubresourceAccess(
    sub: string,
    generation: number,
    target: ParsedCloudflareProbeTarget,
  ): Promise<boolean> {
    const assertSameGrant = () => {
      if (this.#grantGeneration !== generation) {
        throw new Error(
          "Cloudflare connection was reconnected while its access was being checked.",
        );
      }
    };
    assertSameGrant();
    if (!this.#holdsSubresourceGrant(target)) {
      return false;
    }
    const tokenGetter = (options?: AccessTokenOptions): Promise<string | null> => {
      assertSameGrant();
      return this.#getAccessTokenSanitized(options);
    };
    const allowed = await probeCloudflareSubresourceAccess(tokenGetter, sub, {
      getGrantGeneration: () => this.#grantGeneration,
      getGrantedScopes: () => this.#getGrantedScopesSync(),
    });
    assertSameGrant();
    if (allowed && !this.#holdsSubresourceGrant(target)) {
      return false;
    }
    return allowed;
  }

  /**
   * Returns a usable access token (refreshing if needed), or null if the credentials are gone or
   * can no longer be refreshed (in which case the workshop is notified via credentialsExpired()).
   * A refresh that fails without proving the grant dead falls back to the still-unexpired cached
   * token, or throws.
   */
  async getAccessToken(options?: AccessTokenOptions): Promise<string | null> {
    const refreshToken = this.ctx.storage.kv.get<string>("refreshToken");
    if (!refreshToken) {
      if (this.ctx.storage.kv.get<boolean>("credentialsExpiryPending")) {
        const generation = this.#grantGeneration;
        await this.#notifyCredentialsExpired();
        // A reconnect may have installed a fresh grant while credentialsExpired() was in flight.
        if (this.#grantGeneration !== generation) {
          return this.#currentTokenAfterFence(generation);
        }
      }
      return null;
    }
    const cached = this.ctx.storage.kv.get<StoredAccessToken>("accessToken");
    const forceRefresh = options?.forceRefresh === true;
    const staleToken = options?.staleToken;
    const isStale = forceRefresh && (staleToken === undefined || cached?.token === staleToken);
    if (!isStale && cached && cached.expires > Date.now() + ACCESS_TOKEN_SAFETY_MS) {
      return cached.token;
    }
    if (isStale) {
      // Evict the rejected token and invalidate cached observer verdicts before refreshing so a
      // transient refresh failure cannot leave a dead token unlocking stale cached allows.
      this.ctx.storage.kv.delete("accessToken");
      this.#access.invalidateAll();
      this.#subresourceAccess.invalidateAll();
    }
    // Reads of one grant share a refresh, so a rotating refresh token is never redeemed twice.
    // A read after a reconnect starts its own rather than joining one whose result will be fenced out.
    const generation = this.#grantGeneration;
    let flight = this.#refreshing;
    if (flight?.generation !== generation) {
    const created: {
      generation: number;
      ignoreCachedFallback: boolean;
      token: Promise<string | null>;
    } = {
      generation,
      ignoreCachedFallback: isStale,
      token: this.#refresh(refreshToken, generation, () => created.ignoreCachedFallback).then(
        (tok) => {
          if (this.#refreshing === created) this.#refreshing = undefined;
          if (tok && this.ctx.storage.kv.get<boolean>(GRANT_DESCRIPTION_SYNC_REQUIRED_KEY)) {
            this.ctx.waitUntil(
              this.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {}),
            );
          }
          return tok;
        },
        (err) => {
          if (this.#refreshing === created) this.#refreshing = undefined;
          throw err;
        },
      ),
    };
      this.#refreshing = created;
      flight = created;
    } else if (isStale) {
      flight.ignoreCachedFallback = true;
    }
    return flight.token;
  }

  #currentTokenAfterFence(generation: number): Promise<string | null> {
    if (this.#refreshing?.generation === generation) this.#refreshing = undefined;
    const current = this.ctx.storage.kv.get<StoredAccessToken>("accessToken");
    if (current && current.expires > Date.now()) return Promise.resolve(current.token);
    return this.getAccessToken();
  }

  async #refresh(
    refreshToken: string,
    generation: number,
    ignoreCachedFallback: () => boolean,
  ): Promise<string | null> {
    const outcome = await refreshTokens(this.#config(), refreshToken).then(
      (tokens) => ({ tokens }),
      (error: unknown) => ({ error }),
    );
    // A reconnect or revoke landed mid-flight, so its grant supersedes whatever this refresh got.
    if (
      this.#grantGeneration !== generation ||
      this.ctx.storage.kv.get<string>("refreshToken") !== refreshToken
    ) {
      return this.#currentTokenAfterFence(generation);
    }
    if ("error" in outcome) {
      const { error } = outcome;
      if (isGrantDeath(error)) {
        logger.warn("access token refresh rejected; grant expired", {
          event: "credentials.refresh.expired",
          ...safeOAuthRefreshLogFields(error),
        });
        this.ctx.storage.kv.delete("refreshToken");
        this.ctx.storage.kv.delete("accessToken");
        this.ctx.storage.kv.put<boolean>("credentialsExpiryPending", true);
        if (!this.ctx.storage.kv.get<boolean>("ephemeral")) {
          // Clear any pre-upgrade initial connect cleanup alarm so it cannot wipe an established
          // expired account before the user reconnects.
          this.ctx.storage.deleteAlarm();
        }
        this.#access.invalidateAll();
        this.#subresourceAccess.invalidateAll();
        await this.#notifyCredentialsExpired();
        // A reconnect may have installed a fresh grant while credentialsExpired() was in flight.
        if (this.#grantGeneration !== generation) {
          return this.#currentTokenAfterFence(generation);
        }
        return null;
      }
      logger.warn("access token refresh failed", {
        event: "credentials.refresh.failed",
        ...safeOAuthRefreshLogFields(error),
      });
      if (!ignoreCachedFallback()) {
        const cached = this.ctx.storage.kv.get<StoredAccessToken>("accessToken");
        if (cached && cached.expires > Date.now()) return cached.token;
      }
      throw error;
    }
    const refreshed = outcome.tokens;
    if (refreshed.refreshToken) {
      this.ctx.storage.kv.put<string>("refreshToken", refreshed.refreshToken);
    }
    if (refreshed.scopes) {
      const previousScopes = this.ctx.storage.kv.get<string[]>("grantedScopes") ?? [];
      this.ctx.storage.kv.put<string[]>("grantedScopes", refreshed.scopes);
      if (!sameScopeSet(previousScopes, refreshed.scopes)) {
        this.#access.invalidateAll();
        this.#subresourceAccess.invalidateAll();
        const previousPatterns = grantedCloudflareResourcePatterns(previousScopes);
        const refreshedPatterns = grantedCloudflareResourcePatterns(refreshed.scopes);
        if (!sameScopeSet(previousPatterns, refreshedPatterns)) {
          this.ctx.storage.kv.put<boolean>(GRANT_DESCRIPTION_SYNC_REQUIRED_KEY, true);
        }
      }
    }
    const token: StoredAccessToken = {
      token: refreshed.accessToken,
      expires: refreshed.expiresAt ?? 0,
    };
    this.ctx.storage.kv.put<StoredAccessToken>("accessToken", token);
    return token.token;
  }

  /**
   * Wrapper around `getAccessToken` for gatekeeper-facing RPC paths so `OAuthResponseError`
   * (including its non-enumerable provider `description`) never crosses an RPC boundary.
   */
  /**
   * Acquires a live access token and reads the current observability grant patterns right
   * afterward, so scope narrowing during a refresh (including a 401 refresh) is enforced
   * before an existing binding sends another telemetry request.
   */
  async getObservabilityAccessToken(
    options?: AccessTokenOptions,
  ): Promise<{ token: string | null; grantedPatterns: string[] }> {
    const token = await this.getAccessToken(options);
    if (!token || !this.hasRefreshToken()) {
      return { token: null, grantedPatterns: [] };
    }
    const grantedPatterns = grantedCloudflareResourcePatterns(this.#getGrantedScopesSync());
    return { token, grantedPatterns };
  }

  /** Acquires a live access token for Worker reads (accepts legacy read-only or Editor grants) alongside the live authority ID in the same DO turn. */
  async getWorkerScriptAccessToken(options?: AccessTokenOptions): Promise<{ token: string | null; hasGrant: boolean; authority: string | null }> {
    const token = await this.getAccessToken(options);
    if (!token || !this.hasRefreshToken()) return { token: null, hasGrant: false, authority: null };
    return { token, hasGrant: hasWorkerReadScopes(this.#getGrantedScopesSync()), authority: this.#getAuthorityIdSync() };
  }

  /** Acquires a live access token and verifies Workers Editor scopes and live authority ID in the same DO turn. */
  async getWorkerEditorAccessToken(options?: AccessTokenOptions): Promise<{ token: string | null; hasGrant: boolean; authority: string | null }> {
    const token = await this.getAccessToken(options);
    if (!token || !this.hasRefreshToken()) return { token: null, hasGrant: false, authority: null };
    return { token, hasGrant: hasWorkerEditorScopes(this.#getGrantedScopesSync()), authority: this.#getAuthorityIdSync() };
  }

  /**
   * Acquires a live access token and verifies all `WORKER_CREATION_SCOPES` (baseline Workers Editor
   * + `workers-scripts.admin`) and live authority ID in the same DO turn, so scope narrowing, token
   * rotation, or reconnect during a refresh (including a 401 refresh) is enforced atomically before
   * Worker creation, deletion, or secret-replacing uploads dispatch.
   */
  async getWorkerAdminAccessToken(
    options?: AccessTokenOptions,
  ): Promise<{ token: string | null; hasGrant: boolean; authority: string | null }> {
    const token = await this.getAccessToken(options);
    if (!token || !this.hasRefreshToken()) {
      return { token: null, hasGrant: false, authority: null };
    }
    const scopes = this.#getGrantedScopesSync();
    return {
      token,
      hasGrant: WORKER_CREATION_SCOPES.every((scope) => scopes.includes(scope)),
      authority: this.#getAuthorityIdSync(),
    };
  }

  readonly #workerMutationLeaseWaiters = new Set<() => void>();
  #readWorkerMutationLease(): { readonly leaseId: string; readonly expiresAt: number; readonly dispatch?: { readonly ownerKey: string; readonly actionLabel: string; readonly requiresAdmin?: boolean } } | null {
    const raw = this.ctx.storage.kv.get<{ readonly leaseId?: unknown; readonly expiresAt?: unknown; readonly dispatch?: { readonly ownerKey?: unknown; readonly actionLabel?: unknown; readonly requiresAdmin?: unknown } }>("workerMutationLease");
    if (!raw || typeof raw.leaseId !== "string" || !raw.leaseId || typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return null;
    const d = raw.dispatch, dispatch = d && typeof d.ownerKey === "string" && d.ownerKey && typeof d.actionLabel === "string" && d.actionLabel ? { ownerKey: d.ownerKey, actionLabel: d.actionLabel, ...(d.requiresAdmin === true ? { requiresAdmin: true } : {}) } : undefined;
    return { leaseId: raw.leaseId, expiresAt: raw.expiresAt, ...(dispatch ? { dispatch } : {}) };
  }
  #readStoredWorkerMutationFence(): { readonly fenceId: string; readonly ownerKey: string; readonly actionLabel: string; readonly message: string; readonly requiresAdmin?: boolean } | null {
    const raw = this.ctx.storage.kv.get<{ readonly fenceId?: unknown; readonly ownerKey?: unknown; readonly actionLabel?: unknown; readonly message?: unknown; readonly requiresAdmin?: unknown }>("workerMutationUnknownOutcome");
    if (!raw || typeof raw.ownerKey !== "string" || !raw.ownerKey || typeof raw.message !== "string" || !raw.message) return null;
    const fenceId = typeof raw.fenceId === "string" && raw.fenceId ? raw.fenceId : raw.ownerKey;
    return { fenceId, ownerKey: raw.ownerKey, actionLabel: typeof raw.actionLabel === "string" && raw.actionLabel ? raw.actionLabel : "mutation", message: raw.message, ...(raw.requiresAdmin === true ? { requiresAdmin: true } : {}) };
  }
  #activeWorkerMutationFence(): { readonly fenceId: string; readonly ownerKey: string; readonly actionLabel: string; readonly message: string; readonly requiresAdmin?: boolean } | null {
    const stored = this.#readStoredWorkerMutationFence();
    if (stored) return stored;
    const lease = this.#readWorkerMutationLease();
    if (!lease || lease.expiresAt > Date.now() || !lease.dispatch) return null;
    const { ownerKey, actionLabel, requiresAdmin } = lease.dispatch, message = `Cloudflare Worker mutations are fenced because an in-flight ${actionLabel} lease expired with an unknown outcome. Verify live Worker state in Cloudflare and reconcile before running another mutation.`;
    this.ctx.storage.kv.put("workerMutationUnknownOutcome", { fenceId: lease.leaseId, ownerKey, actionLabel, message, ...(requiresAdmin ? { requiresAdmin: true } : {}), recordedAt: new Date().toISOString() });
    this.ctx.storage.kv.delete("workerMutationLease");
    this.#notifyWorkerMutationLeaseWaiters();
    return { fenceId: lease.leaseId, ownerKey, actionLabel, message, ...(requiresAdmin ? { requiresAdmin: true } : {}) };
  }
  #notifyWorkerMutationLeaseWaiters(): void { for (const wake of Array.from(this.#workerMutationLeaseWaiters)) wake(); }
  async readWorkerMutationUnknownOutcome(): Promise<{ readonly fenceId: string; readonly ownerKey: string; readonly actionLabel: string; readonly message: string; readonly requiresAdmin?: boolean } | null> { return this.#activeWorkerMutationFence(); }
  async inspectWorkerMutationFence(expectedFenceId: string): Promise<{ readonly status: "fence"; readonly fence: { readonly fenceId: string; readonly ownerKey: string; readonly actionLabel: string; readonly message: string; readonly requiresAdmin?: boolean } } | { readonly status: "active_lease" } | { readonly status: "none" }> {
    const fence = this.#activeWorkerMutationFence(); if (fence) return { status: "fence", fence };
    const lease = this.#readWorkerMutationLease(); return lease && lease.leaseId === expectedFenceId && lease.expiresAt > Date.now() ? { status: "active_lease" } : { status: "none" };
  }
  async acquireWorkerMutationLease(ttlMs = 90_000, dispatch?: { readonly ownerKey: string; readonly actionLabel: string; readonly requiresAdmin?: boolean }, callerOwnerKey?: string): Promise<{ readonly ok: true; readonly leaseId: string } | { readonly ok: false; readonly reason: string }> {
    const safeTtlMs = Math.max(100, Math.min(300_000, Math.floor(ttlMs))), wsOf = (k?: string) => { const i = k?.indexOf(":") ?? -1; return !k || i === 0 ? undefined : i > 0 ? k.slice(0, i) : k; };
    while (true) {
      const fence = this.#activeWorkerMutationFence();
      if (fence) { const fw = wsOf(fence.ownerKey), dw = wsOf(dispatch?.ownerKey ?? callerOwnerKey); return { ok: false, reason: fw && fw === dw ? fence.message : "Cloudflare Worker mutations are fenced because a prior mutation had an unknown outcome. Verify live Worker state in Cloudflare and reconcile before running another mutation." }; }
      const existing = this.#readWorkerMutationLease();
      if (!existing || existing.expiresAt <= Date.now()) {
        const leaseId = crypto.randomUUID();
        this.ctx.storage.kv.put("workerMutationLease", { leaseId, expiresAt: Date.now() + safeTtlMs, ...(dispatch ? { dispatch } : {}) });
        return { ok: true, leaseId };
      }
      await new Promise<void>((resolve) => {
        const wake = () => { if (this.#workerMutationLeaseWaiters.delete(wake)) { clearTimeout(timer); resolve(); } };
        this.#workerMutationLeaseWaiters.add(wake);
        const timer = setTimeout(wake, Math.min(Math.max(1, existing.expiresAt - Date.now()), 1000));
      });
    }
  }
  async renewWorkerMutationLease(leaseId: string, ttlMs = 90_000, dispatch?: { readonly ownerKey: string; readonly actionLabel: string; readonly requiresAdmin?: boolean }): Promise<boolean> {
    if (this.#activeWorkerMutationFence()) return false;
    const existing = this.#readWorkerMutationLease();
    if (!existing || existing.leaseId !== leaseId || existing.expiresAt <= Date.now()) return false;
    const nextDispatch = dispatch ?? existing.dispatch;
    this.ctx.storage.kv.put("workerMutationLease", { leaseId, expiresAt: Date.now() + Math.max(100, Math.min(300_000, Math.floor(ttlMs))), ...(nextDispatch ? { dispatch: nextDispatch } : {}) });
    return true;
  }
  async releaseWorkerMutationLease(leaseId: string): Promise<void> {
    if (this.#readWorkerMutationLease()?.leaseId !== leaseId) return;
    this.ctx.storage.kv.delete("workerMutationLease"); this.#notifyWorkerMutationLeaseWaiters();
  }
  async fenceWorkerMutationUnknownOutcome(leaseId: string, ownerKey: string, actionLabel: string, message: string, requiresAdmin?: boolean): Promise<boolean> {
    const existingFence = this.#readStoredWorkerMutationFence();
    if (existingFence && existingFence.fenceId !== leaseId) return false;
    const currentLease = this.#readWorkerMutationLease();
    if (currentLease?.leaseId !== leaseId && existingFence?.fenceId !== leaseId) return false;
    const resolvedRequiresAdmin = requiresAdmin === true || currentLease?.dispatch?.requiresAdmin === true || existingFence?.requiresAdmin === true;
    this.ctx.storage.kv.put("workerMutationUnknownOutcome", { fenceId: leaseId, ownerKey, actionLabel, message, ...(resolvedRequiresAdmin ? { requiresAdmin: true } : {}), recordedAt: new Date().toISOString() });
    if (currentLease?.leaseId === leaseId) this.ctx.storage.kv.delete("workerMutationLease");
    this.#notifyWorkerMutationLeaseWaiters();
    return true;
  }
  async reconcileWorkerMutationUnknownOutcome(expectedFenceId?: string, receiptKey?: string, checkOnly?: boolean): Promise<boolean> {
    const rawReceipts = this.ctx.storage.kv.get<unknown>("reconciledWorkerMutationFences");
    const receipts = Array.isArray(rawReceipts) ? (rawReceipts as Array<{ readonly fenceId: string; readonly receiptKey: string }>) : [];
    if (expectedFenceId !== undefined && receiptKey !== undefined && receipts.some((r) => r.fenceId === expectedFenceId && r.receiptKey === receiptKey)) return true;
    if (checkOnly) return false;
    const fence = this.#activeWorkerMutationFence();
    if (!fence || (expectedFenceId !== undefined && fence.fenceId !== expectedFenceId)) return false;
    this.ctx.storage.kv.delete("workerMutationUnknownOutcome");
    if (receiptKey !== undefined) this.ctx.storage.kv.put("reconciledWorkerMutationFences", [...receipts.slice(-31), { fenceId: fence.fenceId, receiptKey }]);
    this.#notifyWorkerMutationLeaseWaiters();
    return true;
  }

  async #getAccessTokenSanitized(options?: AccessTokenOptions): Promise<string | null> {
    try {
      return await this.getAccessToken(options);
    } catch {
      throw toSafeAuthRefreshError();
    }
  }

  #hasEstablishedConnection(): boolean {
    return (
      this.hasRefreshToken() ||
      Boolean(this.ctx.storage.kv.get<boolean>("credentialsExpiryPending")) ||
      this.ctx.storage.kv.get("grantedScopes") !== undefined ||
      this.ctx.storage.kv.get("grantAuthority") !== undefined ||
      this.ctx.storage.kv.get("identity") !== undefined
    );
  }

  async alarm(): Promise<void> {
    // Drop the account if the flow never completed, or if this was a transient auth-only sign-in
    // grant (used once to read the email for login). Do NOT drop an established non-ephemeral
    // connection whose refresh token later expired (e.g. a pre-upgrade connection that still had
    // its initial one-hour connect cleanup alarm armed).
    const isEphemeral = Boolean(this.ctx.storage.kv.get<boolean>("ephemeral"));
    if (isEphemeral || !this.#hasEstablishedConnection()) {
      this.#grantGeneration++;
      this.#refreshing = undefined;
      this.#access.invalidateAll();
      this.#subresourceAccess.invalidateAll();
      this.ctx.storage.deleteAll();
    }
  }

  async revoke(): Promise<void> {
    // Snapshot any in-flight credentialsExpired() RPC before clearing state, then drain it
    // before resolving so a replacement sign-in published after revoke() cannot be retroactively
    // marked expired by a late notification from this revoked grant.
    const inFlightExpiry = Array.from(this.#expiryNotifications);
    this.#grantGeneration++;
    this.#refreshing = undefined;
    this.#access.invalidateAll();
    this.#subresourceAccess.invalidateAll();
    this.ctx.storage.deleteAlarm();
    this.ctx.storage.deleteAll();
    await this.#drainExpiryNotifications(inFlightExpiry);
  }
}

type GatekeeperUserImplProps = { userObjectId: string };

@validateRpc()
export class GatekeeperUserImpl
  extends WorkerEntrypoint<Env, GatekeeperUserImplProps>
  implements CloudflareGatekeeperUser
{
  #account() {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    return this.ctx.exports.UserAccount.get(id);
  }

  async describe(): Promise<AccountDescription> {
    const account = this.#account();
    const hadRefreshToken = await account.hasRefreshToken();
    // Acquire the token before reading grantedScopes so any scope narrowing applied by a
    // refresh during getAccessToken() is reflected in the returned description.
    const token = await account.getAccessToken().catch(() => null);
    const stored = await account.getStoredIdentityWithGeneration();
    const grantedScopes = await account.getGrantedScopes();
    const fetchedIdentity = token && !stored.fresh ? await fetchIdentity(token) : null;
    const identity = fetchedIdentity
      ? await account.syncStoredIdentity(fetchedIdentity, stored.generation, stored.lookupSeq)
      : stored.identity;
    if (hadRefreshToken && !(await account.hasRefreshToken())) {
      throw new Error("Cloudflare account was revoked while describing.");
    }
    const grantedResourceUrlPatterns = grantedCloudflareResourcePatterns(grantedScopes);
    return {
      displayName: identity?.displayName,
      uniqueName: identity?.email,
      avatar: { url: CLOUDFLARE_LOGO_URL },
      grantedResourceUrlPatterns,
      grantedResourceTypeIds: getGrantedResourceTypeIds(
        { grantedResourceUrlPatterns },
        ALL_CLOUDFLARE_RESOURCES,
      ),
    };
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    const account = this.#account();
    const token = await account.getAccessToken().catch(() => null);
    if (!token) return null;
    const stored = await account.getStoredIdentityWithGeneration();
    const fetchedIdentity = stored.fresh ? null : await fetchIdentity(token);
    const identity = fetchedIdentity
      ? await account.syncStoredIdentity(fetchedIdentity, stored.generation, stored.lookupSeq)
      : stored.identity;
    return identity?.email ?? null;
  }

  async #getLiveGrantedScopes(): Promise<string[] | null> {
    const account = this.#account();
    let token: string | null;
    try {
      token = await account.getAccessToken();
    } catch {
      throw toSafeAuthRefreshError();
    }
    if (!token) {
      return null;
    }
    return await account.getGrantedScopes();
  }

  async #getLiveGrantedResourcePatterns(): Promise<Set<string> | null> {
    const scopes = await this.#getLiveGrantedScopes();
    if (!scopes) {
      return null;
    }
    return new Set(grantedCloudflareResourcePatterns(scopes));
  }

  async #holdsWorkerObservabilityGrant(): Promise<boolean> {
    const grantedPatterns = await this.#getLiveGrantedResourcePatterns();
    if (!grantedPatterns) {
      return false;
    }
    return (
      grantedPatterns.has(ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern) &&
      grantedPatterns.has(WORKER_OBSERVABILITY_RESOURCE.urlPattern)
    );
  }

  async #hasWorkerEditorAccess(): Promise<boolean> {
    const scopes = await this.#getLiveGrantedScopes();
    return scopes ? hasWorkerEditorScopes(scopes) : false;
  }

  async #hasWorkerAdminAccess(): Promise<boolean> {
    const scopes = await this.#getLiveGrantedScopes();
    return scopes ? WORKER_CREATION_SCOPES.every((scope) => scopes.includes(scope)) : false;
  }

  async ensureResources(resourceUrlPatterns: string[]): Promise<{ url?: string }> {
    const account = this.#account();
    resourceUrlPatterns = resourceUrlPatterns.map((p) =>
      isPrivateCloudflareGrant(p) ? p : resourceTypeUrlPattern(ALL_CLOUDFLARE_RESOURCES, p),
    );
    if (resourceUrlPatterns.length === 0) return {};
    let existingScopes = await account.getGrantedScopes();
    let grantedPatterns = new Set(grantedCloudflarePatternsWithPrivateGrants(existingScopes));
    if (resourceUrlPatterns.every((pattern) => grantedPatterns.has(pattern))) {
      // Stored scopes appear to cover the request. Confirm a live access token before reading
      // scopes again so an expired token whose refresh narrows or revokes the grant cannot skip
      // consent and later fail in getGatekeeperClassFor().
      let token: string | null;
      try {
        token = await account.getAccessToken();
      } catch {
        throw toSafeAuthRefreshError();
      }
      existingScopes = await account.getGrantedScopes();
      grantedPatterns = new Set(grantedCloudflarePatternsWithPrivateGrants(existingScopes));
      if (token && resourceUrlPatterns.every((pattern) => grantedPatterns.has(pattern))) {
        return {};
      }
    }

    const missingPatterns = resourceUrlPatterns.filter((pattern) => !grantedPatterns.has(pattern));
    const nextScopes = [...new Set([...existingScopes, ...persistentScopesForResources(missingPatterns)])];
    const initiationNonce = generateNonce();
    await account.prepareReconnect(initiationNonce, nextScopes, resourceUrlPatterns);
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
  }

  async getUsableAccessToken(): Promise<string | null> {
    return this.#account()
      .getAccessToken()
      .catch(() => null);
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    this.ctx.waitUntil(
      this.#account()
        .syncLegacyGrantDescription()
        .catch(() => {}),
    );
    return ALL_CLOUDFLARE_RESOURCES;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    const parsed = parseCloudflareResourceUrl(url);
    const userObjectId = this.ctx.props.userObjectId;
    const account = this.#account();
    const grantedPatterns = await this.#getLiveGrantedResourcePatterns();
    if (!grantedPatterns) {
      throw new Error(
        "Cloudflare access token is unavailable. Reconnect your Cloudflare account and try again.",
      );
    }
    switch (parsed.kind) {
      case "account-observability":
        if (!grantedPatterns.has(ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern)) {
          await account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {});
          throw new Error(
            "This Cloudflare connection lacks Workers Observability Read permission (workers-observability.read). Grant account observability access and try again.",
          );
        }
        return {
          class: this.ctx.exports.CloudflareObservabilityGatekeeper({
            props: { userObjectId, accountId: parsed.accountId },
          }),
          resource: ACCOUNT_OBSERVABILITY_RESOURCE,
        };
      case "worker-observability":
        if (!grantedPatterns.has(ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern)) {
          await account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {});
          throw new Error(
            "This Cloudflare connection lacks Workers Observability Read permission (workers-observability.read). Grant account observability access and try again.",
          );
        }
        if (!grantedPatterns.has(WORKER_OBSERVABILITY_RESOURCE.urlPattern)) {
          await account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {});
          throw new Error(
            "This Cloudflare connection requires Workers Metadata Read permission (workers-scripts.metadata_read) for Worker observability. Grant Worker observability access and try again.",
          );
        }
        return {
          class: this.ctx.exports.CloudflareObservabilityGatekeeper({
            props: { userObjectId, accountId: parsed.accountId, workerName: parsed.workerName },
          }),
          resource: WORKER_OBSERVABILITY_RESOURCE,
        };
      case "worker-script": {
        if (!grantedPatterns.has(WORKER_SCRIPT_RESOURCE.urlPattern)) {
          await account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {});
          throw new Error("This Cloudflare connection lacks Workers Read or Editor permission for Worker scripts. Grant Worker script access and try again.");
        }
        const accountId = parsed.accountId;
        const scriptName = parsed.scriptName;
        const getToken = async (opts?: AccessTokenOptions): Promise<string> => {
          const { token, hasGrant } = await account.getWorkerScriptAccessToken(opts).catch(() => {
            throw new CloudflareAuthUnavailableError("Cloudflare access token is unavailable before request dispatch.");
          });
          if (!token) throw new CloudflareAuthUnavailableError("Cloudflare account is disconnected or missing OAuth credentials. Reconnect Cloudflare to continue.");
          if (!hasGrant) {
            this.ctx.waitUntil(account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {}));
            throw new CloudflareAuthUnavailableError("This Cloudflare connection lacks Workers Read or Editor permission for Worker scripts. Grant Worker script access and try again.");
          }
          return token;
        };
        const client = scopeTo(
          createCloudflareClient(
            getToken,
            {
          slice: WORKER_READ_ONLY_SLICE,
          boundValues: {
            account_id: accountId,
            script_name: scriptName,
            worker_id: scriptName,
          },
            },
            { mode: "read" },
          ),
          {
            "/accounts/{account_id}/workers/workers/{worker_id}": {
              account_id: accountId,
              worker_id: scriptName,
            },
          },
        );
        const workerResp = await client.get("/accounts/{account_id}/workers/workers/{worker_id}");
        const worker = workerResp.data.result;
        const workerId =
          typeof worker?.id === "string" && worker.id.trim().length > 0
            ? worker.id.trim()
            : undefined;
        if (!workerId || (worker?.name !== undefined && worker.name !== scriptName)) {
          throw new Error(
            `Cloudflare Worker "${scriptName}" in account ${accountId} could not be resolved to an immutable Worker ID.`,
          );
        }
        const requestedAccess = parsed.access ?? "read";
        const liveScopes = await account.getGrantedScopes();
        if (requestedAccess === "admin" && !WORKER_CREATION_SCOPES.every((s) => liveScopes.includes(s))) {
          await account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {});
          throw new Error(
            `This Cloudflare connection lacks Workers Admin permission (${WORKER_CREATION_SCOPES.join(", ")}). Grant Workers Admin on your Cloudflare connection and retry.`,
          );
        }
        if (requestedAccess === "edit" && !hasWorkerEditorScopes(liveScopes)) {
          await account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {});
          throw new Error(
            `This Cloudflare connection lacks Workers Editor permission (${WORKER_SCRIPT_SCOPES.join(", ")}). Grant Workers Editor on your Cloudflare connection and retry.`,
          );
        }
        return {
          class: this.ctx.exports.CloudflareWorkerScriptGatekeeper({
            props: { userObjectId, accountId, scriptName, workerId, access: requestedAccess },
          }),
          resource: WORKER_SCRIPT_RESOURCE,
        };
      }
    }
  }

  async startResourceConfigurator(resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(ALL_CLOUDFLARE_RESOURCES, resourceUrlPattern);
    const getToken = (opts?: AccessTokenOptions) =>
      this.#account()
        .getAccessToken(opts)
        .catch(() => {
          throw new CloudflareAuthUnavailableError(
            "Cloudflare access token is unavailable before request dispatch.",
          );
        });
    if (resourceUrlPattern === ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern) {
      return {
        iframeHtml: ACCOUNT_CONFIGURATOR_HTML,
        ui: new RpcStub(new CloudflareAccountConfiguratorUI(getToken)),
      };
    }
    if (resourceUrlPattern === WORKER_OBSERVABILITY_RESOURCE.urlPattern) {
      return {
        iframeHtml: WORKER_CONFIGURATOR_HTML,
        ui: new RpcStub(
          new CloudflareWorkerConfiguratorUI(getToken, () =>
            this.#holdsWorkerObservabilityGrant(),
          ),
        ),
      };
    }
    if (resourceUrlPattern === WORKER_SCRIPT_RESOURCE.urlPattern) {
      return {
        iframeHtml: WORKER_SCRIPT_CONFIGURATOR_HTML,
        ui: new RpcStub(
          new CloudflarePlatformConfiguratorUI(getToken, () => this.#hasWorkerAdminAccess(), () => this.#hasWorkerEditorAccess()),
        ),
      };
    }
    throw new Error(`Unsupported Cloudflare resource configurator type: ${resourceUrlPattern}`);
  }

  async startCreationConfigurator(
    resourceTypeId: string,
    _purpose?: "create" | "save",
  ): Promise<ResourceConfiguratorFrame> {
    const resourceUrlPattern = resourceTypeUrlPattern(ALL_CLOUDFLARE_RESOURCES, resourceTypeId);
    if (resourceUrlPattern !== WORKER_SCRIPT_RESOURCE.urlPattern) {
      throw new Error(`Unsupported Cloudflare creation configurator type: ${resourceTypeId}`);
    }
    const getToken = (opts?: AccessTokenOptions) =>
      this.#account()
        .getAccessToken(opts)
        .catch(() => {
          throw new CloudflareAuthUnavailableError(
            "Cloudflare access token is unavailable before request dispatch.",
          );
        });
    return {
      iframeHtml: WORKER_CREATION_CONFIGURATOR_HTML,
      ui: new RpcStub(
        new CloudflareWorkerCreationConfiguratorUI(getToken, () => this.#hasWorkerAdminAccess()),
      ),
    };
  }

  async revoke(): Promise<void> {
    await this.#account().revoke();
  }

  async reconnect(): Promise<{ url: string }> {
    const initiationNonce = generateNonce();
    const existingScopes = await this.#account().getGrantedScopes();
    const scopes = [
      ...new Set([
        ...BILLING_SCOPES,
        ...existingScopes,
        ...(existingScopes.includes(OBSERVABILITY_SCOPE) ? OBSERVABILITY_SCOPES : []),
      ]),
    ];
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

@validateRpc()
export class CloudflareVerifier
  extends WorkerEntrypoint<Env, GatekeeperUserImplProps>
  implements CloudflareVerifierApi
{
  async getUserObjectId(): Promise<string> {
    return this.ctx.props.userObjectId;
  }

  async hasObservabilityAccess(accountId: string, _workerName?: string): Promise<boolean> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    const [allowed] = await this.ctx.exports.UserAccount.get(id).checkTelemetryAccess([accountId], {
      useCache: false,
      explainMissingScopes: true,
    });
    return allowed ?? false;
  }

  async checkTelemetryAccess(accountIds: string[]): Promise<boolean[]> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    return this.ctx.exports.UserAccount.get(id).checkTelemetryAccess(accountIds);
  }

  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    return this.ctx.exports.UserAccount.get(id).checkSubresourceAccess(subresources);
  }
}

// Admits an observer only if a telemetry read through their own connection succeeds in every
// account the reads reported, as their UserAccount last learned (see checkTelemetryAccess). Each
// ID is parsed before anything is asked, so one this gatekeeper never reports fails the whole call.
const verifyObservabilityAccess = observerAccessVerifier({
  hasCollectionAccess: (
    verifier: Fetcher<CloudflareVerifierApi>,
    subresources: readonly string[],
  ) => verifier.checkTelemetryAccess(subresources.map(parseObservabilitySubresourceId)),
});

type CloudflareObservabilityGatekeeperProps = {
  userObjectId: string;
  accountId: string;
  workerName?: string;
};

@validateRpc()
export class CloudflareObservabilityGatekeeper
  extends DurableObject<Env, CloudflareObservabilityGatekeeperProps>
  implements Gatekeeper<CloudflareObservabilitySession>
{
  #account() {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    return this.ctx.exports.UserAccount.get(id);
  }

  #api(): CloudflareObservabilityApi {
    const account = this.#account();
    return new CloudflareObservabilityApi(
      async (opts) => {
        const { token, grantedPatterns } = await account.getObservabilityAccessToken(opts);
        if (!token) return null;
        // Telemetry reads only hit /workers/observability/*, so an already-authorized legacy
        // Worker binding carrying workers-observability.read keeps working across deploys
        // without requiring a forced step-up to workers-scripts.metadata_read.
        if (!grantedPatterns.includes(ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern)) {
          this.ctx.waitUntil(
            account.syncLegacyGrantDescription({ tokenConfirmed: true }).catch(() => {}),
          );
          throw new CloudflareObservabilityApiError(
            403,
            "This Cloudflare connection lacks Workers Observability Read permission (workers-observability.read). Grant account observability access and try again.",
          );
        }
        return token;
      },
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

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }
  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return [];
  }

  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>,
  ): Promise<CloudflareObservabilitySession> {
    const target = this.ctx.props.workerName
      ? `Worker ${this.ctx.props.workerName}`
      : `Cloudflare account ${this.ctx.props.accountId}`;
    return new CloudflareObservabilitySessionImpl(
      this.#api(),
      approvalQueue.dup(),
      target,
      observabilitySubresourceId(this.ctx.props.accountId),
    );
  }
  /**
   * Account-wide access for collaborators, since Worker-only IAM has no public read-only
   * telemetry authorization endpoint yet. The overseer only hands a verifier back to its own vendor.
   */
  async addObserver(_id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    const verifier = user as unknown as Fetcher<CloudflareVerifierApi>;
    if (
      !(await verifier.hasObservabilityAccess(this.ctx.props.accountId, this.ctx.props.workerName))
    ) {
      throw new Error("This collaborator does not have access to the bound Workers telemetry.");
    }
  }

  /** Strategy B verifies on each admission and retains no observer state to remove. */
  async removeObserver(_id: string): Promise<void> {}
  /**
   * Every read, through an account or a Worker binding alike, reports `account/<accountId>`.
   * Both `addObserver` and `verifyObserverAccess` require account-wide access via
   * `GET /workers/domains` followed by `POST /telemetry/keys`; only verification uses the cache.
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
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
  async rejectAction(_action: number): Promise<void> {
    throw new Error("This resource is read-only.");
  }
  async revertAction(_action: number): Promise<void> {
    throw new Error("This resource is read-only.");
  }
}
