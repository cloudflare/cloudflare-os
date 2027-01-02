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
  CBI_ACTIONS,
  computeDatasetCacheKey,
  estimateRequestCost,
  formatCreditBalance,
  isCacheableKind,
  type CbiActionHost,
  type CbiActionMap,
  type CbiTaggedAction,
} from "./cbinsights-actions";
import {
  CbiApi,
  CbiApiError,
  DEFAULT_CBI_API_BASE_URL,
  authorizeClient,
  formatClientDisplayName,
  requireValidOrgId,
  type CbiCallResult,
} from "./cbinsights-api";
import type {
  CbiBusinessRelationshipsCriteria,
  CbiChatInput,
  CbiCredits,
  CbiFirmographicsCriteria,
  CbiOrgLookupCriteria,
  CbiOrgLookupPage,
  CbiOrgTransactionCriteria,
  CbiPaginationCriteria,
  CbiRagInput,
  CbiReadyPayload,
  CbiRequestKind,
  CbiRequestOptions,
  CbiRequestOutcome,
  CbiRequestSummary,
  CbiRequestTicket,
  CbiSession,
} from "./types";
import TYPES_CODE from "./types.txt";
import CBINSIGHTS_LOGO_SVG from "./cbinsights-logo.svg";
import CBI_ACCOUNT_CONFIGURATOR_HTML from "./generated/account-configurator-ui.txt";
import type { CbiAccountConfiguratorRpc } from "./configurator/account-configurator-types";

// ---------------------------------------------------------------------------
// Environment & constants

type Env = Cloudflare.Env & {
  BASE_URL?: string;
  CBINSIGHTS_API_BASE_URL?: string;
};

type ConnectAttempt = {
  reconnect?: true;
  startedUnder?: string;
};

type StoredIdentity = {
  displayName: string;
  uniqueName: string;
};

/**
 * CB Insights API v2 credentials persisted in `CredentialCoordinator`.
 * `clientId` and `clientSecret` mint fresh Bearer JWTs via `POST /v2/authorize` whenever the
 * cached `accessToken` expires or returns 401.
 */
type StoredGrant = {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  accessTokenExpiresAt: number;
  identity: StoredIdentity;
};

type ReconnectStage = {
  grant: StoredGrant;
  startedUnder: string;
};

type CbiAccess = {
  accessToken: string;
  clientId: string;
  identity: string;
  generation: string;
};

type CbiGatekeeperImplProps = {
  userObjectId: string;
};

type ExplicitObservation = ObservationDescription & { subresources: string[] };

/** Refresh cached JWTs 5 minutes before expiry. */
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/** Deterministic paid datasets are cached per connection generation for 24 hours. */
const DATASET_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Max cached dataset entries retained in DO KV per binding (oldest evicted). */
const MAX_CACHED_DATASETS = 128;

/** Max resolved ticket results retained in DO KV per binding (oldest evicted). */
const MAX_STORED_RESULTS = 200;

const CBINSIGHTS_LOGO_URL = `data:image/svg+xml,${encodeURIComponent(CBINSIGHTS_LOGO_SVG)}`;

const ACCOUNT_URL = "https://app.cbinsights.com/";

const ACCOUNT_RESOURCE: SupportedResource = {
  id: "account",
  urlPattern: "https://*",
  title: "CB Insights Account",
  description:
    "Whole-account CB Insights API access: free credit checks and organization lookups, plus " +
    "credit-gated datasets (firmographics, funding, investments, exits, relationships, leadership, " +
    "Mosaic scores, strategy maps, scouting reports, ChatCBI, and RAG).",
  icon: { url: CBINSIGHTS_LOGO_URL },
};

const SUPPORTED_RESOURCES: SupportedResource[] = [ACCOUNT_RESOURCE];

const CONNECT_FORM_TITLE = "Connect CB Insights";
const CONNECT_FORM_INTRO =
  "Enter your CB Insights API v2 Client ID and Client Secret from your CB Insights API credentials page.";
const CONNECT_FORM_FIELDS = [
  { name: "clientId", label: "Client ID", placeholder: "Your CB Insights API Client ID" },
  { name: "clientSecret", label: "Client Secret", secret: true, placeholder: "Your CB Insights API Client Secret" },
] as const;

function getBaseUrl(env: Env): string {
  return stripTrailingSlashes(env.BASE_URL ?? "http://localhost:8787/gatekeeper/cbinsights");
}

function getBasePath(env: Env): string {
  const path = new URL(getBaseUrl(env)).pathname;
  return path === "/" ? "" : path;
}

function getApiBaseUrl(env: Env): string {
  return stripTrailingSlashes(env.CBINSIGHTS_API_BASE_URL ?? DEFAULT_CBI_API_BASE_URL);
}

/** Formats the canonical subresource ID for a CB Insights client (`client/<encodedClientId>`). */
export function formatClientSubresourceId(clientId: string): string {
  if (!clientId) throw new Error("CB Insights clientId cannot be empty.");
  return formatSubresourceId({ fragments: [{ name: "client", id: clientId }] });
}

/** Strictly parses and validates a CB Insights subresource ID (`client/<clientId>`). */
export function parseClientSubresourceId(subresourceId: string): string {
  const parsed = parseSubresourceId(subresourceId);
  if (
    !parsed
    || parsed.fragments.length !== 1
    || parsed.fragments[0].name !== "client"
    || parsed.fragments[0].id.length === 0
    || formatClientSubresourceId(parsed.fragments[0].id) !== subresourceId
  ) {
    throw new Error(`Invalid CB Insights subresource ID: ${JSON.stringify(subresourceId)}`);
  }
  return parsed.fragments[0].id;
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
      return htmlResponse(errorPageHtml("Not found", "Unknown CB Insights gatekeeper path."), 404);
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

    // POST /<doId>/credentials — validate pasted credentials live and finish handoff.
    if (path.length === 2 && path[0].length === 64 && path[1] === "credentials") {
      const form = await readConnectForm(req, { origin: baseUrl });
      if (form instanceof Response) return form;

      const doId = path[0];
      const submittedNonce = form.get(CONNECT_FORM_NONCE_FIELD) ?? "";
      const clientId = (form.get("clientId") ?? "").trim();
      const clientSecret = (form.get("clientSecret") ?? "").trim();

      const stub = ctx.exports.UserAccount.get(ctx.exports.UserAccount.idFromString(doId));
      const result = await stub.submitCredentials(submittedNonce, clientId, clientSecret);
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

    return htmlResponse(errorPageHtml("Not found", "Unknown CB Insights gatekeeper endpoint."), 404);
  },
};

// ---------------------------------------------------------------------------
// Vendor

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "CB Insights",
      url: "https://www.cbinsights.com",
      logo: { url: CBINSIGHTS_LOGO_URL },
      color: "#0B2D5C",
      tagline: "Private-company intelligence, funding, Mosaic scores & ChatCBI",
      description:
        "Connect your CB Insights API account so Cloudflare OS can check credit balances and look " +
        "up organizations for free, and request credit-gated datasets — firmographics, funding " +
        "rounds, investments, exits, business relationships, leadership, Mosaic scores, strategy " +
        "maps, scouting reports, ChatCBI, and RAG — with explicit approval before spending credits.",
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
// UserAccount DO — stores pasted CB Insights API credentials & mints Bearer tokens.

type SubmitCredentialsResult =
  | { kind: "handoff"; handoff: ConnectHandoff }
  | { kind: "retry"; error: string }
  | { kind: "expired" };

@validateRpc()
export class UserAccount extends DurableObject<Env> {
  readonly #creds = new CredentialCoordinator<StoredGrant>(this.ctx.storage.kv, {
    expiresAt: grant => grant.accessTokenExpiresAt,
    refreshSkewMs: TOKEN_REFRESH_BUFFER_MS,
    vendorId: "cbinsights",
  });

  readonly #refresh = async (current: StoredGrant): Promise<StoredGrant> => {
    try {
      const minted = await authorizeClient(
        current.clientId,
        current.clientSecret,
        getApiBaseUrl(this.env),
      );
      return {
        ...current,
        accessToken: minted.accessToken,
        accessTokenExpiresAt: minted.accessTokenExpiresAt,
      };
    } catch (error) {
      if (error instanceof CbiApiError && (error.status === 401 || error.status === 403)) {
        throw new CredentialsExpiredError(
          "CB Insights rejected the stored API credentials. Please reconnect the account.",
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
   * Validates pasted `{ clientId, clientSecret }` live against CB Insights (`/v2/authorize` +
   * free `/v2/credits`) before claiming the form nonce, so typos can be retried cleanly.
   */
  async submitCredentials(
    submittedNonce: string,
    clientId: string,
    clientSecret: string,
  ): Promise<SubmitCredentialsResult> {
    const kv = this.ctx.storage.kv;
    if (peekOAuth<ConnectAttempt>(kv, submittedNonce, Date.now()) === null) {
      return { kind: "expired" };
    }
    if (!clientId || !clientSecret) {
      return { kind: "retry", error: "Enter both your CB Insights Client ID and Client Secret." };
    }

    const apiBase = getApiBaseUrl(this.env);
    let minted: { accessToken: string; accessTokenExpiresAt: number };
    try {
      minted = await authorizeClient(clientId, clientSecret, apiBase);
      // Verify the freshly minted token works against the free credits endpoint.
      const api = new CbiApi(async () => minted.accessToken, apiBase);
      try {
        await api.getCredits();
      } catch (err) {
        // 403 on /v2/credits can occur when neither contract nor org-credits view is enabled;
        // 401 means the token itself is not accepted.
        if (!(err instanceof CbiApiError && err.status === 403)) {
          throw err;
        }
      }
    } catch (error) {
      if (peekOAuth<ConnectAttempt>(kv, submittedNonce, Date.now()) === null) {
        return { kind: "expired" };
      }
      if (error instanceof CbiApiError && (error.status === 401 || error.status === 403)) {
        return {
          kind: "retry",
          error: "CB Insights rejected those credentials. Check your Client ID and Client Secret and try again.",
        };
      }
      return {
        kind: "retry",
        error: "Could not verify those credentials with CB Insights right now. Please try again.",
      };
    }

    const attempt = claimOAuth<ConnectAttempt>(kv, submittedNonce, Date.now());
    if (attempt === null) return { kind: "expired" };

    const callback = kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (!callback) {
      return { kind: "expired" };
    }

    const startedUnder = attempt.startedUnder ?? this.#creds.connectionGeneration();
    const storedGrant: StoredGrant = {
      clientId,
      clientSecret,
      accessToken: minted.accessToken,
      accessTokenExpiresAt: minted.accessTokenExpiresAt,
      identity: {
        displayName: formatClientDisplayName(clientId),
        uniqueName: clientId,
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
    if (!staged) throw new Error("No CB Insights reconnect is awaiting confirmation. Please try again.");
    try {
      this.#creds.connect(staged.grant, { ifGeneration: staged.startedUnder });
      clearCredentialExpiryLatch(this.ctx.storage.kv);
    } catch (error) {
      if (isConnectionSuperseded(error)) {
        throw new Error("This CB Insights account's connection changed. Please reconnect again.", { cause: error });
      }
      throw error;
    }
  }

  /** Returns a current Bearer token, the pinned `clientId`, credential identity, and generation. */
  async getAccess(): Promise<CbiAccess> {
    const { creds, identity, generation } = await this.#creds.snapshot(this.#refresh, { notify: this.#notify });
    return {
      accessToken: creds.accessToken,
      clientId: creds.clientId,
      identity,
      generation,
    };
  }

  /**
   * Adjudicates a 401 from a CB Insights data endpoint by minting a fresh Bearer token via
   * `POST /v2/authorize`. Returns `"superseded"` if a fresh token (or reconnect) is ready, or
   * `"expired"` if CB Insights rejected the stored credentials and the Workshop was notified.
   */
  async adjudicateUnauthorized(rejectedIdentity: string): Promise<"superseded" | "expired" | "unavailable"> {
    return this.#creds.adjudicateRejection(rejectedIdentity, {
      refresh: this.#refresh,
      notify: this.#notify,
    });
  }

  /** Current connection generation without triggering a token refresh (or null if disconnected). */
  async getConnectionGeneration(): Promise<string | null> {
    return this.#creds.stored() ? this.#creds.connectionGeneration() : null;
  }

  /** Pinned `clientId` if connected, or null if disconnected. */
  async getClientId(): Promise<string | null> {
    return this.#creds.stored()?.clientId ?? null;
  }

  async getIdentity(): Promise<StoredIdentity | null> {
    return this.#creds.stored()?.identity ?? null;
  }

  /**
   * Verifies that this collaborator's CB Insights connection is currently live against CB Insights
   * (via free `GET /v2/credits`, retrying once with a fresh `/v2/authorize` on 401), then checks
   * whether each requested `clientId` matches this account's pinned `clientId`.
   *
   * Throws when this account is disconnected, credentials are expired/revoked, or CB Insights
   * cannot be reached so the Workshop fails closed rather than treating an outage as a denial.
   */
  async checkClientAccess(clientIds: string[]): Promise<boolean[]> {
    let access = await this.getAccess();
    const apiBase = getApiBaseUrl(this.env);

    const probe = async (token: string): Promise<void> => {
      const api = new CbiApi(async () => token, apiBase);
      try {
        await api.getCredits();
      } catch (err) {
        // 403 from /v2/credits can indicate missing credits view while the token is valid.
        if (err instanceof CbiApiError && err.status === 403) return;
        throw err;
      }
    };

    try {
      await probe(access.accessToken);
    } catch (err) {
      if (err instanceof CbiApiError && err.status === 401) {
        const verdict = await this.adjudicateUnauthorized(access.identity);
        if (verdict === "expired") {
          throw new CredentialsExpiredError("CB Insights credentials have expired. Please reconnect the account.");
        }
        if (verdict === "unavailable") throw err;
        access = await this.getAccess();
        await probe(access.accessToken);
      } else {
        throw err;
      }
    }

    return clientIds.map(id => id === access.clientId);
  }

  async noteCredentialsExpired(): Promise<void> {
    await notifyCredentialsExpiredOnce(
      this.ctx.storage.kv,
      this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback"),
      "cbinsights",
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
// GatekeeperUserImpl & CbiVerifier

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
      displayName: identity?.displayName ?? "CB Insights Account",
      uniqueName: identity?.uniqueName,
      avatar: { url: CBINSIGHTS_LOGO_URL },
    };
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    return null;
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
    const props: CbiGatekeeperImplProps = { userObjectId: this.ctx.props.userObjectId };
    return { class: this.ctx.exports.CbiGatekeeperImpl({ props }), resource: ACCOUNT_RESOURCE };
  }

  async startResourceConfigurator(resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    if (resourceUrlPattern !== ACCOUNT_RESOURCE.urlPattern) {
      throw new Error(`Unsupported CB Insights resource configurator type: ${resourceUrlPattern}`);
    }
    return {
      iframeHtml: CBI_ACCOUNT_CONFIGURATOR_HTML,
      ui: new RpcStub(new CbiAccountConfiguratorUI()),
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
    return this.ctx.exports.CbiVerifier({ props: { userObjectId: this.ctx.props.userObjectId } });
  }
}

type CbiVerifierRpc = {
  checkClientAccess(clientIds: string[]): Promise<boolean[]>;
};

@validateRpc()
export class CbiVerifier extends WorkerEntrypoint<Env, GatekeeperUserImplProps>
  implements GatekeeperUserVerifier, CbiVerifierRpc {
  async checkClientAccess(clientIds: string[]): Promise<boolean[]> {
    const account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId),
    );
    return account.checkClientAccess(clientIds);
  }
}

const verifyCbiObserverAccess = observerAccessVerifier<CbiVerifierRpc>({
  hasCollectionAccess: (verifier, subresources) => {
    const clientIds = subresources.map(parseClientSubresourceId);
    return verifier.checkClientAccess(clientIds);
  },
});

// ---------------------------------------------------------------------------
// Resource configurator

class CbiAccountConfiguratorUI extends RpcTarget implements CbiAccountConfiguratorRpc {
  async resourceUrl(): Promise<string> {
    return ACCOUNT_URL;
  }
}

// ---------------------------------------------------------------------------
// Durable storage helpers: dataset cache + claim-check result store

type CachedDatasetEntry = {
  kind: CbiRequestKind;
  summary: string;
  data: unknown;
  clientId: string;
  generation: string;
  fetchedAt: string;
  fetchedAtMs: number;
};

const DATASET_PREFIX = "cbi:ds:";

class DatasetCacheStore {
  readonly #kv: SyncKvStorage;

  constructor(kv: SyncKvStorage) {
    this.#kv = kv;
  }

  getFresh(cacheKey: string, generation: string, now = Date.now()): CachedDatasetEntry | null {
    const entry = this.#kv.get<CachedDatasetEntry>(`${DATASET_PREFIX}${cacheKey}`);
    if (!entry) return null;
    if (entry.generation !== generation) return null;
    if (now - entry.fetchedAtMs >= DATASET_CACHE_TTL_MS) return null;
    return entry;
  }

  put(cacheKey: string, entry: CachedDatasetEntry): void {
    this.#kv.put(`${DATASET_PREFIX}${cacheKey}`, entry);
    this.#prune();
  }

  #prune(): void {
    const entries: Array<{ key: string; fetchedAtMs: number }> = [];
    for (const [key, value] of this.#kv.list<CachedDatasetEntry>({ prefix: DATASET_PREFIX })) {
      entries.push({ key, fetchedAtMs: value.fetchedAtMs });
    }
    if (entries.length <= MAX_CACHED_DATASETS) return;
    entries.sort((a, b) => a.fetchedAtMs - b.fetchedAtMs);
    for (const stale of entries.slice(0, entries.length - MAX_CACHED_DATASETS)) {
      this.#kv.delete(stale.key);
    }
  }
}

type StoredTicketResult =
  | {
      status: "ready";
      actionId: number;
      kind: CbiRequestKind;
      summary: string;
      data: unknown;
      fetchedAt: string;
      recordedAtMs: number;
      creditsCost?: number;
      creditsRemaining?: number;
      clientId: string;
    }
  | {
      status: "rejected";
      actionId: number;
      kind: CbiRequestKind;
      summary: string;
      recordedAtMs: number;
      clientId: string;
    }
  | {
      status: "failed";
      actionId: number;
      kind: CbiRequestKind;
      summary: string;
      error: string;
      httpStatus?: number;
      outcomeUnknown?: boolean;
      recordedAtMs: number;
      clientId: string;
    };

const RESULT_PREFIX = "cbi:res:";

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
// Authenticated CB Insights API invocation helper (with single 401 retry)

async function callCbi<T>(
  account: DurableObjectStub<UserAccount>,
  apiBaseUrl: string,
  fn: (api: CbiApi, access: CbiAccess) => Promise<T>,
  expectedGeneration?: string,
): Promise<{ result: T; access: CbiAccess }> {
  let access = await account.getAccess();
  if (expectedGeneration !== undefined && access.generation !== expectedGeneration) {
    throw new ActionApplyError("The CB Insights account connection changed after this request was submitted.");
  }
  try {
    const api = new CbiApi(async () => access.accessToken, apiBaseUrl);
    const result = await fn(api, access);
    return { result, access };
  } catch (error) {
    if (error instanceof CbiApiError && error.isUnauthorized) {
      const verdict = await account.adjudicateUnauthorized(access.identity);
      if (verdict === "expired") {
        throw new CredentialsExpiredError("CB Insights credentials have expired. Please reconnect the account.");
      }
      if (verdict === "unavailable") throw error;
      access = await account.getAccess();
      if (expectedGeneration !== undefined && access.generation !== expectedGeneration) {
        throw new ActionApplyError("The CB Insights account connection changed after this request was submitted.");
      }
      const api = new CbiApi(async () => access.accessToken, apiBaseUrl);
      const result = await fn(api, access);
      return { result, access };
    }
    throw error;
  }
}

async function dispatchPaidCall<K extends CbiRequestKind>(
  api: CbiApi,
  kind: K,
  payload: CbiActionMap[K],
): Promise<CbiCallResult<unknown>> {
  switch (kind) {
    case "firmographics":
      return api.getFirmographics((payload as CbiActionMap["firmographics"]).criteria);
    case "fundings": {
      const p = payload as CbiActionMap["fundings"];
      return api.getFundings(p.orgId, p.criteria);
    }
    case "investments": {
      const p = payload as CbiActionMap["investments"];
      return api.getInvestments(p.orgId, p.criteria);
    }
    case "portfolioExits": {
      const p = payload as CbiActionMap["portfolioExits"];
      return api.getPortfolioExits(p.orgId, p.criteria);
    }
    case "businessRelationships": {
      const p = payload as CbiActionMap["businessRelationships"];
      return api.getBusinessRelationships(p.orgId, p.criteria);
    }
    case "managementAndBoard": {
      const p = payload as CbiActionMap["managementAndBoard"];
      return api.getManagementAndBoard(p.orgId, p.criteria);
    }
    case "outlook":
      return api.getOutlook((payload as CbiActionMap["outlook"]).orgId);
    case "mosaicHistory":
      return api.getMosaicHistory((payload as CbiActionMap["mosaicHistory"]).orgId);
    case "commercialMaturityHistory":
      return api.getCommercialMaturityHistory((payload as CbiActionMap["commercialMaturityHistory"]).orgId);
    case "exitProbabilityHistory":
      return api.getExitProbabilityHistory((payload as CbiActionMap["exitProbabilityHistory"]).orgId);
    case "fundingWindow":
      return api.getFundingWindow((payload as CbiActionMap["fundingWindow"]).orgId);
    case "revenueByYear":
      return api.getRevenueByYear((payload as CbiActionMap["revenueByYear"]).orgId);
    case "strategyMap":
      return api.getStrategyMap((payload as CbiActionMap["strategyMap"]).orgId);
    case "scoutingReport":
      return api.getScoutingReport((payload as CbiActionMap["scoutingReport"]).orgId);
    case "chatCbi":
      return api.askChatCbi((payload as CbiActionMap["chatCbi"]).input);
    case "rag":
      return api.queryRag((payload as CbiActionMap["rag"]).input);
    default: {
      const neverKind: never = kind;
      throw new Error(`Unsupported CB Insights request kind: ${String(neverKind)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Ticket ID formatting

const ACTION_TICKET_PREFIX = "action:";
const CACHE_TICKET_PREFIX = "cache:";

function formatActionTicketId(actionId: number): string {
  return `${ACTION_TICKET_PREFIX}${actionId}`;
}

function formatCacheTicketId(cacheKey: string): string {
  return `${CACHE_TICKET_PREFIX}${cacheKey}`;
}

function parseTicketId(
  ticket: CbiRequestTicket | string,
): { kind: "action"; actionId: number; rawId: string }
  | { kind: "cache"; cacheKey: string; rawId: string }
  | { kind: "unknown"; rawId: string } {
  const rawId = typeof ticket === "string" ? ticket : ticket?.id;
  if (typeof rawId !== "string" || rawId.length === 0) {
    return { kind: "unknown", rawId: String(rawId ?? "") };
  }
  if (rawId.startsWith(ACTION_TICKET_PREFIX)) {
    const id = Number(rawId.slice(ACTION_TICKET_PREFIX.length));
    if (Number.isInteger(id) && id > 0) return { kind: "action", actionId: id, rawId };
  }
  if (rawId.startsWith(CACHE_TICKET_PREFIX)) {
    const key = rawId.slice(CACHE_TICKET_PREFIX.length);
    if (key.length > 0) return { kind: "cache", cacheKey: key, rawId };
  }
  return { kind: "unknown", rawId };
}

// ---------------------------------------------------------------------------
// CbiGatekeeperImpl DO — per-Gadget binding with branch-aware ActionJournal.

@validateRpc()
export class CbiGatekeeperImpl extends DurableObject<Env, CbiGatekeeperImplProps>
  implements Gatekeeper<CbiSession> {

  readonly #journal: ActionJournal<CbiTaggedAction>;
  readonly #actions: BoundActionSet<CbiActionMap>;
  readonly #cache: DatasetCacheStore;
  readonly #results: ResultStore;

  constructor(ctx: DurableObjectState<CbiGatekeeperImplProps>, env: Env) {
    super(ctx, env);
    this.#journal = new ActionJournal<CbiTaggedAction>(ctx.storage.kv, { namespace: "cbinsights" });
    this.#cache = new DatasetCacheStore(ctx.storage.kv);
    this.#results = new ResultStore(ctx.storage.kv);

    const host: CbiActionHost = {
      executePaidRequest: (actionId, kind, payload, actionCtx) =>
        this.#executePaidRequest(actionId, kind, payload, actionCtx),
      recordRejected: async (actionId, kind, payload) => {
        this.#results.put({
          status: "rejected",
          actionId,
          kind,
          summary: payload.summary,
          recordedAtMs: Date.now(),
          clientId: payload.clientId,
        });
      },
    };
    this.#actions = CBI_ACTIONS.bind(this.#journal, host);
  }

  #userAccount(): DurableObjectStub<UserAccount> {
    return this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
  }

  async #executePaidRequest<K extends CbiRequestKind>(
    actionId: number,
    kind: K,
    payload: CbiActionMap[K],
    actionCtx: ActionContext,
  ): Promise<void> {
    const account = this.#userAccount();
    const apiBase = getApiBaseUrl(this.env);

    // Ensure the account is still connected under the same generation before spending credits.
    const expectedGeneration = actionCtx.fence?.generation;
    let callResult: CbiCallResult<unknown>;
    let access: CbiAccess;
    try {
      const executed = await callCbi(
        account,
        apiBase,
        api => dispatchPaidCall(api, kind, payload),
        expectedGeneration,
      );
      callResult = executed.result;
      access = executed.access;
    } catch (error) {
      if (error instanceof ActionApplyError) {
        this.#results.put({
          status: "failed",
          actionId,
          kind,
          summary: payload.summary,
          error: error.message,
          recordedAtMs: Date.now(),
          clientId: payload.clientId,
        });
        throw error;
      }
      if (error instanceof CredentialsExpiredError) {
        // Credentials failed before any paid call was accepted — leave retryable once reconnected
        // (and if reconnected, the generation fence cleanly retires the stale action).
        throw error;
      }
      if (error instanceof CbiApiError && [400, 403, 404, 422, 424].includes(error.status)) {
        this.#results.put({
          status: "failed",
          actionId,
          kind,
          summary: payload.summary,
          error: error.message,
          httpStatus: error.status,
          recordedAtMs: Date.now(),
          clientId: payload.clientId,
        });
        throw new ActionApplyError(error.message);
      }
      // 429, 5xx, or network/timeout after dispatching a paid request: CB Insights may have already
      // processed the request and deducted credits. Never auto-replay.
      const message = error instanceof Error ? error.message : String(error);
      const httpStatus = error instanceof CbiApiError ? error.status : undefined;
      this.#results.put({
        status: "failed",
        actionId,
        kind,
        summary: payload.summary,
        error: message,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        outcomeUnknown: true,
        recordedAtMs: Date.now(),
        clientId: payload.clientId,
      });
      throw new ActionOutcomeUnknownError(
        `CB Insights request failed with uncertain outcome (${message}). Check your CB Insights credits before retrying.`,
      );
    }

    const fetchedAtMs = Date.now();
    const fetchedAt = new Date(fetchedAtMs).toISOString();

    this.#results.put({
      status: "ready",
      actionId,
      kind,
      summary: payload.summary,
      data: callResult.data,
      fetchedAt,
      recordedAtMs: fetchedAtMs,
      ...(callResult.creditsCost !== undefined ? { creditsCost: callResult.creditsCost } : {}),
      ...(callResult.creditsRemaining !== undefined ? { creditsRemaining: callResult.creditsRemaining } : {}),
      clientId: access.clientId,
    });

    if (isCacheableKind(kind) && payload.cacheKey) {
      this.#cache.put(payload.cacheKey, {
        kind,
        summary: payload.summary,
        data: callResult.data,
        clientId: access.clientId,
        generation: access.generation,
        fetchedAt,
        fetchedAtMs,
      });
    }
  }

  async describe(): Promise<ResourceDescription> {
    const identity = await this.#userAccount().getIdentity();
    return {
      url: ACCOUNT_URL,
      title: identity?.displayName ?? "CB Insights Account",
      snippet:
        "Whole-account CB Insights access: free credit checks & org lookup, plus credit-gated " +
        "firmographics, funding, exits, leadership, Mosaic scores, strategy maps, scouting reports, ChatCBI, and RAG.",
      suggestedBindingName: "CBINSIGHTS",
      tsType: "CbiSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#actions.autoApprovableKinds();
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView): Promise<CbiSession> {
    const kept = approvalQueue.dup();
    const view: BranchView = branch ?? { branch: null };
    let actionSession: ActionSession<CbiActionMap>;
    try {
      actionSession = await this.#actions.session(kept, view);
    } catch (error) {
      kept[Symbol.dispose]();
      throw error;
    }
    return new CbiSessionImpl({
      account: this.#userAccount(),
      apiBaseUrl: getApiBaseUrl(this.env),
      queue: kept,
      actionSession,
      journal: this.#journal,
      cache: this.#cache,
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
    throw new Error("CB Insights credit-consuming actions cannot be reverted.");
  }

  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    for (const id of subresources) parseClientSubresourceId(id);
    return verifyCbiObserverAccess(observers, subresources);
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
// CbiSessionImpl — session capability exposed to Gadgets and agents.

type CbiSessionDeps = {
  account: DurableObjectStub<UserAccount>;
  apiBaseUrl: string;
  queue: RpcStub<ApprovalQueue>;
  actionSession: ActionSession<CbiActionMap>;
  journal: ActionJournal<CbiTaggedAction>;
  cache: DatasetCacheStore;
  results: ResultStore;
};

@validateRpc()
export class CbiSessionImpl extends RpcTarget implements CbiSession {
  readonly #deps: CbiSessionDeps;

  constructor(deps: CbiSessionDeps) {
    super();
    this.#deps = deps;
  }

  async #authorizeObservation(description: ExplicitObservation): Promise<void> {
    await this.#deps.queue.authorizeObservation(description);
  }

  #clientSubresources(clientId: string): string[] {
    return [formatClientSubresourceId(clientId)];
  }

  /** Fetches live credit balance via free `GET /v2/credits` for approval-card context (best-effort). */
  async #peekCreditBalance(access: CbiAccess): Promise<string> {
    try {
      const api = new CbiApi(async () => access.accessToken, this.#deps.apiBaseUrl);
      const credits = await api.getCredits();
      return formatCreditBalance(credits);
    } catch {
      return formatCreditBalance(null);
    }
  }

  /**
   * Common submission path for all 16 paid CB Insights endpoints:
   * 1. Reads live connection (`accessToken`, `clientId`, `generation`).
   * 2. If cacheable and not bypassed, checks DO KV cache for a fresh entry under the same generation;
   *    on hit, authorizes observation and returns an immediately ready cache ticket (0 credits).
   * 3. On miss, reads live credit balance via free `/v2/credits` and submits an `await-decision`
   *    action fenced to `access.generation`, returning a pending ticket.
   */
  async #queueOrCache<K extends CbiRequestKind>(
    kind: K,
    summary: string,
    cacheInput: unknown,
    options: CbiRequestOptions | undefined,
    buildPayload: (base: {
      summary: string;
      estimatedCredits: number;
      estimatedCostText: string;
      creditBalanceText: string;
      clientId: string;
      cacheKey?: string;
    }) => CbiActionMap[K],
    costDetails?: { criteria?: CbiFirmographicsCriteria },
  ): Promise<CbiRequestTicket> {
    const access = await this.#deps.account.getAccess();
    const cacheable = isCacheableKind(kind);
    const cacheKey = cacheable ? await computeDatasetCacheKey(kind, cacheInput) : undefined;

    if (cacheKey && !options?.bypassCache) {
      const cached = this.#deps.cache.getFresh(cacheKey, access.generation);
      if (cached) {
        await this.#authorizeObservation({
          title: `CB Insights cache check: ${escapeObservationValue(summary)}`,
          description: `Matched cached CB Insights ${escapeObservationValue(kind)} result (0 credits).`,
          subresources: this.#clientSubresources(cached.clientId),
        });
        return {
          id: formatCacheTicketId(cacheKey),
          kind,
          summary: cached.summary,
          estimatedCredits: 0,
          ready: true,
        };
      }
    }

    const { estimatedCredits, estimatedCostText } = estimateRequestCost(kind, costDetails);
    const creditBalanceText = await this.#peekCreditBalance(access);
    const payload = buildPayload({
      summary,
      estimatedCredits,
      estimatedCostText,
      creditBalanceText,
      clientId: access.clientId,
      ...(cacheKey ? { cacheKey } : {}),
    });

    const actionId = await this.#deps.actionSession.submit(kind, payload, {
      fence: { generation: access.generation },
    });

    return {
      id: formatActionTicketId(actionId),
      kind,
      summary,
      estimatedCredits,
      ready: false,
    };
  }

  // -------------------------------------------------------------------------
  // Free calls (0 credits)
  // -------------------------------------------------------------------------

  async getCredits(): Promise<CbiCredits> {
    const { result, access } = await callCbi(
      this.#deps.account,
      this.#deps.apiBaseUrl,
      api => api.getCredits(),
    );
    await this.#authorizeObservation({
      title: "CB Insights credit balance",
      description: `Read CB Insights credit balance: ${escapeObservationValue(formatCreditBalance(result))}.`,
      subresources: this.#clientSubresources(access.clientId),
    });
    return result;
  }

  async lookupOrganizations(criteria: CbiOrgLookupCriteria): Promise<CbiOrgLookupPage> {
    const hasFilter = (Array.isArray(criteria.names) && criteria.names.length > 0)
      || (Array.isArray(criteria.urls) && criteria.urls.length > 0)
      || (typeof criteria.profileUrl === "string" && criteria.profileUrl.trim().length > 0)
      || (typeof criteria.nextPageToken === "string" && criteria.nextPageToken.trim().length > 0);
    if (!hasFilter) {
      throw new Error("lookupOrganizations requires at least one of names, urls, profileUrl, or nextPageToken.");
    }

    const { result, access } = await callCbi(
      this.#deps.account,
      this.#deps.apiBaseUrl,
      api => api.lookupOrganizations(criteria),
    );
    await this.#authorizeObservation({
      title: "CB Insights organization lookup",
      description: `Looked up organizations in CB Insights (${result.orgs.length} returned on this page).`,
      subresources: this.#clientSubresources(access.clientId),
    });
    return result;
  }

  // -------------------------------------------------------------------------
  // Ticket inspection (0 credits)
  // -------------------------------------------------------------------------

  async getRequestResult(ticket: CbiRequestTicket | string): Promise<CbiRequestOutcome> {
    const parsed = parseTicketId(ticket);
    const access = await this.#deps.account.getAccess();

    if (parsed.kind === "cache") {
      const cached = this.#deps.cache.getFresh(parsed.cacheKey, access.generation);
      if (!cached) {
        await this.#authorizeObservation({
          title: "CB Insights request result",
          description: `Checked CB Insights cached ticket ${escapeObservationValue(parsed.rawId)} (expired or not found).`,
          subresources: this.#clientSubresources(access.clientId),
        });
        return { status: "not_found", id: parsed.rawId };
      }
      await this.#authorizeObservation({
        title: `CB Insights result: ${escapeObservationValue(cached.summary)}`,
        description: `Read cached CB Insights ${escapeObservationValue(cached.kind)} result (0 credits).`,
        subresources: this.#clientSubresources(cached.clientId),
      });
      return {
        status: "ready",
        id: parsed.rawId,
        kind: cached.kind,
        summary: cached.summary,
        fromCache: true,
        fetchedAt: cached.fetchedAt,
        creditsCost: 0,
        data: cached.data,
      } as CbiRequestOutcome;
    }

    if (parsed.kind === "action") {
      const stored = this.#deps.results.get(parsed.actionId);
      if (stored) {
        await this.#authorizeObservation({
          title: `CB Insights result: ${escapeObservationValue(stored.summary)}`,
          description: `Read CB Insights ${escapeObservationValue(stored.kind)} outcome (${stored.status}).`,
          subresources: this.#clientSubresources(stored.clientId),
        });
        if (stored.status === "ready") {
          return {
            status: "ready",
            id: parsed.rawId,
            kind: stored.kind,
            summary: stored.summary,
            fromCache: false,
            fetchedAt: stored.fetchedAt,
            ...(stored.creditsCost !== undefined ? { creditsCost: stored.creditsCost } : {}),
            ...(stored.creditsRemaining !== undefined ? { creditsRemaining: stored.creditsRemaining } : {}),
            data: stored.data,
          } as CbiRequestOutcome;
        }
        if (stored.status === "rejected") {
          return {
            status: "rejected",
            id: parsed.rawId,
            kind: stored.kind,
            summary: stored.summary,
          };
        }
        return {
          status: "failed",
          id: parsed.rawId,
          kind: stored.kind,
          summary: stored.summary,
          error: stored.error,
          ...(stored.httpStatus !== undefined ? { httpStatus: stored.httpStatus } : {}),
          ...(stored.outcomeUnknown !== undefined ? { outcomeUnknown: stored.outcomeUnknown } : {}),
        };
      }

      const pendingEntry = this.#deps.actionSession.pending().find(entry => entry.id === parsed.actionId);
      if (pendingEntry) {
        await this.#authorizeObservation({
          title: `CB Insights pending request: ${escapeObservationValue(pendingEntry.action.payload.summary)}`,
          description: `Checked pending CB Insights ${escapeObservationValue(pendingEntry.action.kind)} ticket.`,
          subresources: this.#clientSubresources(pendingEntry.action.payload.clientId),
        });
        return {
          status: "pending",
          id: parsed.rawId,
          kind: pendingEntry.action.kind,
          summary: pendingEntry.action.payload.summary,
          estimatedCredits: pendingEntry.action.payload.estimatedCredits,
        };
      }

      // Check for a terminal failure recorded by the journal itself (e.g. fence mismatch).
      const record = this.#deps.journal.get(parsed.actionId);
      if (record?.state === "failed" && isViewVisible(this.#deps.actionSession.view, parsed.actionId, record.view)) {
        await this.#authorizeObservation({
          title: `CB Insights failed request: ${escapeObservationValue(record.action.payload.summary)}`,
          description: `Checked failed CB Insights ${escapeObservationValue(record.action.kind)} ticket.`,
          subresources: this.#clientSubresources(record.action.payload.clientId),
        });
        return {
          status: "failed",
          id: parsed.rawId,
          kind: record.action.kind,
          summary: record.action.payload.summary,
          error: record.error ?? "CB Insights request failed.",
          ...(record.outcome === "unknown" ? { outcomeUnknown: true } : {}),
        };
      }
    }

    await this.#authorizeObservation({
      title: "CB Insights request result",
      description: `Checked CB Insights ticket ${escapeObservationValue(parsed.rawId)} (not found).`,
      subresources: this.#clientSubresources(access.clientId),
    });
    return { status: "not_found", id: parsed.rawId };
  }

  async listRequests(): Promise<CbiRequestSummary[]> {
    const access = await this.#deps.account.getAccess();
    const pendingEntries = this.#deps.actionSession.pending();
    const resolved = this.#deps.results.listRecent();

    const subresources = new Set<string>([formatClientSubresourceId(access.clientId)]);
    const items: CbiRequestSummary[] = [];
    const seen = new Set<number>();

    for (const entry of pendingEntries) {
      seen.add(entry.id);
      subresources.add(formatClientSubresourceId(entry.action.payload.clientId));
      items.push({
        id: formatActionTicketId(entry.id),
        kind: entry.action.kind,
        summary: entry.action.payload.summary,
        status: "pending",
        estimatedCredits: entry.action.payload.estimatedCredits,
      });
    }

    for (const result of resolved) {
      if (seen.has(result.actionId)) continue;
      subresources.add(formatClientSubresourceId(result.clientId));
      if (result.status === "ready") {
        items.push({
          id: formatActionTicketId(result.actionId),
          kind: result.kind,
          summary: result.summary,
          status: "ready",
          ...(result.creditsCost !== undefined ? { creditsCost: result.creditsCost } : {}),
          fetchedAt: result.fetchedAt,
        });
      } else if (result.status === "rejected") {
        items.push({
          id: formatActionTicketId(result.actionId),
          kind: result.kind,
          summary: result.summary,
          status: "rejected",
        });
      } else {
        items.push({
          id: formatActionTicketId(result.actionId),
          kind: result.kind,
          summary: result.summary,
          status: "failed",
          error: result.error,
        });
      }
    }

    await this.#authorizeObservation({
      title: "CB Insights request list",
      description: `Listed ${items.length} CB Insights request(s) (${pendingEntries.length} pending).`,
      subresources: [...subresources],
    });
    return items;
  }

  // -------------------------------------------------------------------------
  // Credit-consuming dataset & AI requests
  // -------------------------------------------------------------------------

  async requestFirmographics(
    criteria: CbiFirmographicsCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket> {
    if (!criteria || typeof criteria !== "object" || Object.keys(criteria).length === 0) {
      throw new Error("requestFirmographics requires at least one filter field (such as orgIds, names, or sectors).");
    }
    const orgCount = Array.isArray(criteria.orgIds) && criteria.orgIds.length > 0 ? criteria.orgIds.length : undefined;
    const summary = orgCount !== undefined
      ? `CB Insights firmographics for ${orgCount} org ID${orgCount === 1 ? "" : "s"}`
      : `CB Insights firmographics screen (limit ${criteria.limit ?? 100})`;
    return this.#queueOrCache(
      "firmographics",
      summary,
      criteria,
      options,
      base => ({ ...base, criteria }),
      { criteria },
    );
  }

  async requestFundings(
    orgId: number,
    criteria?: CbiOrgTransactionCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "fundings",
      `CB Insights funding rounds for org ${id}`,
      { orgId: id, criteria: criteria ?? {} },
      options,
      base => ({ ...base, orgId: id, ...(criteria ? { criteria } : {}) }),
    );
  }

  async requestInvestments(
    orgId: number,
    criteria?: CbiOrgTransactionCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "investments",
      `CB Insights investments for org ${id}`,
      { orgId: id, criteria: criteria ?? {} },
      options,
      base => ({ ...base, orgId: id, ...(criteria ? { criteria } : {}) }),
    );
  }

  async requestPortfolioExits(
    orgId: number,
    criteria?: CbiOrgTransactionCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "portfolioExits",
      `CB Insights portfolio exits for org ${id}`,
      { orgId: id, criteria: criteria ?? {} },
      options,
      base => ({ ...base, orgId: id, ...(criteria ? { criteria } : {}) }),
    );
  }

  async requestBusinessRelationships(
    orgId: number,
    criteria?: CbiBusinessRelationshipsCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "businessRelationships",
      `CB Insights business relationships for org ${id}`,
      { orgId: id, criteria: criteria ?? {} },
      options,
      base => ({ ...base, orgId: id, ...(criteria ? { criteria } : {}) }),
    );
  }

  async requestManagementAndBoard(
    orgId: number,
    criteria?: CbiPaginationCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "managementAndBoard",
      `CB Insights management & board for org ${id}`,
      { orgId: id, criteria: criteria ?? {} },
      options,
      base => ({ ...base, orgId: id, ...(criteria ? { criteria } : {}) }),
    );
  }

  async requestOutlook(orgId: number, options?: CbiRequestOptions): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "outlook",
      `CB Insights outlook for org ${id}`,
      { orgId: id },
      options,
      base => ({ ...base, orgId: id }),
    );
  }

  async requestMosaicHistory(orgId: number, options?: CbiRequestOptions): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "mosaicHistory",
      `CB Insights Mosaic history for org ${id}`,
      { orgId: id },
      options,
      base => ({ ...base, orgId: id }),
    );
  }

  async requestCommercialMaturityHistory(orgId: number, options?: CbiRequestOptions): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "commercialMaturityHistory",
      `CB Insights commercial maturity history for org ${id}`,
      { orgId: id },
      options,
      base => ({ ...base, orgId: id }),
    );
  }

  async requestExitProbabilityHistory(orgId: number, options?: CbiRequestOptions): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "exitProbabilityHistory",
      `CB Insights exit probability history for org ${id}`,
      { orgId: id },
      options,
      base => ({ ...base, orgId: id }),
    );
  }

  async requestFundingWindow(orgId: number, options?: CbiRequestOptions): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "fundingWindow",
      `CB Insights funding window for org ${id}`,
      { orgId: id },
      options,
      base => ({ ...base, orgId: id }),
    );
  }

  async requestRevenueByYear(orgId: number, options?: CbiRequestOptions): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "revenueByYear",
      `CB Insights revenue by year for org ${id}`,
      { orgId: id },
      options,
      base => ({ ...base, orgId: id }),
    );
  }

  async requestStrategyMap(orgId: number, options?: CbiRequestOptions): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "strategyMap",
      `CB Insights strategy map for org ${id}`,
      { orgId: id },
      options,
      base => ({ ...base, orgId: id }),
    );
  }

  async requestScoutingReport(orgId: number, options?: CbiRequestOptions): Promise<CbiRequestTicket> {
    const id = requireValidOrgId(orgId);
    return this.#queueOrCache(
      "scoutingReport",
      `CB Insights scouting report for org ${id}`,
      { orgId: id },
      options,
      base => ({ ...base, orgId: id }),
    );
  }

  async askChatCbi(input: CbiChatInput): Promise<CbiRequestTicket> {
    if (!input || typeof input.message !== "string" || input.message.trim().length === 0) {
      throw new Error("askChatCbi requires a non-empty message.");
    }
    const cleanInput: CbiChatInput = {
      message: input.message,
      ...(input.chatID ? { chatID: input.chatID } : {}),
    };
    const preview = cleanInput.message.replace(/\s+/g, " ").trim().slice(0, 72);
    return this.#queueOrCache(
      "chatCbi",
      `Ask ChatCBI: "${preview}"`,
      null,
      undefined,
      base => ({ ...base, input: cleanInput }),
    );
  }

  async queryRag(input: CbiRagInput): Promise<CbiRequestTicket> {
    if (!input || typeof input.message !== "string" || input.message.trim().length === 0) {
      throw new Error("queryRag requires a non-empty message.");
    }
    const cleanInput: CbiRagInput = { message: input.message };
    const preview = cleanInput.message.replace(/\s+/g, " ").trim().slice(0, 72);
    return this.#queueOrCache(
      "rag",
      `Query CB Insights RAG: "${preview}"`,
      null,
      undefined,
      base => ({ ...base, input: cleanInput }),
    );
  }
}

function isViewVisible(viewer: BranchView, recordId: number, recordView?: BranchView): boolean {
  if (!recordView || recordView.branch === null) return true;
  if (recordView.branch === viewer.branch) return true;
  return viewer.ancestors?.some(a => a.branch === recordView.branch && recordId <= a.through) ?? false;
}

// Re-export CbiReadyPayload so TypeScript checks our types module is cleanly referenced.
export type { CbiReadyPayload };
