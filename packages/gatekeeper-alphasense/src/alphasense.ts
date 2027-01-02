import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import {
  ApprovalQueue,
  stripTrailingSlashes,
  workerVersionTag,
  type AccountDescription,
  type ActionKind,
  type ApplyActionsResult,
  type BranchView,
  type ConnectHandoff,
  type Gatekeeper,
  type GatekeeperConnectCallback,
  type GatekeeperConnectOptions,
  type GatekeeperUser,
  type GatekeeperUserVerifier,
  type GatekeeperVendor as GatekeeperVendorIface,
  type GitCache,
  type ObservationDescription,
  type ResourceConfiguratorFrame,
  type ResourceDescription,
  type SupportedResource,
  type VendorDescription,
  resourceTypeUrlPattern,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  ActionApplyError,
  ActionJournal,
  ActionOutcomeUnknownError,
  type ActionContext,
  type ActionRejection,
  type ActionSession,
  type BoundActionSet,
} from "@gadgets/gatekeeper-kit/actions";
import {
  advanceToOAuth,
  claimOAuth,
  isConnectAttempted,
  isCurrentConnectAttempt,
  markConnectAttempted,
  peekOAuth,
  putInitiation,
} from "@gadgets/gatekeeper-kit/connect-handshake";
import { CONNECT_TIMEOUT_MS, NONCE_BYTES, generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  CONNECT_FORM_NONCE_FIELD,
  connectFormHtml,
  connectHandoffPageHtml,
  errorPageHtml,
  formPageResponse,
  htmlResponse,
  readConnectForm,
} from "@gadgets/gatekeeper-kit/connect-pages";
import { clearCredentialExpiryLatch, notifyCredentialsExpiredOnce } from "@gadgets/gatekeeper-kit/credential-expiry";
import {
  commitStagedCredentials,
  discardStagedCredentials,
  stageCredentials,
} from "@gadgets/gatekeeper-kit/credential-stage";
import {
  CredentialCoordinator,
  CredentialsExpiredError,
  isConnectionSuperseded,
} from "@gadgets/gatekeeper-kit/credentials";
import { escapeObservationValue, observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import {
  ALPHASENSE_ACTIONS,
  GENSEARCH_MODE_CREDITS,
  estimateWorkflowCredits,
  formatGenSearchCost,
  formatWorkflowCost,
  type AlphaSenseActionHost,
  type AlphaSenseActionMap,
  type AlphaSenseTaggedAction,
  type CommonActionPayload,
} from "./alphasense-actions";
import {
  AlphaSenseApiError,
  AlphaSenseAuthError,
  cancelSuperAnalystTurnApi,
  createSuperAnalystSessionApi,
  decodeJwtIdentity,
  downloadSuperAnalystArtifactApi,
  downloadSuperAnalystFileApi,
  exchangeLegacyPasswordGrant,
  exchangeLegacyRefreshToken,
  exchangeSsoRefreshToken,
  getAiUsageApi,
  getGenSearchConversationApi,
  getGenSearchThreadApi,
  getRecentOrgCreditSummary,
  getSuperAnalystArtifactApi,
  getSuperAnalystFileApi,
  getSuperAnalystSessionApi,
  listSourceTypesApi,
  listSuperAnalystArtifactsApi,
  listSuperAnalystFilesApi,
  listSuperAnalystMessagesApi,
  listSuperAnalystSessionsApi,
  listWatchlistsApi,
  listWorkflowAgentsApi,
  lookupCompaniesApi,
  resolveEndpoints,
  searchDocumentsApi,
  sendSuperAnalystFollowUpApi,
  startGenSearchApi,
  startWorkflowAgentApi,
  verifyLiveAccountAccess,
  type AlphaSenseEndpoints,
  type AlphaSenseLiveCredentials,
} from "./alphasense-api";
import type {
  AiUsageQueryOptions,
  AiUsageResult,
  AlphaSenseAccount,
  AlphaSenseCompany,
  AlphaSenseRequestKind,
  AlphaSenseSourceType,
  AlphaSenseWatchlist,
  GenSearchConversation,
  GenSearchMode,
  GenSearchRequestInput,
  GenSearchThread,
  ListWorkflowAgentsOptions,
  RequestOutcome,
  RequestReceipt,
  RequestResultData,
  RequestSummary,
  SearchDocumentsInput,
  SearchDocumentsResult,
  SuperAnalystArtifact,
  SuperAnalystArtifactList,
  SuperAnalystBinaryContent,
  SuperAnalystCancelInput,
  SuperAnalystFile,
  SuperAnalystFileList,
  SuperAnalystFollowUpInput,
  SuperAnalystListOptions,
  SuperAnalystMessageList,
  SuperAnalystSession,
  SuperAnalystSessionInput,
  SuperAnalystSessionList,
  WorkflowAgentListResult,
  WorkflowAgentRunInput,
} from "./types";
import TYPES_CODE from "./types.txt";
import ALPHASENSE_LOGO_SVG from "./alphasense-logo.svg";
import ALPHASENSE_ACCOUNT_CONFIGURATOR_HTML from "./generated/account-configurator-ui.txt";
import type { AlphaSenseAccountConfiguratorRpc } from "./configurator/account-configurator-types";

// ---------------------------------------------------------------------------
// Environment & constants

type Env = Cloudflare.Env & {
  BASE_URL?: string;
  ALPHASENSE_AUTH_BASE_URL?: string;
  ALPHASENSE_API_BASE_URL?: string;
  ALPHASENSE_SUPERANALYST_BASE_URL?: string;
};

type AuthMode = "sso_refresh" | "password_refresh";

type ConnectAttempt = {
  reconnect?: true;
  startedUnder?: string;
};

type StoredIdentity = {
  displayName: string;
  uniqueName: string;
  userId: string;
  userEmail?: string;
};

/**
 * AlphaSense credentials persisted in `CredentialCoordinator`.
 * Passwords from the legacy fallback form are NEVER stored — they are exchanged once for a
 * rotating refresh token at connect time and immediately discarded.
 */
type StoredGrant = {
  authMode: AuthMode;
  clientId: string;
  clientSecret: string;
  apiKey?: string;
  refreshToken: string;
  accessToken: string;
  accessTokenExpiresAt: number;
  identity: StoredIdentity;
};

type ReconnectStage = {
  grant: StoredGrant;
  startedUnder: string;
};

type AlphaSenseAccess = {
  accessToken: string;
  clientId: string;
  apiKey?: string;
  userId: string;
  identity: string;
  generation: string;
};

type AlphaSenseGatekeeperImplProps = {
  userObjectId: string;
};

type ExplicitObservation = ObservationDescription & { subresources: string[] };

/** Refresh cached JWTs 2 minutes before expiry (AlphaSense JWTs default to 30m). */
const TOKEN_REFRESH_BUFFER_MS = 2 * 60 * 1000;

/** Max resolved ticket results retained in DO KV per binding (oldest evicted). */
const MAX_STORED_RESULTS = 200;

const ALPHASENSE_LOGO_URL = `data:image/svg+xml,${encodeURIComponent(ALPHASENSE_LOGO_SVG)}`;

const ACCOUNT_URL = "https://research.alpha-sense.com/";

const ACCOUNT_RESOURCE: SupportedResource = {
  id: "account",
  urlPattern: "https://*",
  title: "AlphaSense Account",
  description:
    "Whole-account AlphaSense API access: free document search, company and watchlist lookups, " +
    "source types, Workflow Agent listing, AI credit usage logs, GenSearch result polling, and " +
    "SuperAnalyst (Beta) reads — plus credit-gated GenSearch, Workflow Agent executions, and " +
    "SuperAnalyst research turns with explicit approval before spending AI credits.",
  icon: { url: ALPHASENSE_LOGO_URL },
};

const SUPPORTED_RESOURCES: SupportedResource[] = [ACCOUNT_RESOURCE];

const CONNECT_FORM_TITLE = "Connect AlphaSense";
const CONNECT_FORM_INTRO =
  "Recommended (SSO & SuperAnalyst): enter your Client ID, Client Secret, API Key, and a Refresh Token " +
  "generated from AlphaSense Preferences -> API Keys. Legacy fallback (if Refresh Tokens are not yet enabled " +
  "on your account): leave Refresh Token blank and enter your AlphaSense Email and Password — your password " +
  "is exchanged once for a refresh token and never stored.";

const CONNECT_FORM_FIELDS = [
  { name: "clientId", label: "Client ID", placeholder: "Your AlphaSense OAuth2 Client ID" },
  { name: "clientSecret", label: "Client Secret", secret: true, placeholder: "Your AlphaSense OAuth2 Client Secret" },
  {
    name: "apiKey",
    label: "API Key (x-api-key, required for GraphQL)",
    secret: true,
    placeholder: "Your AlphaSense x-api-key (optional for SuperAnalyst-only)",
  },
  {
    name: "refreshToken",
    label: "Refresh Token (recommended — from Preferences -> API Keys)",
    secret: true,
    placeholder: "Paste long-lived Refresh Token (leave blank only for legacy email/password exchange)",
  },
  {
    name: "username",
    label: "AlphaSense Email (legacy fallback only — leave blank if using Refresh Token)",
    placeholder: "you@company.com (optional)",
  },
  {
    name: "password",
    label: "AlphaSense Password (legacy fallback only — exchanged once, never saved)",
    secret: true,
    placeholder: "Optional — used only when Refresh Token is blank",
  },
] as const;

function getBaseUrl(env: Env): string {
  return stripTrailingSlashes(env.BASE_URL ?? "http://localhost:8787/gatekeeper/alphasense");
}

function getBasePath(env: Env): string {
  const path = new URL(getBaseUrl(env)).pathname;
  return path === "/" ? "" : path;
}

function getEndpoints(env: Env): AlphaSenseEndpoints {
  return resolveEndpoints(env);
}

/** Formats the canonical subresource ID for an AlphaSense user (`user/<encodedUserId>`). */
export function formatUserSubresourceId(userId: string): string {
  if (!userId) throw new Error("AlphaSense userId cannot be empty.");
  return formatSubresourceId({ fragments: [{ name: "user", id: userId }] });
}

/** Strictly parses and validates an AlphaSense subresource ID (`user/<userId>`). */
export function parseUserSubresourceId(subresourceId: string): string {
  const parsed = parseSubresourceId(subresourceId);
  if (
    !parsed
    || parsed.fragments.length !== 1
    || parsed.fragments[0].name !== "user"
    || parsed.fragments[0].id.length === 0
    || formatUserSubresourceId(parsed.fragments[0].id) !== subresourceId
  ) {
    throw new Error(`Invalid AlphaSense subresource ID: ${JSON.stringify(subresourceId)}`);
  }
  return parsed.fragments[0].id;
}

function formatAccountDisplayName(email?: string, userId?: string, clientId?: string): string {
  if (email) return `AlphaSense (${email})`;
  if (userId) return `AlphaSense (${userId})`;
  if (clientId) return `AlphaSense (${clientId.slice(0, 12)})`;
  return "AlphaSense Account";
}

function renderConnectForm(baseUrl: string, doId: string, nonce: string, error?: string): Response {
  return formPageResponse(
    connectFormHtml({
      title: CONNECT_FORM_TITLE,
      intro: CONNECT_FORM_INTRO,
      action: `${baseUrl}/${doId}/credentials`,
      nonce,
      fields: CONNECT_FORM_FIELDS,
      submitLabel: "Connect",
      ...(error !== undefined ? { error } : {}),
    }),
    error !== undefined ? 400 : 200,
  );
}

// ---------------------------------------------------------------------------
// HTTP handler — serves the pasted-credentials connect & reconnect form.

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const baseUrl = getBaseUrl(env);
    const basePath = getBasePath(env);
    if (!url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath) {
      return htmlResponse(errorPageHtml("Not found", "Unknown AlphaSense gatekeeper path."), 404);
    }

    const relPath = url.pathname.slice(basePath.length);
    const path = relPath.slice(1).split("/");

    // GET /<doId>/<initiationNonce> — show connect form, rotating initiation nonce -> form nonce.
    if (req.method === "GET" && path.length === 2 && path[0].length === 64 && path[1].length === NONCE_BYTES * 2) {
      const [doId, initiationNonce] = path;
      const stub = ctx.exports.UserAccount.get(ctx.exports.UserAccount.idFromString(doId));
      const formNonce = await stub.beginConnectForm(initiationNonce);
      if (formNonce === null) {
        return htmlResponse(
          errorPageHtml("Connection link expired", "This connection link is invalid or has expired. Start again."),
          400,
        );
      }
      return renderConnectForm(baseUrl, doId, formNonce);
    }

    // POST /<doId>/credentials — validate credentials live and finish handoff.
    if (path.length === 2 && path[0].length === 64 && path[1] === "credentials") {
      const form = await readConnectForm(req, { origin: baseUrl });
      if (form instanceof Response) return form;

      const doId = path[0];
      const submittedNonce = form.get(CONNECT_FORM_NONCE_FIELD) ?? "";
      const clientId = (form.get("clientId") ?? "").trim();
      const clientSecret = (form.get("clientSecret") ?? "").trim();
      const apiKey = (form.get("apiKey") ?? "").trim();
      const refreshToken = (form.get("refreshToken") ?? "").trim();
      const username = (form.get("username") ?? "").trim();
      const password = form.get("password") ?? "";

      const stub = ctx.exports.UserAccount.get(ctx.exports.UserAccount.idFromString(doId));
      const result = await stub.submitCredentials(submittedNonce, {
        clientId,
        clientSecret,
        ...(apiKey ? { apiKey } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      });

      if (result.kind === "expired") {
        return htmlResponse(
          errorPageHtml("Connection expired", "This connection attempt has expired or was superseded. Start again."),
          400,
        );
      }
      if (result.kind === "retry") {
        return renderConnectForm(baseUrl, doId, submittedNonce, result.error);
      }
      return htmlResponse(connectHandoffPageHtml(result.handoff));
    }

    return htmlResponse(errorPageHtml("Not found", "Unknown AlphaSense gatekeeper endpoint."), 404);
  },
};

// ---------------------------------------------------------------------------
// Vendor

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "AlphaSense",
      url: "https://www.alpha-sense.com",
      logo: { url: ALPHASENSE_LOGO_URL },
      color: "#0B1F3A",
      tagline: "Market intelligence search, GenSearch, Workflow Agents & SuperAnalyst",
      description:
        "Connect your AlphaSense account so Cloudflare OS can run free document searches, company " +
        "and watchlist lookups, AI credit usage checks, and SuperAnalyst (Beta) reads — and submit " +
        "credit-gated GenSearch, Workflow Agent, and SuperAnalyst research runs with explicit " +
        "approval before spending AI credits.",
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  async connectAccount(
    callback: Fetcher<GatekeeperConnectCallback>,
    _options?: GatekeeperConnectOptions,
  ): Promise<{ url: string }> {
    const userObjectId = this.ctx.exports.UserAccount.newUniqueId();
    const initiationNonce = generateNonce();
    const stub = this.ctx.exports.UserAccount.get(userObjectId);
    await stub.setCallback(callback, initiationNonce);
    return { url: `${getBaseUrl(this.env)}/${userObjectId.toString()}/${initiationNonce}` };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }
}

// ---------------------------------------------------------------------------
// UserAccount DO — stores AlphaSense refresh credentials & manages single-flight token refresh.

type SubmitCredentialsInput = {
  clientId: string;
  clientSecret: string;
  apiKey?: string;
  refreshToken?: string;
  username?: string;
  password?: string;
};

type SubmitCredentialsResult =
  | { kind: "handoff"; handoff: ConnectHandoff }
  | { kind: "retry"; error: string }
  | { kind: "expired" };

@validateRpc()
export class UserAccount extends DurableObject<Env> {
  readonly #creds = new CredentialCoordinator<StoredGrant>(this.ctx.storage.kv, {
    expiresAt: grant => grant.accessTokenExpiresAt,
    refreshSkewMs: TOKEN_REFRESH_BUFFER_MS,
    vendorId: "alphasense",
  });

  /**
   * Single-flight token refresh inside `CredentialCoordinator`.
   * Critical for legacy `/auth` accounts whose refresh tokens rotate on every use:
   * `CredentialCoordinator` ensures only one refresh runs at a time and atomically persists
   * the newly rotated `refreshToken` back to DO storage.
   */
  readonly #refresh = async (current: StoredGrant): Promise<StoredGrant> => {
    const endpoints = getEndpoints(this.env);
    try {
      const exchanged =
        current.authMode === "sso_refresh"
          ? await exchangeSsoRefreshToken(endpoints, {
              clientId: current.clientId,
              clientSecret: current.clientSecret,
              refreshToken: current.refreshToken,
            })
          : await exchangeLegacyRefreshToken(endpoints, {
              apiKey: current.apiKey ?? "",
              clientId: current.clientId,
              clientSecret: current.clientSecret,
              refreshToken: current.refreshToken,
            });
      return {
        ...current,
        accessToken: exchanged.accessToken,
        accessTokenExpiresAt: exchanged.expiresAt,
        refreshToken: exchanged.refreshToken ?? current.refreshToken,
      };
    } catch (error) {
      if (error instanceof AlphaSenseAuthError && error.terminal) {
        throw new CredentialsExpiredError(
          "AlphaSense rejected the stored refresh token or client credentials. Please reconnect the account.",
          { cause: error },
        );
      }
      throw error;
    }
  };

  readonly #notify = () => this.noteCredentialsExpired();

  async setCallback(callback: Fetcher<GatekeeperConnectCallback>, initiationNonce: string): Promise<void> {
    const now = Date.now();
    this.ctx.storage.kv.put("callback", callback);
    putInitiation<ConnectAttempt>(this.ctx.storage.kv, initiationNonce, now);
    await this.ctx.storage.setAlarm(now + CONNECT_TIMEOUT_MS);
  }

  async prepareReconnect(initiationNonce: string): Promise<void> {
    putInitiation<ConnectAttempt>(this.ctx.storage.kv, initiationNonce, Date.now(), { reconnect: true });
  }

  async beginConnectForm(initiationNonce: string): Promise<string | null> {
    return advanceToOAuth<ConnectAttempt>(
      this.ctx.storage.kv,
      initiationNonce,
      Date.now(),
      () => ({ startedUnder: this.#creds.connectionGeneration() }),
    );
  }

  /**
   * Validates pasted AlphaSense credentials live before burning the form nonce so typos can be
   * corrected cleanly. Supports both SSO Refresh Token mode and legacy Password Grant mode
   * (immediately discarding the password after exchanging for a refresh token).
   */
  async submitCredentials(
    submittedNonce: string,
    input: SubmitCredentialsInput,
  ): Promise<SubmitCredentialsResult> {
    const kv = this.ctx.storage.kv;
    if (peekOAuth<ConnectAttempt>(kv, submittedNonce, Date.now()) === null) {
      return { kind: "expired" };
    }

    const clientId = input.clientId.trim();
    const clientSecret = input.clientSecret.trim();
    const apiKey = input.apiKey?.trim() || undefined;
    const refreshTokenInput = input.refreshToken?.trim() || undefined;
    const username = input.username?.trim() || undefined;
    const password = input.password || undefined;

    if (!clientId || !clientSecret) {
      return { kind: "retry", error: "Enter both your AlphaSense Client ID and Client Secret." };
    }

    let authMode: AuthMode;
    if (refreshTokenInput) {
      authMode = "sso_refresh";
    } else if (username && password) {
      if (!apiKey) {
        return {
          kind: "retry",
          error: "Legacy email/password sign-in requires your AlphaSense API Key (x-api-key).",
        };
      }
      authMode = "password_refresh";
    } else {
      return {
        kind: "retry",
        error:
          "Enter your AlphaSense Refresh Token (recommended), or leave it blank and provide both your AlphaSense Email and Password for legacy one-time exchange.",
      };
    }

    const endpoints = getEndpoints(this.env);
    let exchanged: { accessToken: string; refreshToken?: string; expiresAt: number };
    try {
      if (authMode === "sso_refresh") {
        exchanged = await exchangeSsoRefreshToken(endpoints, {
          clientId,
          clientSecret,
          refreshToken: refreshTokenInput!,
        });
      } else {
        exchanged = await exchangeLegacyPasswordGrant(endpoints, {
          apiKey: apiKey!,
          clientId,
          clientSecret,
          username: username!,
          password: password!,
        });
      }

      // Live API verification against GraphQL (or SuperAnalyst if no API key).
      await verifyLiveAccountAccess(endpoints, {
        accessToken: exchanged.accessToken,
        clientId,
        apiKey,
      });
    } catch (error) {
      if (peekOAuth<ConnectAttempt>(kv, submittedNonce, Date.now()) === null) {
        return { kind: "expired" };
      }
      if (
        (error instanceof AlphaSenseAuthError && error.terminal)
        || (error instanceof AlphaSenseApiError && (error.status === 401 || error.status === 403))
      ) {
        return {
          kind: "retry",
          error: "AlphaSense rejected those credentials. Check your Client ID, Client Secret, API Key, and Refresh Token (or email/password) and try again.",
        };
      }
      return {
        kind: "retry",
        error: "Could not verify those credentials with AlphaSense right now. Please try again.",
      };
    }

    const attempt = claimOAuth<ConnectAttempt>(kv, submittedNonce, Date.now());
    if (attempt === null) return { kind: "expired" };

    const callback = kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (!callback) {
      return { kind: "expired" };
    }

    const decoded = decodeJwtIdentity(exchanged.accessToken);
    const userEmail = decoded.email ?? username;
    const userId = decoded.userId ?? userEmail ?? clientId;
    const storedRefreshToken = exchanged.refreshToken ?? refreshTokenInput ?? "";
    if (!storedRefreshToken) {
      return { kind: "retry", error: "AlphaSense did not return a refresh token. Please try again." };
    }

    const startedUnder = attempt.startedUnder ?? this.#creds.connectionGeneration();
    const storedGrant: StoredGrant = {
      authMode,
      clientId,
      clientSecret,
      ...(apiKey ? { apiKey } : {}),
      refreshToken: storedRefreshToken,
      accessToken: exchanged.accessToken,
      accessTokenExpiresAt: exchanged.expiresAt,
      identity: {
        displayName: formatAccountDisplayName(userEmail, decoded.userId, clientId),
        uniqueName: userEmail ?? userId,
        userId,
        ...(userEmail ? { userEmail } : {}),
      },
    };

    if (attempt.reconnect) {
      if (!isCurrentConnectAttempt(kv, submittedNonce) || !this.#creds.isCurrentConnection(startedUnder)) {
        return { kind: "expired" };
      }
      discardStagedCredentials<ReconnectStage>(kv);
      const stageId = stageCredentials<ReconnectStage>(kv, { grant: storedGrant, startedUnder }, Date.now());
      const handoff = await callback.reconnectComplete(stageId);
      await this.ctx.storage.deleteAlarm();
      return { kind: "handoff", handoff };
    }

    if (isConnectAttempted(kv)) {
      return { kind: "expired" };
    }
    try {
      this.#creds.connect(storedGrant, { ifGeneration: startedUnder });
      clearCredentialExpiryLatch(kv);
    } catch (error) {
      if (isConnectionSuperseded(error)) return { kind: "expired" };
      throw error;
    }
    markConnectAttempted(kv);
    const props: GatekeeperUserImplProps = { userObjectId: this.ctx.id.toString() };
    const handoff = await callback.complete(this.ctx.exports.GatekeeperUserImpl({ props }));
    await this.ctx.storage.deleteAlarm();
    return { kind: "handoff", handoff };
  }

  async commitReconnect(stageId: string): Promise<void> {
    const staged = commitStagedCredentials<ReconnectStage>(this.ctx.storage.kv, Date.now(), stageId);
    if (!staged) throw new Error("No AlphaSense reconnect is awaiting confirmation. Please try again.");
    try {
      this.#creds.connect(staged.grant, { ifGeneration: staged.startedUnder });
      clearCredentialExpiryLatch(this.ctx.storage.kv);
    } catch (error) {
      if (isConnectionSuperseded(error)) {
        throw new Error("This AlphaSense account's connection changed. Please reconnect again.", { cause: error });
      }
      throw error;
    }
  }

  async getAccess(): Promise<AlphaSenseAccess> {
    const { creds, identity, generation } = await this.#creds.snapshot(this.#refresh, { notify: this.#notify });
    return {
      accessToken: creds.accessToken,
      clientId: creds.clientId,
      ...(creds.apiKey ? { apiKey: creds.apiKey } : {}),
      userId: creds.identity.userId,
      identity,
      generation,
    };
  }

  async adjudicateUnauthorized(rejectedIdentity: string): Promise<"superseded" | "expired" | "unavailable"> {
    return this.#creds.adjudicateRejection(rejectedIdentity, {
      refresh: this.#refresh,
      notify: this.#notify,
    });
  }

  async getConnectionGeneration(): Promise<string | null> {
    return this.#creds.stored() ? this.#creds.connectionGeneration() : null;
  }

  async getIdentity(): Promise<StoredIdentity | null> {
    return this.#creds.stored()?.identity ?? null;
  }

  /**
   * Verifies that this collaborator's AlphaSense connection is currently live against AlphaSense
   * (with one 401 refresh retry), then checks whether each requested `userId` matches this
   * account's pinned `userId`. Throws on disconnected, expired, or unreachable accounts so the
   * Workshop fails closed.
   */
  async checkUserAccess(userIds: string[]): Promise<boolean[]> {
    let access = await this.getAccess();
    const endpoints = getEndpoints(this.env);

    const probe = async (a: AlphaSenseAccess): Promise<void> => {
      await verifyLiveAccountAccess(endpoints, {
        accessToken: a.accessToken,
        clientId: a.clientId,
        apiKey: a.apiKey,
      });
    };

    try {
      await probe(access);
    } catch (err) {
      if (err instanceof AlphaSenseApiError && err.status === 401) {
        const verdict = await this.adjudicateUnauthorized(access.identity);
        if (verdict === "expired") {
          throw new CredentialsExpiredError("AlphaSense credentials have expired. Please reconnect the account.");
        }
        if (verdict === "unavailable") throw err;
        access = await this.getAccess();
        await probe(access);
      } else {
        throw err;
      }
    }

    return userIds.map(id => id === access.userId);
  }

  async noteCredentialsExpired(): Promise<void> {
    await notifyCredentialsExpiredOnce(
      this.ctx.storage.kv,
      this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback"),
      "alphasense",
    );
  }

  async alarm(): Promise<void> {
    if (this.#creds.stored() === undefined) {
      await this.ctx.storage.deleteAll();
    }
  }

  async revoke(): Promise<void> {
    this.#creds.clear();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

// ---------------------------------------------------------------------------
// GatekeeperUserImpl & AlphaSenseVerifier

type GatekeeperUserImplProps = {
  userObjectId: string;
};

@validateRpc()
export class GatekeeperUserImpl extends WorkerEntrypoint<Env, GatekeeperUserImplProps> implements GatekeeperUser {
  #userAccount(): DurableObjectStub<UserAccount> {
    return this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
  }

  async describe(): Promise<AccountDescription> {
    const identity = await this.#userAccount().getIdentity();
    return {
      displayName: identity?.displayName ?? "AlphaSense Account",
      uniqueName: identity?.uniqueName,
      avatar: { url: ALPHASENSE_LOGO_URL },
    };
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    const identity = await this.#userAccount().getIdentity();
    return identity?.userEmail ?? null;
  }

  async ensureResources(_resourceUrlPatterns: string[]): Promise<{ url?: string }> {
    return {};
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getGatekeeperClassFor(_url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    const props: AlphaSenseGatekeeperImplProps = { userObjectId: this.ctx.props.userObjectId };
    return { class: this.ctx.exports.AlphaSenseGatekeeperImpl({ props }), resource: ACCOUNT_RESOURCE };
  }

  async startResourceConfigurator(resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    if (resourceUrlPattern !== ACCOUNT_RESOURCE.urlPattern) {
      throw new Error(`Unsupported AlphaSense resource configurator type: ${resourceUrlPattern}`);
    }
    return {
      iframeHtml: ALPHASENSE_ACCOUNT_CONFIGURATOR_HTML,
      ui: new RpcStub(new AlphaSenseAccountConfiguratorUI()),
    };
  }

  async revoke(): Promise<void> {
    await this.#userAccount().revoke();
  }

  async reconnect(): Promise<{ url: string }> {
    const initiationNonce = generateNonce();
    await this.#userAccount().prepareReconnect(initiationNonce);
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
  }

  async commitReconnect(stageId: string): Promise<void> {
    await this.#userAccount().commitReconnect(stageId);
  }

  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.AlphaSenseVerifier({ props: { userObjectId: this.ctx.props.userObjectId } });
  }
}

type AlphaSenseVerifierRpc = {
  checkUserAccess(userIds: string[]): Promise<boolean[]>;
};

@validateRpc()
export class AlphaSenseVerifier extends WorkerEntrypoint<Env, GatekeeperUserImplProps>
  implements GatekeeperUserVerifier, AlphaSenseVerifierRpc {
  async checkUserAccess(userIds: string[]): Promise<boolean[]> {
    const account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId),
    );
    return account.checkUserAccess(userIds);
  }
}

const verifyAlphaSenseObserverAccess = observerAccessVerifier<AlphaSenseVerifierRpc>({
  hasCollectionAccess: (verifier, subresources) => {
    const userIds = subresources.map(parseUserSubresourceId);
    return verifier.checkUserAccess(userIds);
  },
});

// ---------------------------------------------------------------------------
// Resource configurator

class AlphaSenseAccountConfiguratorUI extends RpcTarget implements AlphaSenseAccountConfiguratorRpc {
  async resourceUrl(): Promise<string> {
    return ACCOUNT_URL;
  }
}

// ---------------------------------------------------------------------------
// Claim-check ticket result store

type StoredTicketResult = {
  actionId: number;
  kind: AlphaSenseRequestKind;
  summary: string;
  status: "completed" | "failed" | "rejected";
  estimatedCredits: number | null;
  createdAt: string;
  completedAt: string;
  recordedAtMs: number;
  userId: string;
  data?: RequestResultData;
  error?: string;
};

const RESULT_PREFIX = "as:res:";

class ResultStore {
  readonly #kv: SyncKvStorage;

  constructor(kv: SyncKvStorage) {
    this.#kv = kv;
  }

  get(actionId: number): StoredTicketResult | null {
    return this.#kv.get<StoredTicketResult>(`${RESULT_PREFIX}${actionId}`) ?? null;
  }

  put(result: StoredTicketResult): void {
    this.#kv.put(`${RESULT_PREFIX}${result.actionId}`, result);
    this.#prune();
  }

  listRecent(): StoredTicketResult[] {
    const results: StoredTicketResult[] = [];
    for (const [, value] of this.#kv.list<StoredTicketResult>({ prefix: RESULT_PREFIX })) {
      results.push(value);
    }
    results.sort((a, b) => b.recordedAtMs - a.recordedAtMs);
    return results;
  }

  #prune(): void {
    const results = this.listRecent();
    if (results.length <= MAX_STORED_RESULTS) return;
    for (const old of results.slice(MAX_STORED_RESULTS)) {
      this.#kv.delete(`${RESULT_PREFIX}${old.actionId}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Authenticated AlphaSense API invocation helper (with single 401 retry)

async function callAlphaSense<T>(
  account: DurableObjectStub<UserAccount>,
  endpoints: AlphaSenseEndpoints,
  fn: (creds: AlphaSenseLiveCredentials, endpoints: AlphaSenseEndpoints, access: AlphaSenseAccess) => Promise<T>,
  expectedGeneration?: string,
): Promise<{ result: T; access: AlphaSenseAccess }> {
  let access = await account.getAccess();
  if (expectedGeneration !== undefined && access.generation !== expectedGeneration) {
    throw new ActionApplyError("The AlphaSense account connection changed after this request was submitted.");
  }
  const toCreds = (a: AlphaSenseAccess): AlphaSenseLiveCredentials => ({
    accessToken: a.accessToken,
    clientId: a.clientId,
    ...(a.apiKey ? { apiKey: a.apiKey } : {}),
  });
  try {
    const result = await fn(toCreds(access), endpoints, access);
    return { result, access };
  } catch (error) {
    if (error instanceof AlphaSenseApiError && error.status === 401) {
      const verdict = await account.adjudicateUnauthorized(access.identity);
      if (verdict === "expired") {
        throw new CredentialsExpiredError("AlphaSense credentials have expired. Please reconnect the account.");
      }
      if (verdict === "unavailable") throw error;
      access = await account.getAccess();
      if (expectedGeneration !== undefined && access.generation !== expectedGeneration) {
        throw new ActionApplyError("The AlphaSense account connection changed after this request was submitted.");
      }
      const result = await fn(toCreds(access), endpoints, access);
      return { result, access };
    }
    throw error;
  }
}

async function dispatchActionRequest<K extends AlphaSenseRequestKind>(
  kind: K,
  payload: AlphaSenseActionMap[K],
  creds: AlphaSenseLiveCredentials,
  endpoints: AlphaSenseEndpoints,
): Promise<RequestResultData> {
  switch (kind) {
    case "gensearch": {
      const p = payload as AlphaSenseActionMap["gensearch"];
      return startGenSearchApi(endpoints, creds, { ...p.input, mode: p.mode });
    }
    case "workflow-agent": {
      const p = payload as AlphaSenseActionMap["workflow-agent"];
      const started = await startWorkflowAgentApi(endpoints, creds, p.input.agentId);
      return {
        conversationId: started.conversationId,
        agentId: p.input.agentId,
        ...(p.resolvedName ? { agentName: p.resolvedName } : {}),
        ...(p.resolvedMode ? { executionMode: p.resolvedMode } : {}),
        estimatedCredits: p.estimatedCredits,
      };
    }
    case "superanalyst-session": {
      const p = payload as AlphaSenseActionMap["superanalyst-session"];
      return createSuperAnalystSessionApi(endpoints, creds, p.input);
    }
    case "superanalyst-followup": {
      const p = payload as AlphaSenseActionMap["superanalyst-followup"];
      return sendSuperAnalystFollowUpApi(endpoints, creds, p.input);
    }
    case "superanalyst-cancel": {
      const p = payload as AlphaSenseActionMap["superanalyst-cancel"];
      return cancelSuperAnalystTurnApi(endpoints, creds, p.input.sessionId);
    }
    default: {
      const neverKind: never = kind;
      throw new Error(`Unsupported AlphaSense request kind: ${String(neverKind)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Ticket formatting

const ACTION_TICKET_PREFIX = "action:";

function formatActionTicketId(actionId: number): string {
  return `${ACTION_TICKET_PREFIX}${actionId}`;
}

function parseActionTicketId(ticket: string): number | null {
  if (typeof ticket !== "string" || !ticket.startsWith(ACTION_TICKET_PREFIX)) return null;
  const id = Number(ticket.slice(ACTION_TICKET_PREFIX.length));
  return Number.isInteger(id) && id > 0 ? id : null;
}

// ---------------------------------------------------------------------------
// AlphaSenseGatekeeperImpl DO — per-Gadget binding with branch-aware ActionJournal.

@validateRpc()
export class AlphaSenseGatekeeperImpl extends DurableObject<Env, AlphaSenseGatekeeperImplProps>
  implements Gatekeeper<AlphaSenseAccount> {

  readonly #journal: ActionJournal<AlphaSenseTaggedAction>;
  readonly #actions: BoundActionSet<AlphaSenseActionMap>;
  readonly #results: ResultStore;

  constructor(ctx: DurableObjectState<AlphaSenseGatekeeperImplProps>, env: Env) {
    super(ctx, env);
    this.#journal = new ActionJournal<AlphaSenseTaggedAction>(ctx.storage.kv, { namespace: "alphasense" });
    this.#results = new ResultStore(ctx.storage.kv);

    const host: AlphaSenseActionHost = {
      executeRequest: (actionId, kind, payload, actionCtx) =>
        this.#executeRequest(actionId, kind, payload, actionCtx),
      recordRejected: async (actionId, kind, payload) => {
        const now = Date.now();
        this.#results.put({
          actionId,
          kind,
          summary: payload.summary,
          status: "rejected",
          estimatedCredits: payload.estimatedCredits,
          createdAt: payload.createdAt,
          completedAt: new Date(now).toISOString(),
          recordedAtMs: now,
          userId: payload.userId,
        });
      },
    };
    this.#actions = ALPHASENSE_ACTIONS.bind(this.#journal, host);
  }

  #userAccount(): DurableObjectStub<UserAccount> {
    return this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
  }

  async #executeRequest<K extends AlphaSenseRequestKind>(
    actionId: number,
    kind: K,
    payload: AlphaSenseActionMap[K],
    actionCtx: ActionContext,
  ): Promise<void> {
    const account = this.#userAccount();
    const endpoints = getEndpoints(this.env);
    const expectedGeneration = actionCtx.fence?.generation;

    let data: RequestResultData;
    let access: AlphaSenseAccess;
    try {
      const executed = await callAlphaSense(
        account,
        endpoints,
        (creds, ep) => dispatchActionRequest(kind, payload, creds, ep),
        expectedGeneration,
      );
      data = executed.result;
      access = executed.access;
    } catch (error) {
      const now = Date.now();
      if (error instanceof ActionApplyError) {
        this.#results.put({
          actionId,
          kind,
          summary: payload.summary,
          status: "failed",
          estimatedCredits: payload.estimatedCredits,
          createdAt: payload.createdAt,
          completedAt: new Date(now).toISOString(),
          recordedAtMs: now,
          userId: payload.userId,
          error: error.message,
        });
        throw error;
      }
      if (error instanceof CredentialsExpiredError) {
        // Credentials failed before any paid mutation was accepted — leave retryable on reconnect
        // (and authority-fenced if reconnected under a new generation).
        throw error;
      }
      if (error instanceof AlphaSenseApiError && !error.outcomeUncertain) {
        this.#results.put({
          actionId,
          kind,
          summary: payload.summary,
          status: "failed",
          estimatedCredits: payload.estimatedCredits,
          createdAt: payload.createdAt,
          completedAt: new Date(now).toISOString(),
          recordedAtMs: now,
          userId: payload.userId,
          error: error.message,
        });
        throw new ActionApplyError(error.message);
      }

      // 5xx or network timeout on a non-idempotent start mutation: AlphaSense may have already
      // started the job and charged credits. Never auto-replay.
      const message = error instanceof Error ? error.message : String(error);
      this.#results.put({
        actionId,
        kind,
        summary: payload.summary,
        status: "failed",
        estimatedCredits: payload.estimatedCredits,
        createdAt: payload.createdAt,
        completedAt: new Date(now).toISOString(),
        recordedAtMs: now,
        userId: payload.userId,
        error: message,
      });
      if (kind === "superanalyst-cancel") {
        throw new ActionApplyError(message);
      }
      throw new ActionOutcomeUnknownError(
        `AlphaSense request failed with uncertain outcome (${message}). Check AlphaSense before retrying to avoid duplicate credit spend.`,
      );
    }

    const now = Date.now();
    this.#results.put({
      actionId,
      kind,
      summary: payload.summary,
      status: "completed",
      estimatedCredits: payload.estimatedCredits,
      createdAt: payload.createdAt,
      completedAt: new Date(now).toISOString(),
      recordedAtMs: now,
      userId: access.userId,
      data,
    });
  }

  async describe(): Promise<ResourceDescription> {
    const identity = await this.#userAccount().getIdentity();
    return {
      url: ACCOUNT_URL,
      title: identity?.displayName ?? "AlphaSense Account",
      snippet:
        "Whole-account AlphaSense access: free document search, company/watchlist lookup, AI credit usage, " +
        "and SuperAnalyst reads, plus credit-gated GenSearch, Workflow Agents, and SuperAnalyst turns.",
      suggestedBindingName: "ALPHASENSE",
      tsType: "AlphaSenseAccount",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#actions.autoApprovableKinds();
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView): Promise<AlphaSenseAccount> {
    const kept = approvalQueue.dup();
    const view: BranchView = branch ?? { branch: null };
    let actionSession: ActionSession<AlphaSenseActionMap>;
    try {
      actionSession = await this.#actions.session(kept, view);
    } catch (error) {
      kept[Symbol.dispose]();
      throw error;
    }
    return new AlphaSenseSessionImpl({
      account: this.#userAccount(),
      endpoints: getEndpoints(this.env),
      queue: kept,
      actionSession,
      journal: this.#journal,
      results: this.#results,
    });
  }

  async applyActions(
    branch: BranchView,
    actions: number[],
    cache: RpcStub<GitCache>,
  ): Promise<ApplyActionsResult> {
    const generation = (await this.#userAccount().getConnectionGeneration()) ?? "disconnected";
    return this.#actions.applyList(branch, actions, { gitCache: cache, generation });
  }

  async rejectAction(action: number): Promise<ActionRejection> {
    return this.#actions.rejectAction(action);
  }

  async revertAction(_action: number): Promise<void> {
    throw new Error("AlphaSense credit-consuming actions cannot be reverted.");
  }

  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    if (subresources.length === 0) {
      throw new Error("AlphaSense verifyObserverAccess requires at least one subresource ID.");
    }
    for (const id of subresources) parseUserSubresourceId(id);
    return verifyAlphaSenseObserverAccess(observers, subresources);
  }

  /** New gatekeeper under the explicit-subresources contract: no legacy observer history. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /** Compatibility-only no-op under the new-gatekeeper observer contract. */
  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  /** Compatibility-only no-op under the new-gatekeeper observer contract. */
  async removeObserver(_id: string): Promise<void> {}
}

// ---------------------------------------------------------------------------
// AlphaSenseSessionImpl — session capability exposed to Gadgets and agents.

type AlphaSenseSessionDeps = {
  account: DurableObjectStub<UserAccount>;
  endpoints: AlphaSenseEndpoints;
  queue: RpcStub<ApprovalQueue>;
  actionSession: ActionSession<AlphaSenseActionMap>;
  journal: ActionJournal<AlphaSenseTaggedAction>;
  results: ResultStore;
};

@validateRpc()
export class AlphaSenseSessionImpl extends RpcTarget implements AlphaSenseAccount {
  readonly #deps: AlphaSenseSessionDeps;

  constructor(deps: AlphaSenseSessionDeps) {
    super();
    this.#deps = deps;
  }

  async #authorizeObservation(description: ExplicitObservation): Promise<void> {
    await this.#deps.queue.authorizeObservation(description);
  }

  #userSubresources(userId: string): string[] {
    return [formatUserSubresourceId(userId)];
  }

  async #readWithObservation<T>(
    title: string,
    description: string,
    fn: (creds: AlphaSenseLiveCredentials, endpoints: AlphaSenseEndpoints) => Promise<T>,
  ): Promise<T> {
    const { result, access } = await callAlphaSense(
      this.#deps.account,
      this.#deps.endpoints,
      (creds, ep) => fn(creds, ep),
    );
    await this.#authorizeObservation({
      title,
      description,
      subresources: this.#userSubresources(access.userId),
    });
    return result;
  }

  /** Fetches best-effort 30-day org AI credit spend via free `aiUsage` for approval-card context. */
  async #peekOrgCreditSpend(access: AlphaSenseAccess): Promise<string> {
    const summary = await getRecentOrgCreditSummary(this.#deps.endpoints, {
      accessToken: access.accessToken,
      clientId: access.clientId,
      ...(access.apiKey ? { apiKey: access.apiKey } : {}),
    });
    return summary.summaryText;
  }

  async #submitAction<K extends AlphaSenseRequestKind>(
    kind: K,
    summary: string,
    estimatedCredits: number | null,
    estimatedCostText: string,
    buildPayload: (base: CommonActionPayload) => AlphaSenseActionMap[K],
    includeCreditSpend = true,
  ): Promise<RequestReceipt> {
    const access = await this.#deps.account.getAccess();
    const orgSpendText = includeCreditSpend
      ? await this.#peekOrgCreditSpend(access)
      : "No AI credits consumed";
    const createdAt = new Date().toISOString();

    const payload = buildPayload({
      summary,
      estimatedCredits,
      estimatedCostText,
      orgSpendText,
      userId: access.userId,
      createdAt,
    });

    const actionId = await this.#deps.actionSession.submit(kind, payload, {
      fence: { generation: access.generation },
    });

    return {
      ticket: formatActionTicketId(actionId),
      kind,
      status: "pending",
      estimatedCredits,
    };
  }

  // -------------------------------------------------------------------------
  // Free GraphQL reads (0 AI credits)
  // -------------------------------------------------------------------------

  async searchDocuments(input: SearchDocumentsInput): Promise<SearchDocumentsResult> {
    if (!input || !input.filter || typeof input.filter !== "object") {
      throw new Error("searchDocuments requires a filter object.");
    }
    const label = input.filter.keyword?.query
      ? `query "${escapeObservationValue(input.filter.keyword.query.slice(0, 60))}"`
      : "document filter";
    return this.#readWithObservation(
      "AlphaSense document search",
      `Searched AlphaSense documents (${label}).`,
      (creds, ep) => searchDocumentsApi(ep, creds, input),
    );
  }

  async lookupCompanies(keyword: string): Promise<AlphaSenseCompany[]> {
    const clean = typeof keyword === "string" ? keyword.trim() : "";
    if (!clean) throw new Error("lookupCompanies requires a non-empty keyword.");
    return this.#readWithObservation(
      "AlphaSense company lookup",
      `Looked up AlphaSense companies matching "${escapeObservationValue(clean.slice(0, 60))}".`,
      (creds, ep) => lookupCompaniesApi(ep, creds, clean),
    );
  }

  async listWatchlists(): Promise<AlphaSenseWatchlist[]> {
    return this.#readWithObservation(
      "AlphaSense watchlists",
      "Listed saved AlphaSense watchlists.",
      (creds, ep) => listWatchlistsApi(ep, creds),
    );
  }

  async listSourceTypes(): Promise<AlphaSenseSourceType[]> {
    return this.#readWithObservation(
      "AlphaSense source types",
      "Fetched AlphaSense document source/filing types (filingTypesV3).",
      (creds, ep) => listSourceTypesApi(ep, creds),
    );
  }

  async listWorkflowAgents(options?: ListWorkflowAgentsOptions): Promise<WorkflowAgentListResult> {
    return this.#readWithObservation(
      "AlphaSense Workflow Agents",
      "Listed available AlphaSense Workflow Agents.",
      (creds, ep) => listWorkflowAgentsApi(ep, creds, options),
    );
  }

  async getAiUsage(options?: AiUsageQueryOptions): Promise<AiUsageResult> {
    return this.#readWithObservation(
      "AlphaSense AI credit usage",
      "Queried organization AlphaSense AI credit usage records (aiUsage).",
      (creds, ep) => getAiUsageApi(ep, creds, options),
    );
  }

  async getGenSearchConversation(conversationId: string): Promise<GenSearchConversation | null> {
    const id = typeof conversationId === "string" ? conversationId.trim() : "";
    if (!id) throw new Error("getGenSearchConversation requires a non-empty conversationId.");
    return this.#readWithObservation(
      "AlphaSense GenSearch conversation",
      `Read AlphaSense GenSearch conversation ${escapeObservationValue(id)}.`,
      (creds, ep) => getGenSearchConversationApi(ep, creds, id),
    );
  }

  async getGenSearchThread(threadId: string): Promise<GenSearchThread | null> {
    const id = typeof threadId === "string" ? threadId.trim() : "";
    if (!id) throw new Error("getGenSearchThread requires a non-empty threadId.");
    return this.#readWithObservation(
      "AlphaSense GenSearch thread",
      `Read AlphaSense GenSearch thread ${escapeObservationValue(id)}.`,
      (creds, ep) => getGenSearchThreadApi(ep, creds, id),
    );
  }

  // -------------------------------------------------------------------------
  // Free SuperAnalyst (Beta) reads (0 AI credits)
  // -------------------------------------------------------------------------

  async listSuperAnalystSessions(options?: SuperAnalystListOptions): Promise<SuperAnalystSessionList> {
    return this.#readWithObservation(
      "AlphaSense SuperAnalyst sessions",
      "Listed AlphaSense SuperAnalyst (Beta) sessions.",
      (creds, ep) => listSuperAnalystSessionsApi(ep, creds, options),
    );
  }

  async getSuperAnalystSession(sessionId: string): Promise<SuperAnalystSession> {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!id) throw new Error("getSuperAnalystSession requires a non-empty sessionId.");
    return this.#readWithObservation(
      "AlphaSense SuperAnalyst session",
      `Read AlphaSense SuperAnalyst session ${escapeObservationValue(id)}.`,
      (creds, ep) => getSuperAnalystSessionApi(ep, creds, id),
    );
  }

  async listSuperAnalystMessages(
    sessionId: string,
    options?: SuperAnalystListOptions,
  ): Promise<SuperAnalystMessageList> {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!id) throw new Error("listSuperAnalystMessages requires a non-empty sessionId.");
    return this.#readWithObservation(
      "AlphaSense SuperAnalyst messages",
      `Listed messages in AlphaSense SuperAnalyst session ${escapeObservationValue(id)}.`,
      (creds, ep) => listSuperAnalystMessagesApi(ep, creds, id, options),
    );
  }

  async listSuperAnalystArtifacts(
    sessionId: string,
    options?: SuperAnalystListOptions,
  ): Promise<SuperAnalystArtifactList> {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!id) throw new Error("listSuperAnalystArtifacts requires a non-empty sessionId.");
    return this.#readWithObservation(
      "AlphaSense SuperAnalyst artifacts",
      `Listed artifacts in AlphaSense SuperAnalyst session ${escapeObservationValue(id)}.`,
      (creds, ep) => listSuperAnalystArtifactsApi(ep, creds, id, options),
    );
  }

  async getSuperAnalystArtifact(artifactId: string): Promise<SuperAnalystArtifact> {
    const id = typeof artifactId === "string" ? artifactId.trim() : "";
    if (!id) throw new Error("getSuperAnalystArtifact requires a non-empty artifactId.");
    return this.#readWithObservation(
      "AlphaSense SuperAnalyst artifact",
      `Read metadata for AlphaSense SuperAnalyst artifact ${escapeObservationValue(id)}.`,
      (creds, ep) => getSuperAnalystArtifactApi(ep, creds, id),
    );
  }

  async downloadSuperAnalystArtifact(artifactId: string): Promise<SuperAnalystBinaryContent> {
    const id = typeof artifactId === "string" ? artifactId.trim() : "";
    if (!id) throw new Error("downloadSuperAnalystArtifact requires a non-empty artifactId.");
    return this.#readWithObservation(
      "AlphaSense SuperAnalyst artifact download",
      `Downloaded AlphaSense SuperAnalyst artifact ${escapeObservationValue(id)}.`,
      (creds, ep) => downloadSuperAnalystArtifactApi(ep, creds, id),
    );
  }

  async listSuperAnalystFiles(options?: SuperAnalystListOptions): Promise<SuperAnalystFileList> {
    return this.#readWithObservation(
      "AlphaSense SuperAnalyst files",
      "Listed uploaded AlphaSense SuperAnalyst files.",
      (creds, ep) => listSuperAnalystFilesApi(ep, creds, options),
    );
  }

  async getSuperAnalystFile(fileId: string): Promise<SuperAnalystFile> {
    const id = typeof fileId === "string" ? fileId.trim() : "";
    if (!id) throw new Error("getSuperAnalystFile requires a non-empty fileId.");
    return this.#readWithObservation(
      "AlphaSense SuperAnalyst file",
      `Read metadata for AlphaSense SuperAnalyst file ${escapeObservationValue(id)}.`,
      (creds, ep) => getSuperAnalystFileApi(ep, creds, id),
    );
  }

  async downloadSuperAnalystFile(fileId: string): Promise<SuperAnalystBinaryContent> {
    const id = typeof fileId === "string" ? fileId.trim() : "";
    if (!id) throw new Error("downloadSuperAnalystFile requires a non-empty fileId.");
    return this.#readWithObservation(
      "AlphaSense SuperAnalyst file download",
      `Downloaded AlphaSense SuperAnalyst file ${escapeObservationValue(id)}.`,
      (creds, ep) => downloadSuperAnalystFileApi(ep, creds, id),
    );
  }

  // -------------------------------------------------------------------------
  // Credit-gated & mutating requests (ALL require explicit approval)
  // -------------------------------------------------------------------------

  async requestGenSearch(input: GenSearchRequestInput): Promise<RequestReceipt> {
    if (!input || typeof input.prompt !== "string" || input.prompt.trim().length === 0) {
      throw new Error("requestGenSearch requires a non-empty prompt.");
    }
    const mode: GenSearchMode = input.mode ?? "auto";
    if (!(mode in GENSEARCH_MODE_CREDITS)) {
      throw new Error(`Unsupported GenSearch mode: ${String(mode)}. Expected fast, auto, thinkLonger, or deepResearch.`);
    }
    if (input.filters && input.documents && input.documents.length > 0) {
      throw new Error("requestGenSearch `filters` and `documents` (AskInDoc) are mutually exclusive.");
    }

    const credits = GENSEARCH_MODE_CREDITS[mode];
    const preview = input.prompt.replace(/\s+/g, " ").trim().slice(0, 72);
    return this.#submitAction(
      "gensearch",
      `AlphaSense GenSearch (${mode}, ${credits} credits): "${preview}"`,
      credits,
      formatGenSearchCost(mode),
      base => ({ ...base, mode, input }),
    );
  }

  async requestWorkflowAgent(input: WorkflowAgentRunInput): Promise<RequestReceipt> {
    if (!input || typeof input.agentId !== "string" || input.agentId.trim().length === 0) {
      throw new Error("requestWorkflowAgent requires a non-empty agentId.");
    }
    const agentId = input.agentId.trim();
    let resolvedName = input.agentName?.trim() || undefined;
    let resolvedMode: string | undefined = input.executionMode;

    // Best-effort free metadata lookup so the approval card displays accurate name & credit cost.
    if (!resolvedName || !resolvedMode) {
      try {
        const listed = await this.listWorkflowAgents({ limit: 100 });
        const found = listed.agents.find(a => a.id === agentId);
        if (found) {
          resolvedName = resolvedName ?? (found.name || undefined);
          resolvedMode = resolvedMode ?? (found.executionMode || undefined);
        }
      } catch {
        // Do not block request submission if metadata lookup fails.
      }
    }

    const credits = estimateWorkflowCredits(resolvedMode);
    const label = resolvedName ?? agentId;
    return this.#submitAction(
      "workflow-agent",
      `AlphaSense Workflow Agent "${label}"${credits !== null ? ` (${credits} credits)` : ""}`,
      credits,
      formatWorkflowCost(resolvedMode, credits),
      base => ({
        ...base,
        input: { ...input, agentId },
        ...(resolvedName ? { resolvedName } : {}),
        ...(resolvedMode ? { resolvedMode } : {}),
      }),
    );
  }

  async requestSuperAnalystSession(input: SuperAnalystSessionInput): Promise<RequestReceipt> {
    if (!input || typeof input.prompt !== "string" || input.prompt.trim().length === 0) {
      throw new Error("requestSuperAnalystSession requires a non-empty prompt.");
    }
    const preview = input.prompt.replace(/\s+/g, " ").trim().slice(0, 72);
    return this.#submitAction(
      "superanalyst-session",
      `AlphaSense SuperAnalyst session: "${preview}"`,
      null,
      "Variable AI credits (SuperAnalyst Beta; persists in AlphaSense history)",
      base => ({ ...base, input }),
    );
  }

  async requestSuperAnalystFollowUp(input: SuperAnalystFollowUpInput): Promise<RequestReceipt> {
    if (!input || typeof input.sessionId !== "string" || input.sessionId.trim().length === 0) {
      throw new Error("requestSuperAnalystFollowUp requires a non-empty sessionId.");
    }
    if (typeof input.prompt !== "string" || input.prompt.trim().length === 0) {
      throw new Error("requestSuperAnalystFollowUp requires a non-empty prompt.");
    }
    const sessionId = input.sessionId.trim();
    const preview = input.prompt.replace(/\s+/g, " ").trim().slice(0, 64);
    return this.#submitAction(
      "superanalyst-followup",
      `AlphaSense SuperAnalyst follow-up (${sessionId}): "${preview}"`,
      null,
      "Variable AI credits (SuperAnalyst Beta)",
      base => ({ ...base, input: { sessionId, prompt: input.prompt } }),
    );
  }

  async cancelSuperAnalystTurn(input: SuperAnalystCancelInput): Promise<RequestReceipt> {
    if (!input || typeof input.sessionId !== "string" || input.sessionId.trim().length === 0) {
      throw new Error("cancelSuperAnalystTurn requires a non-empty sessionId.");
    }
    const sessionId = input.sessionId.trim();
    return this.#submitAction(
      "superanalyst-cancel",
      `Cancel AlphaSense SuperAnalyst turn (${sessionId})`,
      0,
      "0 AI credits (cancels active turn)",
      base => ({ ...base, input: { sessionId } }),
      false,
    );
  }

  // -------------------------------------------------------------------------
  // Claim-check ticket inspection (0 AI credits)
  // -------------------------------------------------------------------------

  async getRequestResult(ticket: string): Promise<RequestOutcome | null> {
    const access = await this.#deps.account.getAccess();
    const actionId = parseActionTicketId(ticket);

    if (actionId !== null) {
      const stored = this.#deps.results.get(actionId);
      if (stored) {
        await this.#authorizeObservation({
          title: `AlphaSense request outcome (${stored.kind})`,
          description: `Read AlphaSense ${escapeObservationValue(stored.kind)} ticket ${escapeObservationValue(ticket)} (${stored.status}).`,
          subresources: this.#userSubresources(stored.userId),
        });
        return {
          ticket,
          kind: stored.kind,
          summary: stored.summary,
          status: stored.status,
          estimatedCredits: stored.estimatedCredits,
          createdAt: stored.createdAt,
          completedAt: stored.completedAt,
          ...(stored.data !== undefined ? { data: stored.data } : {}),
          ...(stored.error !== undefined ? { error: stored.error } : {}),
        };
      }

      const pendingEntry = this.#deps.actionSession.pending().find(entry => entry.id === actionId);
      if (pendingEntry) {
        await this.#authorizeObservation({
          title: `AlphaSense pending request (${pendingEntry.action.kind})`,
          description: `Checked pending AlphaSense ticket ${escapeObservationValue(ticket)}.`,
          subresources: this.#userSubresources(pendingEntry.action.payload.userId),
        });
        return {
          ticket,
          kind: pendingEntry.action.kind,
          summary: pendingEntry.action.payload.summary,
          status: "pending",
          estimatedCredits: pendingEntry.action.payload.estimatedCredits,
          createdAt: pendingEntry.action.payload.createdAt,
        };
      }

      const record = this.#deps.journal.get(actionId);
      if (record?.state === "failed" && isViewVisible(this.#deps.actionSession.view, actionId, record.view)) {
        await this.#authorizeObservation({
          title: `AlphaSense failed request (${record.action.kind})`,
          description: `Checked failed AlphaSense ticket ${escapeObservationValue(ticket)}.`,
          subresources: this.#userSubresources(record.action.payload.userId),
        });
        return {
          ticket,
          kind: record.action.kind,
          summary: record.action.payload.summary,
          status: "failed",
          estimatedCredits: record.action.payload.estimatedCredits,
          createdAt: record.action.payload.createdAt,
          error: record.error ?? "AlphaSense request failed.",
        };
      }
    }

    await this.#authorizeObservation({
      title: "AlphaSense request lookup",
      description: `Checked AlphaSense ticket ${escapeObservationValue(String(ticket ?? ""))} (not found).`,
      subresources: this.#userSubresources(access.userId),
    });
    return null;
  }

  async listRequests(): Promise<RequestSummary[]> {
    const access = await this.#deps.account.getAccess();
    const pendingEntries = this.#deps.actionSession.pending();
    const resolved = this.#deps.results.listRecent();

    const subresources = new Set<string>([formatUserSubresourceId(access.userId)]);
    const items: RequestSummary[] = [];
    const seen = new Set<number>();

    for (const entry of pendingEntries) {
      seen.add(entry.id);
      subresources.add(formatUserSubresourceId(entry.action.payload.userId));
      items.push({
        ticket: formatActionTicketId(entry.id),
        kind: entry.action.kind,
        summary: entry.action.payload.summary,
        status: "pending",
        estimatedCredits: entry.action.payload.estimatedCredits,
        createdAt: entry.action.payload.createdAt,
      });
    }

    for (const result of resolved) {
      if (seen.has(result.actionId)) continue;
      subresources.add(formatUserSubresourceId(result.userId));
      items.push({
        ticket: formatActionTicketId(result.actionId),
        kind: result.kind,
        summary: result.summary,
        status: result.status,
        estimatedCredits: result.estimatedCredits,
        createdAt: result.createdAt,
        completedAt: result.completedAt,
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    }

    await this.#authorizeObservation({
      title: "AlphaSense request list",
      description: `Listed ${items.length} AlphaSense request(s) (${pendingEntries.length} pending).`,
      subresources: [...subresources],
    });
    return items;
  }
}

function isViewVisible(viewer: BranchView, recordId: number, recordView?: BranchView): boolean {
  if (!recordView || recordView.branch === null) return true;
  if (recordView.branch === viewer.branch) return true;
  return viewer.ancestors?.some(a => a.branch === recordView.branch && recordId <= a.through) ?? false;
}
