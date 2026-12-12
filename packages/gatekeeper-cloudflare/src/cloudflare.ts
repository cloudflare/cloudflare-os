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
  WORKER_CREATION_SCOPES,
  WORKER_OBSERVABILITY_RESOURCE,
  WORKER_SCRIPT_RESOURCE,
  accountObservabilityUrl,
  assertCreatableWorkerScriptName,
  grantedCloudflarePatternsWithPrivateGrants,
  grantedCloudflareResourcePatterns,
  grantedObservabilityResourcePatterns,
  isPrivateCloudflareGrant,
  isWorkerScriptSubresourceId,
  workerObservabilityUrl,
  parseCloudflareResourceUrl,
  observabilitySubresourceId,
  parseObservabilitySubresourceId,
} from "./resources.js";
import { CloudflareObservabilityApi, deniesAccess } from "./observability-api.js";
import { CloudflareObservabilityApiError } from "./observability-parse.js";
import { createCloudflareClient, scopeTo } from "./cloudflare-client.js";
import { parseCloudflareProbeTarget, probeCloudflareSubresourceAccess } from "./platform-api.js";
import { CloudflareObservabilitySessionImpl } from "./observability-session.js";
import { CF_SLICES } from "./metadata/generated/cf-catalog.js";
import {
  CloudflareAccountConfiguratorUI,
  CloudflarePlatformConfiguratorUI,
  CloudflareWorkerCreationConfiguratorUI,
  CloudflareWorkerConfiguratorUI,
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

type NonceExtra = {
  /**
   * Set when this flow reconnects an existing account, so its grant is staged rather than made
   * live. The mode travels with the flow instead of living on the account: committing one
   * reconnect while another is in flight must not change how that other flow lands.
   */
  reconnect?: boolean;
  verifier?: string;
  scopes?: string[];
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
};

class CloudflareIdentityMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudflareIdentityMismatchError";
  }
}

class TelemetryProbeTokenRotatedError extends Error {
  constructor() {
    super("Cloudflare telemetry probe rotated its access token.");
    this.name = "TelemetryProbeTokenRotatedError";
  }
}

// How long an observer's account reuses its answer about reading an account's telemetry, counted
// from when it asked Cloudflare. Cloudflare doesn't say when access changes: a revoked role is
// noticed only once the answer that allowed it expires, while a denial is kept briefly so that a
// new grant is noticed soon.
const TELEMETRY_ACCESS_ALLOWED_TTL_MS = 15 * 60_000;
const TELEMETRY_ACCESS_DENIED_TTL_MS = 15_000;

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
              await stub.consumeOAuthNonce(resolved.state.oauthNonce);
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
        throw err;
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
      tagline: "Sign in, use AI Gateway, Workers Observability & Workers Deploy",
      description:
          "Sign in with your Cloudflare account and use your own Cloudflare AI Gateway credits for " +
          "usage beyond the free tier. You can also connect Workers Observability to inspect logs, " +
          "invocations, traces, and aggregate metrics, and Workers Deploy to manage and deploy Cloudflare Workers.",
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
    await this.ctx.exports.UserAccount.get(userObjectId).setCallback(
      callback,
      initiationNonce,
      scopes,
      authOnly,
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
  // Bumped by every grant write. It keys and fences refreshes, so a replaced grant is detected even
  // when the new grant reuses the refresh token.
  #grantGeneration = 0;
  // This account's answers about reading accounts' telemetry (see checkTelemetryAccess). Partitioned
  // by a per-grant random authority stored in KV (#writeGrant) so an in-flight probe from a revoked
  // grant cannot populate a replacement grant's cache even after deleteAll() resets cache generation.
  readonly #access = new KvTtlCache(
    this.ctx.storage.kv,
    () =>
      this.hasRefreshToken()
        ? (this.ctx.storage.kv.get<string>("grantAuthority") ?? "legacy")
        : undefined,
    { name: "access" },
  );
  readonly #subresourceAccess = new KvTtlCache(
    this.ctx.storage.kv,
    () =>
      this.hasRefreshToken()
        ? (this.ctx.storage.kv.get<string>("grantAuthority") ?? "legacy")
        : undefined,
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
    });
  }

  async prepareReconnect(initiationNonce: string, scopes: string[]) {
    putInitiation<NonceExtra>(this.ctx.storage.kv, initiationNonce, Date.now(), {
      reconnect: true,
      scopes,
    });
  }

  async getGrantedScopes(): Promise<string[]> {
    // Accounts connected before resource grants existed had exactly the billing scopes.
    return this.ctx.storage.kv.get<string[]>("grantedScopes") ?? [...BILLING_SCOPES];
  }

  async getAuthorityId(): Promise<string> {
    if (!this.hasRefreshToken()) {
      throw new Error(
        "Cloudflare account is disconnected or missing OAuth credentials. Reconnect Cloudflare to continue.",
      );
    }
    const stored = this.ctx.storage.kv.get<CloudflareIdentity>("identity");
    return stored ? `cf-user:${stored.id}` : `account-do:${this.ctx.id.toString()}`;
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
        ...(redirectUri ? { redirectUri } : {}),
      },
    );
    if (oauthNonce === null) return null;
    return { oauthNonce, challenge, scopes };
  }

  /** Ends an in-flight OAuth attempt when the provider returned an OAuth refusal (`?error=...`). */
  async consumeOAuthNonce(oauthNonce: string): Promise<boolean> {
    return claimOAuth(this.ctx.storage.kv, oauthNonce, Date.now()) !== null;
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
      throw new Error("Took too long to complete the authorization. Please try again.");
    }

    const tokens = await exchangeCode(
      this.#config(stored.redirectUri),
      code,
      stored.verifier,
    ).catch((cause: unknown) => {
      throw new Error("Cloudflare OAuth exchange failed.", { cause });
    });
    if (!tokens.refreshToken) {
      throw new Error("Cloudflare OAuth exchange returned no refresh token.");
    }

    const identity = await fetchIdentity(tokens.accessToken);
    if (!identity) {
      throw new Error(
        "Could not verify which Cloudflare user authorized this connection. Please try again.",
      );
    }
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
      } catch (cause) {
        throw new Error(
          "Could not verify the existing Cloudflare connection identity. Please try again.",
          { cause },
        );
      }
      if (existingToken) {
        let legacyGrantRevoked = false;
        const legacyTokenProvider = async (options?: AccessTokenOptions): Promise<string> => {
          const token = options?.forceRefresh ? await this.getAccessToken(options) : existingToken;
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
            (await fetchIdentity(legacyTokenProvider, { failClosedOnTransientError: true })) ??
            undefined;
        } catch (cause) {
          if (legacyGrantRevoked) {
            pinned = undefined;
          } else {
            throw new Error(
              "Could not verify the existing Cloudflare connection identity. Please try again.",
              { cause },
            );
          }
        }
        if (this.#grantGeneration !== legacyGeneration) {
          throw new Error(
            "Cloudflare credentials changed while verifying the existing connection. Please try again.",
          );
        }
        if (pinned) {
          this.ctx.storage.kv.put<CloudflareIdentity>("identity", pinned);
        }
      }
    }
    if (pinned && pinned.id !== identity.id) {
      throw new CloudflareIdentityMismatchError(
        "This connection is pinned to a different Cloudflare account. Sign in with the original Cloudflare account and reconnect, or add the other Cloudflare account separately.",
      );
    }

    // An omitted `scope` means the grant is exactly what this flow requested (RFC 6749 §5.1), so
    // record the request, never the full capability set: a billing-only flow must not advertise an
    // observability grant, or `ensureResources` would short-circuit into a binding that 403s with no
    // way to fix it. A missing request fails closed to billing, as in `beginOAuthFlow`.
    const grant: StoredGrant = {
      refreshToken: tokens.refreshToken,
      accessToken: { token: tokens.accessToken, expires: tokens.expiresAt ?? 0 },
      grantedScopes: tokens.scopes ?? requestedScopes,
      identity,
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
        this.ctx.storage.kv.delete("identity");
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

  /** Makes the grant staged under `stageId` live; see GatekeeperUser.commitReconnect. */
  async commitReconnect(stageId: string): Promise<void> {
    const grant = commitStagedCredentials<StoredGrant>(this.ctx.storage.kv, Date.now(), stageId);
    if (!grant) throw new Error("No reconnect is awaiting confirmation. Please try again.");
    const pinned = this.ctx.storage.kv.get<CloudflareIdentity>("identity");
    if (pinned && grant.identity && pinned.id !== grant.identity.id) {
      throw new CloudflareIdentityMismatchError(
        `This connection is pinned to ${pinned.email} (${pinned.id}), but the staged reconnect belonged to ${grant.identity.email} (${grant.identity.id}).`,
      );
    }
    this.#writeGrant(grant);
  }

  #writeGrant(grant: StoredGrant) {
    this.#grantGeneration++;
    this.ctx.storage.kv.put<string>("grantAuthority", generateNonce());
    this.ctx.storage.kv.put<string>("refreshToken", grant.refreshToken);
    this.ctx.storage.kv.put<StoredAccessToken>("accessToken", grant.accessToken);
    this.ctx.storage.kv.put<string[]>("grantedScopes", grant.grantedScopes);
    if (grant.identity) {
      this.ctx.storage.kv.put<CloudflareIdentity>("identity", grant.identity);
    }
    this.ctx.storage.kv.delete("credentialsExpiryPending");
    clearCredentialExpiryLatch(this.ctx.storage.kv);
    this.#access.invalidateAll();
    this.#subresourceAccess.invalidateAll();
  }

  hasRefreshToken() {
    return this.ctx.storage.kv.get<string>("refreshToken") !== undefined;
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
  async checkTelemetryAccess(
    accountIds: string[],
    options?: { useCache?: boolean },
  ): Promise<boolean[]> {
    const useCache = options?.useCache ?? true;
    const generation = this.#grantGeneration;
    const assertSameGrant = () => {
      if (this.#grantGeneration !== generation) {
        throw new Error(
          "This Cloudflare connection was reconnected while its access was being checked.",
        );
      }
    };
    const token = await this.getAccessToken({ forceRefresh: false });
    // Read after the token, since a refresh records the scopes it returned, which may have narrowed.
    const scopes = await this.getGrantedScopes();
    assertSameGrant();
    if (
      !token ||
      !grantedObservabilityResourcePatterns(scopes).includes(
        ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern,
      )
    ) {
      return accountIds.map(() => false);
    }
    const allowed: boolean[] = [];
    // Asked one at a time, so a long list doesn't trip Cloudflare's per-user rate limit.
    for (const accountId of accountIds) {
      const probe = () => this.#probeAccountTelemetryAccess(accountId, generation);
      // The canonical subresource key also excludes older, keys-only verdicts.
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
   * Run both account-level telemetry probes (`/queries` and `/telemetry/keys`) against the same
   * access token and scope snapshot. If a 401 refresh rotates the token mid-probe, recheck scopes
   * and restart the full probe under the refreshed token rather than combining an older `/queries`
   * result with a newer `/telemetry/keys` result.
   */
  async #probeAccountTelemetryAccess(accountId: string, generation: number): Promise<boolean> {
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
      const current = await this.getAccessToken({ forceRefresh: false });
      assertSameGrant();
      const scopes = await this.getGrantedScopes();
      assertSameGrant();
      if (
        !current ||
        !grantedObservabilityResourcePatterns(scopes).includes(
          ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern,
        )
      ) {
        return false;
      }
      let rotated = false;
      let nextToken: string | null = null;
      const pinnedToken = async (options?: AccessTokenOptions): Promise<string | null> => {
        assertSameGrant();
        if (options?.forceRefresh) {
          if (!hasRefreshed) {
            const refreshed = await this.getAccessToken(options);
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
        // The overseer logs whatever a verifier throws, and Cloudflare's own error text is not ours to put there, so only the status crosses the boundary.
        // RPC carries the message and not the cause, so the cause stays local.
        if (error instanceof CloudflareObservabilityApiError && error.fromProvider) {
          throw new Error(`Cloudflare could not confirm telemetry access (HTTP ${error.status}).`, {
            cause: error,
          });
        }
        throw error;
      }
      assertSameGrant();
      const postScopes = await this.getGrantedScopes();
      assertSameGrant();
      if (
        !grantedObservabilityResourcePatterns(postScopes).includes(
          ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern,
        )
      ) {
        return false;
      }
      const postToken = await this.getAccessToken({ forceRefresh: false });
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
  async #holdsWorkerScriptGrant(): Promise<boolean> {
    return grantedCloudflareResourcePatterns(await this.getGrantedScopes()).includes(
      WORKER_SCRIPT_RESOURCE.urlPattern,
    );
  }

  /**
   * Check Worker script subresource access (canonical `account/<accountId>/worker/<scriptName>`),
   * caching allowed answers for 15m and denials for 15s under the current grant's authority.
   * Throws on indeterminate errors or mid-check reconnect.
   */
  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    const generation = this.#grantGeneration;
    const token = await this.getAccessToken({ forceRefresh: false });
    if (this.#grantGeneration !== generation) {
      throw new Error(
        "This Cloudflare connection was reconnected while its access was being checked.",
      );
    }
    if (!token) {
      return subresources.map(() => false);
    }
    const allowed: boolean[] = [];
    for (const sub of subresources) {
      const target = parseCloudflareProbeTarget(sub);
      const requiresWorkerScriptGrant =
        isWorkerScriptSubresourceId(sub) ||
        target?.kind === "worker" ||
        target?.kind === "worker-content";
      // The probe below reads only Worker metadata, which a metadata-only or
      // observability-only grant can also do. A Worker script session shows
      // source in its approval cards, so an observer needs the grant that
      // would let them open the same session themselves.
      if (requiresWorkerScriptGrant && !(await this.#holdsWorkerScriptGrant())) {
        if (this.#grantGeneration !== generation) {
          throw new Error(
            "This Cloudflare connection was reconnected while its access was being checked.",
          );
        }
        allowed.push(false);
        continue;
      }
      const cached = await this.#subresourceAccess.cached(
        sub,
        (granted) => (granted ? TELEMETRY_ACCESS_ALLOWED_TTL_MS : TELEMETRY_ACCESS_DENIED_TTL_MS),
        () => this.#probeSubresourceAccess(sub, generation, requiresWorkerScriptGrant),
      );
      if (this.#grantGeneration !== generation) {
        throw new Error(
          "This Cloudflare connection was reconnected while its access was being checked.",
        );
      }
      allowed.push(cached);
    }
    return allowed;
  }

  async #probeSubresourceAccess(
    sub: string,
    generation: number,
    requiresWorkerScriptGrant: boolean,
  ): Promise<boolean> {
    const assertSameGrant = () => {
      if (this.#grantGeneration !== generation) {
        throw new Error(
          "This Cloudflare connection was reconnected while its access was being checked.",
        );
      }
    };
    for (let probeAttempt = 0; probeAttempt < 2; probeAttempt++) {
      const current = await this.getAccessToken({ forceRefresh: false });
      assertSameGrant();
      if (!current) return false;
      if (requiresWorkerScriptGrant && !(await this.#holdsWorkerScriptGrant())) {
        assertSameGrant();
        return false;
      }
      assertSameGrant();
      let rotated = false;
      let nextToken: string | null = null;
      let refreshError: unknown;
      const pinnedToken = async (opts?: AccessTokenOptions): Promise<string | null> => {
        assertSameGrant();
        if (!opts?.forceRefresh) return current;
        try {
          const refreshed = await this.getAccessToken(opts);
          assertSameGrant();
          rotated = true;
          nextToken = refreshed;
        } catch (err) {
          refreshError = err;
          throw err;
        }
        // Returning null aborts the in-flight probe cleanly so we restart the scope check and probe
        // together under the refreshed token instead of mixing pre-refresh scopes with a post-refresh token.
        return null;
      };
      let allowed: boolean;
      try {
        allowed = await probeCloudflareSubresourceAccess(
          probeAttempt === 0 ? pinnedToken : current,
          sub,
        );
      } catch (err) {
        assertSameGrant();
        if (refreshError !== undefined) throw refreshError;
        throw err;
      }
      assertSameGrant();
      if (refreshError !== undefined) throw refreshError;
      if (rotated) {
        if (!nextToken) return false;
        continue;
      }
      if (!allowed) return false;
      if (requiresWorkerScriptGrant && !(await this.#holdsWorkerScriptGrant())) {
        assertSameGrant();
        return false;
      }
      assertSameGrant();
      const postToken = await this.getAccessToken({ forceRefresh: false });
      assertSameGrant();
      if (!postToken) return false;
      if (postToken !== current) {
        continue;
      }
      return true;
    }
    throw new Error("Cloudflare credentials changed while checking subresource access.");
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
        const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
        await notifyCredentialsExpiredOnce(this.ctx.storage.kv, callback, VENDOR_ID);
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
        token: this.#refresh(refreshToken, generation, () => created.ignoreCachedFallback).finally(
          () => {
            if (this.#refreshing === created) this.#refreshing = undefined;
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
          error,
        });
        this.ctx.storage.kv.delete("refreshToken");
        this.ctx.storage.kv.delete("accessToken");
        this.ctx.storage.kv.put<boolean>("credentialsExpiryPending", true);
        this.#access.invalidateAll();
        this.#subresourceAccess.invalidateAll();
        const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
        await notifyCredentialsExpiredOnce(this.ctx.storage.kv, callback, VENDOR_ID);
        // A reconnect may have installed a fresh grant while credentialsExpired() was in flight.
        if (this.#grantGeneration !== generation) {
          return this.#currentTokenAfterFence(generation);
        }
        return null;
      }
      logger.warn("access token refresh failed", { event: "credentials.refresh.failed", error });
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
      }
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
      this.#grantGeneration++;
      this.#refreshing = undefined;
      this.ctx.storage.deleteAll();
    }
  }

  async revoke(): Promise<void> {
    this.#grantGeneration++;
    this.#refreshing = undefined;
    this.ctx.storage.deleteAlarm();
    this.ctx.storage.deleteAll();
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
    // Both reads start before either is awaited, and settle together so a failure in one cannot
    // abandon the other as an unhandled rejection.
    const [token, grantedScopes] = await Promise.all([
      account.getAccessToken().catch(() => null),
      account.getGrantedScopes(),
    ]);
    const identity = token ? await fetchIdentity(token) : null;
    const grantedResourceUrlPatterns = grantedCloudflareResourcePatterns(grantedScopes);
    return {
      displayName: identity?.displayName,
      uniqueName: identity?.email,
      avatar: { url: CLOUDFLARE_LOGO_URL },
      grantedResourceUrlPatterns,
      grantedResourceTypeIds: getGrantedResourceTypeIds({ grantedResourceUrlPatterns }, ALL_CLOUDFLARE_RESOURCES),
    };
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    const token = await this.#account().getAccessToken();
    if (!token) return null;
    const identity = await fetchIdentity(token);
    return identity?.email ?? null;
  }

  async ensureResources(resourceUrlPatterns: string[]): Promise<{ url?: string }> {
    const account = this.#account();
    const supported = await this.getSupportedResources();
    resourceUrlPatterns = resourceUrlPatterns.map((p) =>
      isPrivateCloudflareGrant(p) ? p : resourceTypeUrlPattern(supported, p),
    );
    const existingScopes = await account.getGrantedScopes();
    const grantedPatterns = new Set(grantedCloudflarePatternsWithPrivateGrants(existingScopes));
    if (resourceUrlPatterns.every((pattern) => grantedPatterns.has(pattern))) return {};

    const union = [...new Set([...grantedPatterns, ...resourceUrlPatterns])];
    const nextScopes = [...new Set([...existingScopes, ...persistentScopesForResources(union)])];
    const initiationNonce = generateNonce();
    await account.prepareReconnect(initiationNonce, nextScopes);
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
  }

  async getUsableAccessToken(): Promise<string | null> {
    return this.#account()
      .getAccessToken()
      .catch(() => null);
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return ALL_CLOUDFLARE_RESOURCES;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    const parsed = parseCloudflareResourceUrl(url);
    const userObjectId = this.ctx.props.userObjectId;
    switch (parsed.kind) {
      case "account-observability":
        return {
          class: this.ctx.exports.CloudflareObservabilityGatekeeper({
            props: { userObjectId, accountId: parsed.accountId },
          }),
          resource: ACCOUNT_OBSERVABILITY_RESOURCE,
        };
      case "worker-observability":
        return {
          class: this.ctx.exports.CloudflareObservabilityGatekeeper({
            props: { userObjectId, accountId: parsed.accountId, workerName: parsed.workerName },
          }),
          resource: WORKER_OBSERVABILITY_RESOURCE,
        };
      case "worker-script": {
        const accountId = parsed.accountId;
        const scriptName = parsed.scriptName;
        const getToken = async (opts?: AccessTokenOptions): Promise<string> => {
          const token = await this.#account().getAccessToken(opts);
          if (!token) {
            throw new CloudflareAuthUnavailableError(
              "Cloudflare account is disconnected or missing OAuth credentials. Reconnect Cloudflare to continue.",
            );
          }
          return token;
        };
        const client = scopeTo(
          createCloudflareClient(
            getToken,
            {
              slice: CF_SLICES["worker-script"],
              boundValues: { account_id: accountId, worker_id: scriptName },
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
        return {
          class: this.ctx.exports.CloudflareWorkerScriptGatekeeper({
            props: {
              userObjectId,
              accountId,
              scriptName,
              workerId,
            },
          }),
          resource: WORKER_SCRIPT_RESOURCE,
        };
      }
    }
  }

  async #hasWorkerAdminAccess(): Promise<boolean> {
    const scopes = await this.#account().getGrantedScopes();
    return WORKER_CREATION_SCOPES.every((scope) => scopes.includes(scope));
  }

   async startResourceConfigurator(resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
     resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
     const getToken = (opts?: AccessTokenOptions) => this.#account().getAccessToken(opts);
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
     if (resourceUrlPattern === WORKER_SCRIPT_RESOURCE.urlPattern) {
       return {
         iframeHtml: WORKER_SCRIPT_CONFIGURATOR_HTML,
         ui: new RpcStub(
           new CloudflarePlatformConfiguratorUI(getToken, () => this.#hasWorkerAdminAccess()),
         ),
       };
     }
     throw new Error(`Unsupported Cloudflare resource configurator type: ${resourceUrlPattern}`);
   }

   async startCreationConfigurator(
     resourceTypeId: string,
     _purpose?: "create" | "save",
   ): Promise<ResourceConfiguratorFrame> {
     const resourceUrlPattern = resourceTypeUrlPattern(
       await this.getSupportedResources(),
       resourceTypeId,
     );
     if (resourceUrlPattern !== WORKER_SCRIPT_RESOURCE.urlPattern) {
       throw new Error(`Unsupported Cloudflare creation configurator type: ${resourceTypeId}`);
     }
     const getToken = (opts?: AccessTokenOptions) => this.#account().getAccessToken(opts);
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
    const grantedPatterns = grantedCloudflarePatternsWithPrivateGrants(existingScopes);
    const scopes = [
      ...new Set([...existingScopes, ...persistentScopesForResources(grantedPatterns)]),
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
    });
    return allowed ?? false;
  }

  async checkTelemetryAccess(accountIds: string[]): Promise<boolean[]> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    return this.ctx.exports.UserAccount.get(id).checkTelemetryAccess(accountIds);
  }

  async canAccessSubresources(subresources: string[]): Promise<boolean[]> {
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
      (opts) => account.getAccessToken(opts),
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
   * `/queries?perPage=5` followed by `/telemetry/keys`; only verification uses the cache.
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
