// The GitLab gatekeeper's main module: the HTTP entrypoint (connect URL and OAuth callback), the
// vendor and per-account entrypoints, the account Durable Object that holds the OAuth grant, and
// the observer verifier. The per-binding gatekeeper Durable Object and its sessions live in
// gitlab-gatekeeper.ts and are re-exported here so wrangler finds every class on the main module.
//
// A mirror of gatekeeper-github (see plans/gitlab-gatekeeper.md). What differs is instance
// configuration (any GitLab, optionally behind Cloudflare Access) and credentials: GitLab access
// tokens expire and refresh tokens rotate, so `UserAccount` keeps its grant in the kit's
// `CredentialCoordinator`, which redeems a refresh token once and persists the rotated pair
// before serving either.

import { DurableObject, RpcStub, WorkerEntrypoint } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import {
  type AccountDescription,
  type ConnectHandoff,
  type Gatekeeper,
  type GatekeeperConnectCallback,
  type GatekeeperConnectOptions,
  type GatekeeperUser,
  type GatekeeperUserVerifier,
  type GatekeeperVendor as GatekeeperVendorIface,
  type ResourceConfiguratorFrame,
  type SupportedResource,
  type VendorDescription,
  workerVersionTag,
  resourceTypeUrlPattern,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  connectHandoffPageHtml, errorPageHtml, htmlResponse, INVALID_LINK_HTML,
} from "@gadgets/gatekeeper-kit/connect-pages";
import {
  advanceToOAuth, claimOAuth, isCurrentConnectAttempt, putInitiation,
} from "@gadgets/gatekeeper-kit/connect-handshake";
import { CONNECT_TIMEOUT_MS, NONCE_BYTES, generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  CredentialCoordinator,
  CredentialsExpiredError,
  isConnectionSuperseded,
  isCredentialsExpired,
  scopeAuthority,
  type RejectionVerdict,
} from "@gadgets/gatekeeper-kit/credentials";
import { notifyCredentialsExpiredOnce } from "@gadgets/gatekeeper-kit/credential-expiry";
import { CacheAuthorityChangedError, KvTtlCache } from "@gadgets/gatekeeper-kit/cache";
import { commitStagedCredentials, stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import { createPkce } from "@gadgets/gatekeeper-kit/oauth-client";
import { PreviewOAuth, PreviewOAuthConfigurationError } from "@gadgets/gatekeeper-kit/preview-oauth";
import { mapLimit } from "@gadgets/gatekeeper-kit/observers";
import {
  buildAuthorizeUrl,
  exchangeAuthCode,
  refreshAccessToken,
  revokeToken,
  GitLabApiError,
  type GitLabOAuthGrant,
} from "./gitlab-api";
import {
  AUTH_SCOPES,
  OAUTH_SCOPES,
  VENDOR_ID,
  getBasePath,
  getBaseUrl,
  getRedirectUri,
  canReadJobLog,
  canReadJobTestReport,
  canReadProjectFeature,
  canReadProjectItem,
  canSeeProject,
  gitlabInstance,
  instanceUrl,
  oauthApp,
  supportedResources,
  withAccountApi,
  type AccountCredentials,
  type JobDataAccess,
  type Env,
  type GitLabApiRunner,
  type GitLabGatekeeperImplProps,
} from "./gitlab-env";
import { parseResourceUrl } from "./gitlab-normalize";
import { featureSubresourceId, parseProjectSubresource, projectSubresourceId } from "./project-subresources";
import {
  GitLabIssueConfiguratorUI,
  GitLabMergeRequestConfiguratorUI,
  GitLabProjectConfiguratorUI,
} from "./gitlab-configurators";
import GITLAB_LOGO_SVG from "./gitlab-logo.svg";
import TYPES_CODE from "./types.txt";
import GITLAB_ISSUE_CONFIGURATOR_HTML from "./generated/gitlab-issue-configurator-ui.txt";
import GITLAB_MERGE_REQUEST_CONFIGURATOR_HTML from "./generated/gitlab-merge-request-configurator-ui.txt";
import GITLAB_PROJECT_CONFIGURATOR_HTML from "./generated/gitlab-project-configurator-ui.txt";
import { obsContext } from "./observability";

export { GitLabGatekeeperImpl } from "./gitlab-gatekeeper";
export { GitLabIssueImpl, GitLabMergeRequestImpl, GitLabProjectSessionImpl } from "./gitlab-sessions";

const logger = obsContext.createLogger({ component: "gatekeeper.gitlab", vendorId: VENDOR_ID });

const GITLAB_LOGO_URL = `data:image/svg+xml,${encodeURIComponent(GITLAB_LOGO_SVG)}`;

/** Auth-only sign-in grants self-destruct shortly after the email is read. */
const EPHEMERAL_GRANT_LIFETIME_MS = 2 * 60 * 1000;

/**
 * What a connect attempt carries from the authorize redirect to the callback, with the kit's
 * OAuth-stage nonce (`advanceToOAuth`).
 */
type ConnectAttempt = {
  codeVerifier: string;
  /**
   * The `redirect_uri` the authorize request carried, which the code exchange must repeat
   * exactly. Usually this Worker's own callback; on a Worker Preview it is the stable Worker's,
   * which relays the callback here (`PreviewOAuth`).
   */
  redirectUri: string;
  /** The connection generation the attempt began under; a disconnect or reconnect since wins. */
  startedUnder: string;
  /**
   * Set when the link was minted to connect a new account, whose grant goes live. Absent -- a
   * reconnect's link, or one minted before this was recorded -- stages the grant: the safe way for a
   * bearer link to land on an account that may already be connected. Fixed when the link is minted,
   * so committing one reconnect while another is in flight does not change how that other lands.
   */
  firstConnect?: true;
};

const NOT_CONFIGURED_HTML = errorPageHtml(
  "GitLab gatekeeper not configured",
  "Please configure a GitLab OAuth application ID and secret for this gatekeeper.");

/**
 * The OAuth callback policy for this Worker: direct in production, a relay through the stable
 * Worker on a Worker Preview. A misconfiguration (half the preview variables set) is a 503 with
 * the kit's display-safe message rather than an authorize request GitLab would refuse anyway.
 */
function previewOAuthFor(env: Env): PreviewOAuth | Response {
  try {
    return new PreviewOAuth({ callbackUri: getRedirectUri(env), env });
  } catch (error) {
    return new Response(
      error instanceof Error ? error.message : "GitLab OAuth callback is not configured.",
      { status: 503 });
  }
}

/** The account a connect link or callback state names; null when the id is not one of ours. */
function accountFor(ctx: ExecutionContext, doId: string): DurableObjectStub<UserAccount> | null {
  try {
    return ctx.exports.UserAccount.get(ctx.exports.UserAccount.idFromString(doId));
  } catch {
    return null;
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(req.url);
    const basePath = getBasePath(env);
    if (!url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath) {
      throw new Error(`Request path ${url.pathname} does not match BASE_URL path ${basePath}`);
    }

    const relPath = url.pathname.slice(basePath.length);
    const path = relPath.slice(1).split("/");

    if (path.length === 2 && path[0].length === 64 && path[1].length === NONCE_BYTES * 2) {
      if (!env.CLIENT_ID || !env.CLIENT_SECRET) {
        return htmlResponse(NOT_CONFIGURED_HTML);
      }

      const doId = path[0];
      const initiationNonce = path[1];
      const previewOAuth = previewOAuthFor(env);
      if (previewOAuth instanceof Response) return previewOAuth;
      const begun = await accountFor(ctx, doId)?.beginOAuthFlow(initiationNonce, previewOAuth.redirectUri);
      if (!begun) {
        return htmlResponse(INVALID_LINK_HTML);
      }

      // The authorize page is on the browser-facing instance: the user's own session must reach it.
      return Response.redirect(buildAuthorizeUrl(instanceUrl(env), {
        clientId: env.CLIENT_ID,
        redirectUri: previewOAuth.redirectUri,
        scopes: begun.scopes,
        state: await previewOAuth.createAuthorizationState({ userObjectId: doId, oauthNonce: begun.oauthNonce }),
        codeChallenge: begun.codeChallenge,
      }), 302);
    }

    if (relPath === "/oauth") {
      // The kit decides whose callback this is: a preview's, arriving at the stable Worker, is
      // relayed there with GitLab's parameters (an `error` included) and the state untouched.
      const previewOAuth = previewOAuthFor(env);
      if (previewOAuth instanceof Response) return previewOAuth;
      let doId: string;
      let oauthNonce: string;
      try {
        const result = await previewOAuth.handleCallback(url);
        if (result.kind === "relay") return result.response;
        ({ userObjectId: doId, oauthNonce } = result.state);
      } catch (error) {
        if (error instanceof PreviewOAuthConfigurationError) {
          return new Response(error.message, { status: 500 });
        }
        return new Response("Error: malformed state", { status: 400 });
      }

      const stub = accountFor(ctx, doId);
      if (stub === null) return new Response("Error: malformed state", { status: 400 });

      if (url.searchParams.get("error")) {
        // The refusal ends the attempt: its nonce is consumed so a replayed callback cannot resume it.
        if (!await stub.consumeOAuthNonce(oauthNonce)) return htmlResponse(INVALID_LINK_HTML);
        return htmlResponse(errorPageHtml(
          "GitLab authorization failed", "Please restart the connection flow from Cloudflare OS."), 400);
      }
      const code = url.searchParams.get("code");
      if (!code) return new Response("Error: no 'code' provided", { status: 400 });

      const handoff = await stub.acceptAuthCode(code, oauthNonce);
      if (!handoff) {
        return htmlResponse(INVALID_LINK_HTML);
      }

      return htmlResponse(connectHandoffPageHtml(handoff));
    }

    return new Response("Not Found", { status: 404 });
  },
};

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "GitLab",
      url: instanceUrl(this.env),
      logo: { url: GITLAB_LOGO_URL },
      color: "#fff0e8",
      tagline: "Triage issues, review merge requests, and push to projects",
      description:
          "Connect your GitLab account so Cloudflare OS can read and update issues, merge requests, " +
          "and reviews, and pull from and push to the projects you choose.",
      providesAuth: true,
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  async connectAccount(callback: Fetcher<GatekeeperConnectCallback>,
                       options?: GatekeeperConnectOptions): Promise<{ url: string }> {
    // `options.resourceUrlPatterns` limits a connection to its *grantable* resource types; none
    // of this gatekeeper's are (one indivisible scope set covers every resource), so it has
    // nothing to limit and is not consulted -- as in gatekeeper-github.
    const userObjectId = this.ctx.exports.UserAccount.newUniqueId();
    const initiationNonce = generateNonce();
    const authOnly = options?.scopes === "auth";
    const scopes = authOnly ? AUTH_SCOPES : OAUTH_SCOPES;
    await this.ctx.exports.UserAccount.get(userObjectId)
        .setCallback(callback, initiationNonce, scopes, authOnly);

    return {
      url: `${getBaseUrl(this.env)}/${userObjectId.toString()}/${initiationNonce}`,
    };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return supportedResources(this.env).all;
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }
}

/** The live grant: the token pair and its granted scopes (from the token response, or the requested scopes when omitted). */
type GitLabGrant = GitLabOAuthGrant & { scopes: string[] };

/** A reconnect's grant, staged until the Workshop confirms it, and the connection it replaces. */
type ReconnectStage = { grant: GitLabGrant; startedUnder: string };

/** The GitLab user behind a connection, kept against the generation it was read under. */
type StoredUser = { id: number; generation: string };

// How long an account reuses an answer about its access to a project or an item in it, counted from
// when it started asking GitLab. GitLab doesn't say when access changes: a revoked membership, a
// project made private or a feature restricted is noticed only once the answer that allowed it
// expires, while a denial is kept briefly so that new access is noticed soon.
const PROJECT_ACCESS_ALLOWED_TTL_MS = 15 * 60_000;
const PROJECT_ACCESS_DENIED_TTL_MS = 15_000;
const projectAccessTtl = (allowed: boolean) => allowed ? PROJECT_ACCESS_ALLOWED_TTL_MS : PROJECT_ACCESS_DENIED_TTL_MS;
/** How many items one access check asks GitLab about at once. */
const ITEM_CHECK_CONCURRENCY = 6;

/**
 * Stands in for the identity of a token the account no longer serves, so the coordinator's
 * moved-past gate adjudicates it. Never equal to a real identity, which is a hex nonce.
 */
const REPLACED_TOKEN_IDENTITY = "replaced-token";

export class UserAccount extends DurableObject<Env> implements AccountCredentials {
  readonly #creds = new CredentialCoordinator<GitLabGrant>(this.ctx.storage.kv, {
    expiresAt: grant => grant.expiresAt,
    authority: grant => scopeAuthority(grant.scopes),
    onAuthorityChange: () => this.#access.invalidateAll(),
    // The layout before the kit, which the deployed internal stub wrote too, minus `scopes`.
    legacyKeys: ["accessToken", "accessTokenExpiresAt", "refreshToken", "scopes"],
    upgrade: kv => {
      const accessToken = kv.get<string>("accessToken");
      const refreshToken = kv.get<string>("refreshToken");
      if (!accessToken || !refreshToken) return undefined;
      return {
        accessToken,
        refreshToken,
        // No recorded expiry: refreshed on first use.
        expiresAt: kv.get<number>("accessTokenExpiresAt") ?? 0,
        // The stub never recorded scopes. Its `read_api` token still serves reads, and reads as no
        // scopes so `ensureResources` offers the reconnect that widens it.
        scopes: kv.get<string[]>("scopes") ?? [],
      };
    },
    // A mint a disconnect overtook is revoked: the disconnect revoked only the pair it found, which
    // the refresh had already rotated out, and nothing survives it for the revocation to harm. One
    // a reconnect overtook, or a death recorded meanwhile, is dropped unrevoked: GitLab does not
    // document that revoking one refresh token leaves the rest of the authorization standing.
    discardMint: async mint => {
      if (this.#creds.stored() === undefined) await this.#revokeTokens(mint.refreshToken, mint.accessToken);
    },
    vendorId: VENDOR_ID,
  });

  /** How the coordinator refreshes a grant and announces its death to the Workshop. */
  readonly #recovery = {
    refresh: async (grant: GitLabGrant): Promise<GitLabGrant> => {
      logger.info("refreshing GitLab access token", { event: "gitlab.token.refresh" });
      try {
        const refreshed = await refreshAccessToken(gitlabInstance(this.env),
          { refreshToken: grant.refreshToken, ...oauthApp(this.env) });
        return { ...refreshed, scopes: refreshed.scopes ?? grant.scopes };
      } catch (error) {
        if (isCredentialsExpired(error)) throw error;
        throw new Error("Could not refresh GitLab credentials; please try again shortly.", { cause: error });
      }
    },
    notify: () => notifyCredentialsExpiredOnce(this.ctx.storage.kv,
      this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback"), VENDOR_ID),
  };

  // This account's answers about its own access to projects, keyed by subresource. Partitioned by
  // the connection, which every connect, reconnect and disconnect replaces, so an answer never
  // outlives one that may sign in as another GitLab user. The partition is read through the grant on
  // every use, as getAccessToken() reads it, so a disconnected account, or one whose grant GitLab
  // has confirmed dead, serves no answer but throws: its access can no longer be determined.
  readonly #access = new KvTtlCache(this.ctx.storage.kv,
    async () => (await this.#creds.snapshot(this.#recovery.refresh, this.#recovery)).generation,
    { name: "access", onAuthorityChange: "throw" });

  async setCallback(callback: Fetcher<GatekeeperConnectCallback>, initiationNonce: string,
                    requestedScopes: string[], ephemeral: boolean): Promise<void> {
    if (!this.#creds.stored()) {
      await this.ctx.storage.setAlarm(Date.now() + CONNECT_TIMEOUT_MS);
    }

    this.ctx.storage.kv.put("callback", callback);
    this.ctx.storage.kv.put<string[]>("requestedScopes", requestedScopes);
    // Auth-only sign-in grants are transient: dropped shortly after the email is read.
    this.ctx.storage.kv.put<boolean>("ephemeral", ephemeral);
    putInitiation<Pick<ConnectAttempt, "firstConnect">>(this.ctx.storage.kv, initiationNonce, Date.now(),
      { firstConnect: true });
  }

  async prepareReconnect(initiationNonce: string): Promise<void> {
    // A reconnect always requests the full scopes, whatever the account was first connected with.
    this.ctx.storage.kv.put<string[]>("requestedScopes", OAUTH_SCOPES);
    putInitiation(this.ctx.storage.kv, initiationNonce, Date.now());
  }

  /**
   * Swap the initiation nonce for the OAuth-stage nonce and mint this flow's PKCE verifier. The
   * challenge goes into the authorize URL; the verifier waits with the attempt for the code exchange.
   */
  async beginOAuthFlow(initiationNonce: string, redirectUri: string):
      Promise<{ oauthNonce: string; scopes: string[]; codeChallenge: string } | null> {
    const pkce = await createPkce();
    const oauthNonce = advanceToOAuth<ConnectAttempt>(this.ctx.storage.kv, initiationNonce, Date.now(), () => {
      // Normalize any legacy pre-kit grant before capturing the reconnect generation fence so
      // post-exchange `isCurrentConnection()` (which stays read-only) finds the canonical key.
      this.#creds.stored();
      return {
        codeVerifier: pkce.codeVerifier,
        redirectUri,
        startedUnder: this.#creds.connectionGeneration(),
      };
    });
    if (oauthNonce === null) return null;
    const scopes = this.ctx.storage.kv.get<string[]>("requestedScopes") ?? OAUTH_SCOPES;
    return { oauthNonce, scopes, codeChallenge: pkce.codeChallenge };
  }

  /** Ends an attempt GitLab refused; returns whether `oauthNonce` named the live one. */
  async consumeOAuthNonce(oauthNonce: string): Promise<boolean> {
    return claimOAuth(this.ctx.storage.kv, oauthNonce, Date.now()) !== null;
  }

  /**
   * Finishes the OAuth code exchange and returns the handoff for the page the browser lands on, or
   * null when the callback's nonce doesn't match.
   */
  async acceptAuthCode(code: string, oauthNonce: string): Promise<ConnectHandoff | null> {
    const kv = this.ctx.storage.kv;
    const attempt = claimOAuth<ConnectAttempt>(kv, oauthNonce, Date.now());
    if (attempt === null) return null;

    const callback = kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (!callback) {
      throw new Error("Took too long to complete authorization. Please try again.");
    }
    // Migrate any pre-kit legacy grant for callbacks started before upgrade (where beginOAuthFlow
    // captured startedUnder without normalizing legacy keys), keeping the post-exchange check read-only.
    if (!attempt.firstConnect) this.#creds.stored();

    const scopes = kv.get<string[]>("requestedScopes") ?? OAUTH_SCOPES;
    const exchanged = await exchangeAuthCode(gitlabInstance(this.env), {
      code, ...oauthApp(this.env), codeVerifier: attempt.codeVerifier,
      // The exchange must repeat the authorize request's redirect_uri exactly (RFC 6749 §4.1.3).
      redirectUri: attempt.redirectUri,
    });
    const grant: GitLabGrant = { ...exchanged, scopes: exchanged.scopes ?? scopes };

    // A disconnect may have landed during the exchange: a finished one wiped the account and its
    // callback, one still running has moved the connection generation `connect` fences on. The
    // new tokens are revoked rather than left live where nobody knows about them.
    const disconnected = async (cause?: unknown) => {
      await this.#revokeTokens(grant.refreshToken, grant.accessToken);
      return new Error("The GitLab account was disconnected while it was being authorized. Please connect it again.",
        { cause });
    };
    if (kv.get("callback") === undefined) throw await disconnected();

    let handoff: ConnectHandoff;
    if (!attempt.firstConnect) {
      if (!isCurrentConnectAttempt(kv, oauthNonce)
        || !this.#creds.isCurrentConnection(attempt.startedUnder)) {
        // Follow discardMint's policy: revoke only when the account was disconnected (nothing live
        // to harm). Older self-hosted GitLab (Doorkeeper token reuse) can return the live pair on
        // a reconnect, so revoking while a live grant remains could kill the working connection.
        if (this.#creds.stored() === undefined) {
          await this.#revokeTokens(grant.refreshToken, grant.accessToken);
        }
        throw new Error("This GitLab account was reconnected again while this reconnect was finishing, so this one was discarded.");
      }
      // The reconnect URL is a bearer capability, so the new grant is only staged until the
      // Workshop has confirmed the browser that finished the flow is the owner's (see
      // commitReconnect). Bound gadgets keep reading the current token meanwhile.
      const stageId = stageCredentials<ReconnectStage>(kv, { grant, startedUnder: attempt.startedUnder }, Date.now());
      handoff = await callback.reconnectComplete(stageId);
    } else {
      try {
        this.#creds.connect(grant, { ifGeneration: attempt.startedUnder });
      } catch (error) {
        if (!isConnectionSuperseded(error)) throw error;
        throw await disconnected(error);
      }
      try {
        const props = { userObjectId: this.ctx.id.toString() };
        handoff = await callback.complete(this.ctx.exports.GatekeeperUserImpl({ props }));
      } catch (error) {
        // A connection the Workshop never took leaves its tokens with nobody: revoke them, as a
        // disconnect would -- the pair stored now, since describing the account may have rotated it.
        const abandoned = this.#creds.stored() ?? grant;
        this.#creds.clear();
        await this.#revokeTokens(abandoned.refreshToken, abandoned.accessToken);
        throw error;
      }
      // Auth-only sign-in grants are transient: the caller read the email via complete(), so
      // schedule a prompt self-destruct (the alarm revokes the tokens too).
      if (kv.get<boolean>("ephemeral")) {
        await this.ctx.storage.setAlarm(Date.now() + EPHEMERAL_GRANT_LIFETIME_MS);
        return handoff;
      }
    }

    await this.ctx.storage.deleteAlarm();
    return handoff;
  }

  /**
   * Makes the grant staged under `stageId` live; see GatekeeperUser.commitReconnect. A reconnect
   * replaces the connection that was live when it started, so one that another reconnect has
   * overtaken -- its code exchange was still running while the newer flow finished -- is not
   * committed over the newer grant.
   */
  async commitReconnect(stageId: string): Promise<void> {
    const staged = commitStagedCredentials<ReconnectStage>(this.ctx.storage.kv, Date.now(), stageId);
    if (!staged) throw new Error("No reconnect is awaiting confirmation. Please try again.");
    try {
      this.#creds.connect(staged.grant, { ifGeneration: staged.startedUnder });
    } catch (error) {
      if (!isConnectionSuperseded(error)) throw error;
      if (this.#creds.stored() === undefined) {
        await this.#revokeTokens(staged.grant.refreshToken, staged.grant.accessToken);
      }
      throw new Error("This GitLab account was reconnected again while this reconnect was finishing, so this one was discarded.",
        { cause: error });
    }
  }

  /**
   * The GitLab user behind the live connection: read from `GET /user` the first time it is
   * needed and kept. It is what the observer probe looks up memberships for, on every workspace
   * open, so it is worth keeping; and it is a fact about one connection, so it is fenced to its
   * generation. A read that started under one connection and finished under another (a
   * reconnect landed in between, possibly as a different GitLab user) is neither stored nor
   * returned -- the caller re-reads under the live one.
   */
  async getUser(): Promise<StoredUser> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.#creds.stored()) throw new CredentialsExpiredError("This account is not connected.");
      const generation = this.#creds.connectionGeneration();
      const stored = this.ctx.storage.kv.get<StoredUser>("user");
      if (stored?.generation === generation) return stored;
      const { id } = await withAccountApi(this.env, this, api => api.getCurrentUser(), { replayable: true });
      if (this.#creds.isCurrentConnection(generation)) {
        const user = { id, generation };
        this.ctx.storage.kv.put<StoredUser>("user", user);
        return user;
      }
      // The connection moved under the read: the id may be another user's. Once more, under the new one.
    }
    throw new Error("GitLab credentials changed while they were being read. Please try again.");
  }

  /**
   * @returns The current access token, refreshed when it is within the kit's safety window of expiry.
   * @throws `CredentialsExpiredError` when the account is disconnected or its grant is dead, after
   * notifying the Workshop of a death.
   */
  async getAccessToken(): Promise<string> {
    const { creds } = await this.#creds.snapshot(this.#recovery.refresh, this.#recovery);
    return creds.accessToken;
  }

  getScopes(): string[] {
    return this.#creds.stored()?.scopes ?? [];
  }

  /**
   * Whether this account can read each project subresource (see project-subresources.ts), in order:
   * whether GitLab shows its GitLab user the project (see canSeeProject); for a project feature,
   * whether it can read that feature's data (see canReadProjectFeature); and for an item, whether
   * GitLab lets it read that too, once it may read the item's feature -- a job's log or test
   * reports under CI/CD (see canReadJobLog, canReadJobTestReport), a confidential issue under
   * issues, an internal note under issues or merge
   * requests (see canReadProjectItem). An ID whose project or feature is denied is denied without
   * asking further. An allowed answer is reused for up to PROJECT_ACCESS_ALLOWED_TTL_MS, or a
   * running job's for up to PROJECT_ACCESS_DENIED_TTL_MS like a denial, while this connection
   * lasts; an item's ID reuses its project's and feature's answers.
   * Throws for an ID it can't check, or when access can't be determined, which is never reused,
   * including when the connection or granted scopes moved after the check established its starting
   * snapshot: its answers may then be two grants' combined. GitLab's own error text is kept out of
   * what it throws, which the Workshop logs
   * and shows the collaborator: a GitLab failure reads as its status alone.
   */
  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    // Parsed before anything is asked, so an ID this account can't check is refused outright.
    const required = subresources.map(parseProjectSubresource).map(({ projectId, item }) => ({
      projectId, item,
      feature: item === undefined ? undefined
        : item.kind === "feature" ? item.feature
        : item.kind === "job" ? "builds" as const
        : item.kind === "note" && item.noteable === "mergeRequest" ? "mergeRequests" as const
        : "issues" as const,
    }));
    // GitLab answers for one project, feature or item per request, so each ID is cached on its own,
    // and a later failure keeps what earlier requests learned. Each project is asked once, first,
    // then each feature an ID needs, then the items a few at a time: a listing can name many.
    try {
      return await this.#access.fenced(async access => {
        const projects = new Map<number, boolean>();
        for (const { projectId } of required) {
          if (projects.has(projectId)) continue;
          projects.set(projectId, await access.cached(projectSubresourceId(projectId), projectAccessTtl,
            () => canSeeProject(this.env, this, projectId)));
        }
        const features = new Map<string, boolean>();
        for (const { projectId, feature } of required) {
          if (feature === undefined || !projects.get(projectId)) continue;
          const id = featureSubresourceId(projectId, feature);
          if (features.has(id)) continue;
          features.set(id, await access.cached(id, projectAccessTtl,
            () => canReadProjectFeature(this.env, this, projectId, feature)));
        }
        const summaries = new Map<number, Promise<Set<number>>>();
        return await mapLimit(subresources.map((subresource, index) => ({ subresource, ...required[index] })),
          ITEM_CHECK_CONCURRENCY, async ({ subresource, projectId, item, feature }) => {
            if (!projects.get(projectId)) return false;
            if (item === undefined || feature === undefined) return true;
            if (!features.get(featureSubresourceId(projectId, feature))) return false;
            if (item.kind === "feature") return true;
            if (item.kind !== "job") {
              return await access.cached(subresource, projectAccessTtl,
                () => canReadProjectItem(this.env, this, projectId, item));
            }
            // A running job's log may yet become a debug trace, and it may yet upload a restricted
            // test report, so an answer allowing it is kept no longer than a denial.
            return (await access.cached(subresource,
              ({ readable, running }: JobDataAccess) =>
                readable && !running ? PROJECT_ACCESS_ALLOWED_TTL_MS : PROJECT_ACCESS_DENIED_TTL_MS,
              () => item.data === "trace"
                ? canReadJobLog(this.env, this, projectId, item.jobId)
                : canReadJobTestReport(this.env, this, projectId, item.jobId, summaries))).readable;
          });
      });
    } catch (error) {
      if (error instanceof CacheAuthorityChangedError) {
        throw new Error("GitLab credentials changed while access was being checked. Please try again.", { cause: error });
      }
      if (!(error instanceof GitLabApiError)) throw error;
      // oxlint-disable-next-line eslint/preserve-caught-error -- the cause would carry GitLab's text.
      throw new Error(`GitLab could not check access (${error.status}). Please try again.`);
    }
  }

  /**
   * Adjudicates GitLab's refusal of `accessToken`, notifying the Workshop when the grant is dead.
   * GitLab invalidates an access token when it issues the next one, so a request that presented a
   * token this account has since replaced -- by a refresh or a reconnect -- failed stale. A refusal
   * of the current token refreshes past it; one arriving while that refresh is already in flight
   * joins it rather than being taken for the grant's death.
   */
  async reportTokenRejected(accessToken: string): Promise<RejectionVerdict> {
    const identity = this.#creds.stored()?.accessToken === accessToken
      ? this.#creds.identity()
      : REPLACED_TOKEN_IDENTITY;
    return await this.#creds.adjudicateRejection(identity, this.#recovery);
  }

  async alarm(): Promise<void> {
    // Drop the account if the flow never completed, or if this was a transient auth-only sign-in
    // grant (used once to read the email for login). The latter still holds live tokens, which
    // are revoked rather than left to expire.
    if (this.ctx.storage.kv.get<boolean>("ephemeral")) {
      await this.revoke();
    } else if (!this.#creds.stored()) {
      await this.ctx.storage.deleteAll();
    }
  }

  async revoke(): Promise<void> {
    const grant = this.#creds.stored();
    // Fence before the first await, so a refresh still in flight is never stored -- not even into
    // the wiped account. Its mint is revoked when it lands (`discardMint`).
    this.#creds.clear();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (grant) await this.#revokeTokens(grant.refreshToken, grant.accessToken);
  }

  /**
   * Revoke a grant's tokens on GitLab. The docs don't say revoking one token revokes its
   * partner, so both are; failures are logged, not fatal -- the caller drops its copy regardless.
   */
  async #revokeTokens(...tokens: string[]): Promise<void> {
    if (!this.env.CLIENT_ID || !this.env.CLIENT_SECRET) return;
    for (const token of tokens) {
      try {
        await revokeToken(gitlabInstance(this.env), {
          token, clientId: this.env.CLIENT_ID, clientSecret: this.env.CLIENT_SECRET,
        });
      } catch (error) {
        logger.error("failed to revoke GitLab OAuth token", {
          event: "oauth.token.revoke.failed",
          ...error instanceof GitLabApiError ? { status: error.status }
            : { errorName: error instanceof Error ? error.name : typeof error },
        });
      }
    }
  }
}

/** Runs replay-safe GitLab reads as the account behind `userObjectId`; see withAccountApi. */
function accountReader(env: Env, exports: Cloudflare.Exports, userObjectId: string): GitLabApiRunner {
  // The stub is made per call: a configurator outlives the request that created it.
  return fn => withAccountApi(env,
    exports.UserAccount.get(exports.UserAccount.idFromString(userObjectId)), fn, { replayable: true });
}

type GatekeeperUserImplProps = {
  userObjectId: string;
};

@validateRpc()
export class GatekeeperUserImpl extends WorkerEntrypoint<Env, GatekeeperUserImplProps> implements GatekeeperUser {
  #account() {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    return this.ctx.exports.UserAccount.get(id);
  }

  async describe(): Promise<AccountDescription> {
    const user = await accountReader(this.env, this.ctx.exports, this.ctx.props.userObjectId)(
      api => api.getCurrentUser());
    return {
      displayName: user.name || user.username,
      uniqueName: user.username,
      avatar: { url: user.avatar_url ?? "" },
    };
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    // The primary email, which GitLab only makes primary once confirmed: `confirmed_at` is the
    // provider's verification, so this is safe as a sign-in identity. `public_email` is not used
    // -- the user chose to publish it; the provider did not verify it for this purpose.
    const user = await accountReader(this.env, this.ctx.exports, this.ctx.props.userObjectId)(
      api => api.getCurrentUser());
    return user.email && user.confirmed_at ? user.email : null;
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return supportedResources(this.env).all;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    const parsed = parseResourceUrl(instanceUrl(this.env), url);
    if (!parsed) {
      throw new Error(`Unsupported GitLab URL: ${url}`);
    }
    const resources = supportedResources(this.env);
    const props: GitLabGatekeeperImplProps = {
      userObjectId: this.ctx.props.userObjectId,
      projectPath: parsed.projectPath,
      resourceKind: parsed.kind,
      reportsSubresources: true,
      ...(parsed.kind === "project" ? {} : { iid: parsed.iid }),
    };
    return {
      class: this.ctx.exports.GitLabGatekeeperImpl({ props }),
      resource: resources[parsed.kind],
    };
  }

  async startResourceConfigurator(resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    const context = {
      instanceUrl: instanceUrl(this.env),
      read: accountReader(this.env, this.ctx.exports, this.ctx.props.userObjectId),
    };
    const resources = supportedResources(this.env);

    if (resourceUrlPattern === resources.project.urlPattern) {
      return {
        iframeHtml: GITLAB_PROJECT_CONFIGURATOR_HTML,
        ui: new RpcStub(new GitLabProjectConfiguratorUI(context)),
      };
    }
    if (resourceUrlPattern === resources.issue.urlPattern) {
      return {
        iframeHtml: GITLAB_ISSUE_CONFIGURATOR_HTML,
        ui: new RpcStub(new GitLabIssueConfiguratorUI(context)),
      };
    }
    if (resourceUrlPattern === resources.mergeRequest.urlPattern) {
      return {
        iframeHtml: GITLAB_MERGE_REQUEST_CONFIGURATOR_HTML,
        ui: new RpcStub(new GitLabMergeRequestConfiguratorUI(context)),
      };
    }
    throw new Error(`Unsupported GitLab resource configurator type: ${resourceUrlPattern}`);
  }

  async revoke(): Promise<void> {
    await this.#account().revoke();
  }

  async reconnect(): Promise<{ url: string }> {
    const initiationNonce = generateNonce();
    await this.#account().prepareReconnect(initiationNonce);
    return {
      url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}`,
    };
  }

  async commitReconnect(stageId: string): Promise<void> {
    await this.#account().commitReconnect(stageId);
  }

  /**
   * Every resource type needs the same indivisible grant, so this only asks whether the live
   * grant has it: one requested with fewer scopes (a sign-in grant, or a grant left by the
   * incubating gatekeeper this package replaced, which recorded none) is answered with a
   * reconnect URL, which the Workshop opens before binding the resource. The reconnect stages
   * its credentials like any other (see `reconnect`).
   */
  async ensureResources(_resourceUrlPatterns: string[]): Promise<{ url?: string }> {
    const granted = await this.#account().getScopes();
    if (OAUTH_SCOPES.every(scope => granted.includes(scope))) return {};
    return await this.reconnect();
  }

  /**
   * Mint a verifier representing this account, used by GitLabGatekeeperImpl's addObserver and
   * verifyObserverAccess to confirm a prospective observer may read a bound project (see those
   * methods). The verifier carries this user's own account id, so its checks run against the
   * observer's *own* GitLab token.
   */
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    const props: GitLabVerifierProps = { userObjectId: this.ctx.props.userObjectId };
    return this.ctx.exports.GitLabVerifier({ props });
  }
}

// ---------------------------------------------------------------------------
// Verifier
//
// GitLab uses the "ACL check (single unit)" observer strategy: a binding is a single project (or
// a single issue/MR, which inherits the project's ACL), so verifying an observer reduces to "can
// this user's own account read everything this binding disclosed?".
//
// Neither the project's visibility nor a role answers that. GitLab's Guest can see a private
// project and its issues but not its repository; a project can restrict or turn off its
// repository, issues, merge requests or CI/CD one by one (its "project features"); and an internal
// project is readable by every signed-in user, member or not. So reads report what they returned:
// `project/<id>` for the project itself, checked by `GET /projects/:id` with the observer's own
// token (see canSeeProject), and `project/<id>/feature/<feature>` for each project feature their
// data came from (see featureSubresourceId), checked by listing that feature's data, one item a
// page (see canReadProjectFeature): 2xx admits, a 403 or 404 denies. That admits the non-member
// who can read an internal or public project, and the custom role or Planner who reaches what was
// read, which an earlier check, Reporter membership read from `members/all`, denied; and since a
// feature turned off returns no data, nothing read names it, so it never blocks anyone.
//
// What GitLab guards item by item is named item by item, since no project-wide answer covers it:
// a confidential issue (its author, assignees and Planners up -- a public project can hold them)
// and an internal note (Planners up) are reported by every read that returned one (see
// issueSubresourceId, noteSubresourceId), and the observer's token reads that issue or note, GitLab
// answering 404 to an account it hides it from (a note's `readable_by?`). CI job logs are asked
// about per job too: a job run with `CI_DEBUG_TRACE` writes every CI/CD variable, masked or not,
// into its log, which GitLab lets only Developers and above read
// (https://docs.gitlab.com/ci/variables/variables_troubleshooting/). That setting is not visible
// to the reading account, so a log read names the job (see jobSubresourceId) and the observer's
// token asks GitLab. Test reports are asked about per job as well: from 19.1.4 GitLab leaves out of
// a pipeline's test report and summary each job whose test report artifacts the reader may not
// read (`artifacts:access`), so a read names the jobs its summary holds and the observer's token
// asks whether its own summary of the job's pipeline holds the job. Every item needs its project and its
// feature as well (CI/CD for a job; issues or merge requests for an issue or note): GitLab answers
// 404 for a job the token can't see at all, which reads as gone.
//
// Over-denial is accepted, since erring toward denial never leaks: a feature turned off after a
// read named it denies everyone, and so does a confidential issue or internal note deleted or
// hidden since it was read, since GitLab answers 404 for both and hides a banned user's issues
// from every non-administrator (see canReadProjectItem). Releases before features were named
// recorded `project/<id>` alone for every read, and are now checked as the project alone.

type GitLabVerifierProps = {
  userObjectId: string;
};

/**
 * The non-standard methods the GitLab gatekeeper calls on its own verifier (see addObserver and
 * verifyObserverAccess). Not part of the generic GatekeeperUserVerifier contract.
 */
export interface GitLabVerifierApi extends GatekeeperUserVerifier {
  /**
   * Whether GitLab shows the user the project with GitLab id `projectId`, asked now (see
   * canSeeProject). A reconnect mid-probe answers false; the overseer asks again on the next open.
   */
  hasProjectAccess(projectId: number): Promise<boolean>;
  /**
   * As hasProjectAccess, for the project at `projectPath` now, following a redirect from a path it
   * left: the check made before reads were addressed by id, kept for what they read by path (see
   * GitLabGatekeeperImpl.addObserver).
   */
  hasProjectPathAccess(projectPath: string): Promise<boolean>;
  /**
   * Whether the user's account can read each project subresource, in order, reusing recent answers
   * (see UserAccount.checkSubresourceAccess). Throws for an ID it can't check, or when access can't
   * be determined (expired credentials, an outage).
   */
  checkSubresourceAccess(subresources: string[]): Promise<boolean[]>;
}

@validateRpc()
export class GitLabVerifier extends WorkerEntrypoint<Env, GitLabVerifierProps>
    implements GitLabVerifierApi {
  async hasProjectAccess(projectId: number): Promise<boolean> {
    return await canSeeProject(this.env, this.#account(), projectId);
  }

  async hasProjectPathAccess(projectPath: string): Promise<boolean> {
    return await canSeeProject(this.env, this.#account(), projectPath);
  }

  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    return await this.#account().checkSubresourceAccess(subresources);
  }

  #account() {
    const accounts = this.ctx.exports.UserAccount;
    return accounts.get(accounts.idFromString(this.ctx.props.userObjectId));
  }
}
