import { WorkerEntrypoint, DurableObject, RpcTarget, RpcStub } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import {
  GatekeeperUser,
  stripTrailingSlashes,
  GatekeeperUserVerifier,
  GatekeeperVendor as GatekeeperVendorIface,
  Gatekeeper,
  ResourceDescription,
  ApprovalQueue,
  ObservationDescription,
  VendorDescription,
  GatekeeperConnectCallback,
  GatekeeperConnectOptions,
  AccountDescription,
  ConnectHandoff,
  SupportedResource,
  ResourceConfiguratorFrame,
  workerVersionTag,
  type ActionDescription,
  type ActionKind,
  resourceTypeUrlPattern,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  itemCard, type CardTone, type ItemCardAttribute,
} from "@gadgets/gatekeeper-kit/action-card";
import {
  type ActionDescriptionBuilder, buildDescription, plainInline, type RenderedDescription,
} from "@gadgets/gatekeeper-kit/action-description";
import { KvTtlCache } from "@gadgets/gatekeeper-kit/cache";
import { connectHandoffPageHtml, htmlResponse } from "@gadgets/gatekeeper-kit/connect-pages";
import { commitStagedCredentials, stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import { clearCredentialExpiryLatch, notifyCredentialsExpiredOnce } from "@gadgets/gatekeeper-kit/credential-expiry";
import { mapLimit, observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import type {
  Cursor,
  LinearWorkspace,
  LinearTeam,
  LinearIssue,
  LinearWorkspaceMetadata,
  LinearTeamSummary,
  LinearTeamMetadata,
  LinearProjectSummary,
  LinearProjectRef,
  LinearCycleSummary,
  LinearIssueSummary,
  LinearIssueDetails,
  LinearComment,
  LinearUser,
  LinearLabel,
  LinearWorkflowState,
  LinearPriority,
  LinearStateCategory,
  LinearProjectStatus,
  LinearIssueFilter,
  LinearIssueSearch,
  LinearPageOptions,
  LinearCreateIssueOptions,
  LinearCreateLabelOptions,
} from "./types";
import TYPES_CODE from "./types.txt";
import LINEAR_LOGO_SVG from "./linear-logo.svg";
import {
  LinearApi,
  LinearApiError,
  buildAuthorizeUrl,
  exchangeAuthCode,
  refreshAccessToken,
  revokeToken,
  type LinearOAuthGrant,
  type RawIssue,
  type RawUser,
  type RawLabel,
  type RawWorkflowState,
  type RawTeam,
  type RawProject,
  type RawCycle,
  type RawComment,
  type RawOrganization,
  type RawConnection,
  type IssueCreateInput,
  type IssueUpdateInput,
} from "./linear-api";
import { autoApprovableKindsOf, autoApprovalOf } from "./linear-auto-approval";
import {
  LinearWorkspaceConfiguratorUI,
  LinearTeamConfiguratorUI,
  LinearIssueConfiguratorUI,
} from "./linear-configurators";
import LINEAR_WORKSPACE_CONFIGURATOR_HTML from "./generated/linear-workspace-configurator-ui.txt";
import LINEAR_TEAM_CONFIGURATOR_HTML from "./generated/linear-team-configurator-ui.txt";
import LINEAR_ISSUE_CONFIGURATOR_HTML from "./generated/linear-issue-configurator-ui.txt";
import { obsContext } from "./observability.js";
import {
  issueSubresourceId,
  parseLinearSubresource,
  teamSubresourceId,
  workspaceSubresourceId,
} from "./linear-subresources";

const VENDOR_ID = "linear";

const logger = obsContext.createLogger({
  component: "gatekeeper.linear", vendorId: VENDOR_ID,
});

const NONCE_BYTES = 32;
const INITIATION_NONCE_LIFETIME_MS = 10 * 60 * 1000;
const OAUTH_NONCE_LIFETIME_MS = 10 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 3600 * 1000;
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;
const METADATA_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 250;

// How long an account reuses an answer about its access to a workspace, team or issue, counted from
// when it started asking Linear. Linear doesn't say when access changes: a revoked grant is noticed
// only once the answer that allowed it expires, while a denial is kept briefly so that a new grant
// is noticed soon.
const SUBRESOURCE_ACCESS_ALLOWED_TTL_MS = 15 * 60_000;
const SUBRESOURCE_ACCESS_DENIED_TTL_MS = 15_000;
// How many of an account's uncached access answers it asks Linear for at once.
const SUBRESOURCE_ACCESS_CONCURRENCY = 4;

type Env = Cloudflare.Env & {
  BASE_URL?: string;
  CLIENT_ID?: string;
  CLIENT_SECRET?: string;
};

const OAUTH_SCOPES = ["read", "write"];

const WORKSPACE_RESOURCE: SupportedResource = {
  id: "workspace",
  urlPattern: "https://linear.app/:workspace",
  title: "Linear Workspace",
  description:
    "Read and manage every team and issue in a Linear workspace. This is the broadest option — " +
    "connect a single team or issue instead to limit what a Gadget can access.",
};

const TEAM_RESOURCE: SupportedResource = {
  id: "team",
  urlPattern: "https://linear.app/:workspace/team/:teamKey{/:rest}*",
  title: "Linear Team",
  description: "Read and manage the issues, labels, states, and cycles of a single Linear team.",
};

const ISSUE_RESOURCE: SupportedResource = {
  id: "issue",
  urlPattern: "https://linear.app/:workspace/issue/:issueId{/:rest}*",
  title: "Linear Issue",
  description: "Read and manage a single Linear issue and its comments.",
};

const SUPPORTED_RESOURCES: SupportedResource[] = [WORKSPACE_RESOURCE, TEAM_RESOURCE, ISSUE_RESOURCE];

const LINEAR_LOGO_URL = `data:image/svg+xml,${encodeURIComponent(LINEAR_LOGO_SVG)}`;

const INVALID_LINK_HTML = `<!DOCTYPE html>
<html lang="en">
  <head><meta charset="UTF-8"><title>Authorization Link Expired</title></head>
  <body style="font-family: system-ui, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f5f5f5;">
    <div style="max-width: 520px; padding: 2rem; background: white; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); text-align: center;">
      <h1 style="color: #d97706; font-size: 1.5rem;">Authorization Link Expired</h1>
      <p style="color: #555; line-height: 1.6;">This authorization link is invalid or has expired. Please return to Cloudflare OS and try again.</p>
      <button onclick="window.close()" style="padding: 0.5rem 1.5rem; background: #5e6ad2; color: white; border: none; border-radius: 4px; cursor: pointer;">Close</button>
    </div>
  </body>
</html>`;

const NOT_CONFIGURED_HTML = `<!DOCTYPE html>
<html lang="en">
  <head><meta charset="UTF-8"><title>Configuration Required</title></head>
  <body style="font-family: system-ui, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f5f5f5;">
    <div style="max-width: 520px; padding: 2rem; background: white; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); text-align: center;">
      <h1 style="color: #d97706; font-size: 1.5rem;">Linear Gatekeeper Not Configured</h1>
      <p style="color: #555; line-height: 1.6;">Please configure a Linear OAuth client ID and secret for this gatekeeper.</p>
    </div>
  </body>
</html>`;

// ---------------------------------------------------------------------------
// Small helpers

function hexEncode(bytes: Uint8Array): string {
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function generateNonce(): string {
  return hexEncode(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  return crypto.subtle.timingSafeEqual(bufA, bufB);
}

function badRequest(message: string): Response {
  return new Response(message, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function getBaseUrl(env: Env): string {
  return stripTrailingSlashes(env.BASE_URL ?? "http://localhost:8787/gatekeeper/linear");
}

function getBasePath(env: Env): string {
  const path = new URL(getBaseUrl(env)).pathname;
  return path === "/" ? "" : path;
}

function clampPageSize(size?: number): number {
  if (!size || size <= 0) return DEFAULT_PAGE_SIZE;
  return Math.min(Math.floor(size), MAX_PAGE_SIZE);
}

function snippet(text: string | null | undefined, fallback = ""): string {
  const trimmed = (text ?? "").replace(/\s+/g, " ").trim();
  if (!trimmed) return fallback;
  return trimmed.length > 140 ? `${trimmed.slice(0, 137)}...` : trimmed;
}

function disposeStub(stub: RpcStub<ApprovalQueue>): void {
  (stub as unknown as Disposable)[Symbol.dispose]();
}

// ---- value mapping ----

const PRIORITY_TO_NUM: Record<LinearPriority, number> = {
  none: 0, urgent: 1, high: 2, medium: 3, low: 4,
};
const NUM_TO_PRIORITY: LinearPriority[] = ["none", "urgent", "high", "medium", "low"];

function numToPriority(value: number): LinearPriority {
  return NUM_TO_PRIORITY[value] ?? "none";
}

const STATE_CATEGORIES: LinearStateCategory[] =
  ["triage", "backlog", "unstarted", "started", "completed", "canceled"];

function toStateCategory(type: string | null | undefined): LinearStateCategory {
  return STATE_CATEGORIES.includes(type as LinearStateCategory)
    ? (type as LinearStateCategory)
    : "backlog";
}

const PROJECT_STATUSES: LinearProjectStatus[] =
  ["backlog", "planned", "started", "paused", "completed", "canceled"];

function toProjectStatus(state: string | null | undefined): LinearProjectStatus {
  return PROJECT_STATUSES.includes(state as LinearProjectStatus)
    ? (state as LinearProjectStatus)
    : "backlog";
}

// ---- normalization (raw GraphQL -> public Session shapes) ----

function normUser(user: RawUser | null | undefined): LinearUser | null {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    displayName: user.displayName ?? undefined,
    email: user.email ?? undefined,
    avatarUrl: user.avatarUrl ?? undefined,
    active: user.active ?? true,
  };
}

function normLabel(label: RawLabel): LinearLabel {
  return { id: label.id, name: label.name, color: label.color ?? undefined };
}

function normState(state: RawWorkflowState): LinearWorkflowState {
  return {
    id: state.id,
    name: state.name,
    type: toStateCategory(state.type),
    color: state.color ?? undefined,
    position: state.position ?? undefined,
  };
}

function teamUrl(wsKey: string, key: string): string {
  return `https://linear.app/${wsKey}/team/${key}`;
}

function normTeamSummary(team: RawTeam, wsKey: string): LinearTeamSummary {
  return {
    id: team.id,
    key: team.key,
    name: team.name,
    url: teamUrl(wsKey, team.key),
    description: team.description ?? undefined,
    private: team.private ?? false,
  };
}

function normProjectRef(project: RawProject): LinearProjectRef {
  return { id: project.id, name: project.name, url: project.url };
}

function normProjectSummary(project: RawProject): LinearProjectSummary {
  return {
    ...normProjectRef(project),
    status: toProjectStatus(project.state),
    lead: normUser(project.lead),
    progress: project.progress ?? undefined,
    startDate: project.startDate ?? undefined,
    targetDate: project.targetDate ?? undefined,
  };
}

function isCycleActive(cycle: RawCycle): boolean {
  const now = Date.now();
  const starts = cycle.startsAt ? Date.parse(cycle.startsAt) : NaN;
  const ends = cycle.endsAt ? Date.parse(cycle.endsAt) : NaN;
  return !Number.isNaN(starts) && !Number.isNaN(ends) && now >= starts && now <= ends;
}

function normCycle(cycle: RawCycle): LinearCycleSummary {
  return {
    id: cycle.id,
    number: cycle.number,
    name: cycle.name ?? undefined,
    startsAt: cycle.startsAt ?? undefined,
    endsAt: cycle.endsAt ?? undefined,
    isActive: isCycleActive(cycle),
  };
}

function normIssueSummary(issue: RawIssue, wsKey: string): LinearIssueSummary {
  return {
    id: issue.identifier,
    uuid: issue.id,
    title: issue.title,
    url: issue.url,
    state: {
      name: issue.state?.name ?? "Unknown",
      type: toStateCategory(issue.state?.type),
    },
    priority: numToPriority(issue.priority),
    assignee: normUser(issue.assignee),
    labels: (issue.labels?.nodes ?? []).map(normLabel),
    team: {
      id: issue.team.id,
      key: issue.team.key,
      name: issue.team.name,
      url: teamUrl(wsKey, issue.team.key),
    },
    project: issue.project ? normProjectRef(issue.project) : null,
    createdAt: new Date(issue.createdAt),
    updatedAt: new Date(issue.updatedAt),
    completedAt: issue.completedAt ? new Date(issue.completedAt) : undefined,
    canceledAt: issue.canceledAt ? new Date(issue.canceledAt) : undefined,
    dueDate: issue.dueDate ?? undefined,
  };
}

function normIssueDetails(issue: RawIssue, wsKey: string): LinearIssueDetails {
  return {
    ...normIssueSummary(issue, wsKey),
    descriptionMarkdown: issue.description ?? "",
    creator: normUser(issue.creator),
    parent: issue.parent
      ? { id: issue.parent.identifier, uuid: issue.parent.id, title: issue.parent.title, url: issue.parent.url }
      : null,
    cycle: issue.cycle ? normCycle(issue.cycle) : null,
    branchName: issue.branchName ?? undefined,
  };
}

function normComment(comment: RawComment): LinearComment {
  return {
    id: comment.id,
    author: normUser(comment.user),
    bodyMarkdown: comment.body,
    createdAt: new Date(comment.createdAt),
    updatedAt: comment.updatedAt ? new Date(comment.updatedAt) : undefined,
    url: comment.url,
  };
}

// ---- GraphQL issue-filter construction (pure) ----

type IssuePageArgs = {
  teamId?: string;
  state?: string;
  assignee?: string;
  labels?: string[];
  priority?: LinearPriority;
  projectId?: string;
  sort?: "created" | "updated" | "priority";
  includeArchived?: boolean;
};

function buildIssueFilter(args: IssuePageArgs): { filter: Record<string, unknown>; orderBy: "createdAt" | "updatedAt" } {
  const and: Record<string, unknown>[] = [];
  if (args.teamId) and.push({ team: { id: { eq: args.teamId } } });
  if (args.state) {
    if (STATE_CATEGORIES.includes(args.state as LinearStateCategory)) {
      and.push({ state: { type: { eq: args.state } } });
    } else {
      and.push({ state: { name: { eqIgnoreCase: args.state } } });
    }
  }
  if (args.assignee) {
    and.push({ assignee: { or: [
      { email: { eqIgnoreCase: args.assignee } },
      { displayName: { eqIgnoreCase: args.assignee } },
      { name: { eqIgnoreCase: args.assignee } },
    ] } });
  }
  for (const label of args.labels ?? []) {
    and.push({ labels: { some: { name: { eqIgnoreCase: label } } } });
  }
  if (args.priority) and.push({ priority: { eq: PRIORITY_TO_NUM[args.priority] } });
  if (args.projectId) and.push({ project: { id: { eq: args.projectId } } });

  const orderBy = args.sort === "created" ? "createdAt" : "updatedAt";
  return { filter: and.length > 0 ? { and } : {}, orderBy };
}

// ---------------------------------------------------------------------------
// HTTP handler — the browser OAuth flow.

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(req.url);
    const basePath = getBasePath(env);
    if (!url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath) {
      throw new Error(`Request path ${url.pathname} does not match BASE_URL path ${basePath}`);
    }

    const relPath = url.pathname.slice(basePath.length);
    const path = relPath.slice(1).split("/");

    // Step 1: user opens the connect link (<doId>/<nonce>) -> redirect to Linear's consent screen.
    // Validate the DO id is 64 hex chars (not just 64 chars) so idFromString() can't throw a 500.
    if (path.length === 2 && /^[0-9a-f]{64}$/.test(path[0]) && /^[0-9a-f]{64}$/.test(path[1])) {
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

      const redirectUrl = buildAuthorizeUrl({
        clientId: env.CLIENT_ID,
        redirectUri: `${getBaseUrl(env)}/oauth`,
        state: `${doId}:${begun.oauthNonce}`,
        scopes: begun.scopes,
      });
      return Response.redirect(redirectUrl, 302);
    }

    // Step 2: Linear redirects back here with code + state.
    if (relPath === "/oauth") {
      const error = url.searchParams.get("error");
      if (error) {
        return new Response("Linear authorization failed. Please restart the connection flow from Cloudflare OS.", {
          status: 400,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      const state = url.searchParams.get("state");
      if (!state) return badRequest("Error: no 'state' provided");
      const colonIndex = state.indexOf(":");
      if (colonIndex < 0) return badRequest("Error: malformed state");

      const doId = state.slice(0, colonIndex);
      const oauthNonce = state.slice(colonIndex + 1);
      const code = url.searchParams.get("code");
      if (!code) return badRequest("Error: no 'code' provided");

      // Validate the DO id shape before idFromString(), which throws (→ unhandled 500) on garbage.
      if (!/^[0-9a-f]{64}$/.test(doId)) {
        return new Response(INVALID_LINK_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }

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

// ---------------------------------------------------------------------------
// Vendor

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "Linear",
      url: "https://linear.app",
      logo: { url: LINEAR_LOGO_URL },
      color: "#f4f5f8",
      tagline: "Triage, create, and update issues",
      description:
        "Connect your Linear account so Cloudflare OS can read and manage issues, projects, and " +
        "comments across the teams you choose.",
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
    await this.ctx.exports.UserAccount.get(userObjectId).setCallback(callback, initiationNonce);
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
// UserAccount DO — stores OAuth credentials and handles token refresh.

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
};

export class UserAccount extends DurableObject<Env> {
  // This account's answers about its own access to Linear subresources, keyed by subresource and
  // partitioned by the credentials that learned them (see #credentialsId), so an answer can't
  // outlive a disconnect that left storage behind, nor survive a reconnect, which may sign in as
  // another Linear user or to another workspace. Bypassed while the account holds no credentials.
  #access = new KvTtlCache(this.ctx.storage.kv, () => this.#credentialsId(), { name: "access" });

  // Names the grant installed now, or undefined while there is none. Every install (a first
  // connect, or a confirmed reconnect) names its grant afresh, a token refresh keeps the name, and
  // revoking deletes it with everything else, so no load that started under an earlier grant can
  // find the same name when it finishes. Grants installed before names existed are named on first
  // use.
  #credentialsId(): string | undefined {
    const kv = this.ctx.storage.kv;
    if (!kv.get<LinearOAuthGrant>("grant")) return undefined;
    let id = kv.get<string>("credentialsId");
    if (id === undefined) {
      id = crypto.randomUUID();
      kv.put<string>("credentialsId", id);
    }
    return id;
  }

  async setCallback(callback: Fetcher<GatekeeperConnectCallback>, initiationNonce: string): Promise<void> {
    if (!this.ctx.storage.kv.get<LinearOAuthGrant>("grant")) {
      await this.ctx.storage.setAlarm(Date.now() + CONNECT_TIMEOUT_MS);
    }
    this.ctx.storage.kv.put("callback", callback);
    this.ctx.storage.kv.put<StoredNonce>("nonce", {
      value: initiationNonce,
      expiresAt: Date.now() + INITIATION_NONCE_LIFETIME_MS,
      stage: "initiation",
    });
  }

  async prepareReconnect(initiationNonce: string): Promise<void> {
    clearCredentialExpiryLatch(this.ctx.storage.kv);
    this.ctx.storage.kv.put<StoredNonce>("nonce", {
      value: initiationNonce,
      expiresAt: Date.now() + INITIATION_NONCE_LIFETIME_MS,
      stage: "initiation",
      reconnect: true,
    });
  }

  async beginOAuthFlow(initiationNonce: string): Promise<{ oauthNonce: string; scopes: string[] } | null> {
    const stored = this.ctx.storage.kv.get<StoredNonce>("nonce");
    if (!stored || stored.stage !== "initiation" || Date.now() >= stored.expiresAt ||
        !constantTimeEqual(stored.value, initiationNonce)) {
      return null;
    }
    const oauthNonce = generateNonce();
    this.ctx.storage.kv.put<StoredNonce>("nonce", {
      value: oauthNonce,
      expiresAt: Date.now() + OAUTH_NONCE_LIFETIME_MS,
      stage: "oauth",
      reconnect: stored.reconnect,
    });
    return { oauthNonce, scopes: OAUTH_SCOPES };
  }

  /**
   * Finishes the OAuth code exchange and returns the handoff for the page the browser lands on, or
   * null when the callback's nonce doesn't match.
   */
  async acceptAuthCode(code: string, oauthNonce: string): Promise<ConnectHandoff | null> {
    const stored = this.ctx.storage.kv.get<StoredNonce>("nonce");
    if (!stored || stored.stage !== "oauth" || Date.now() >= stored.expiresAt ||
        !constantTimeEqual(stored.value, oauthNonce)) {
      return null;
    }
    this.ctx.storage.kv.delete("nonce");

    if (!this.env.CLIENT_ID || !this.env.CLIENT_SECRET) {
      throw new Error("Linear OAuth is not configured.");
    }

    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (!callback) {
      throw new Error("Took too long to complete authorization. Please try again.");
    }

    const grant = await exchangeAuthCode({
      code,
      clientId: this.env.CLIENT_ID,
      clientSecret: this.env.CLIENT_SECRET,
      redirectUri: `${getBaseUrl(this.env)}/oauth`,
    });

    let handoff: ConnectHandoff;
    if (stored.reconnect) {
      // The reconnect URL is a bearer capability, so the new grant is only staged until the Workshop
      // has confirmed the browser that finished the flow is the owner's (see commitReconnect). Bound
      // gadgets keep reading the current token meanwhile.
      const stageId = stageCredentials(this.ctx.storage.kv, grant, Date.now());
      handoff = await callback.reconnectComplete(stageId);
    } else {
      this.ctx.storage.kv.put<LinearOAuthGrant>("grant", grant);
      this.ctx.storage.kv.put<string>("credentialsId", crypto.randomUUID());
      clearCredentialExpiryLatch(this.ctx.storage.kv);
      try {
        const props: GatekeeperUserImplProps = { userObjectId: this.ctx.id.toString() };
        handoff = await callback.complete(this.ctx.exports.GatekeeperUserImpl({ props }));
      } catch (err) {
        this.ctx.storage.kv.delete("grant");
        throw err;
      }
    }

    await this.ctx.storage.deleteAlarm();
    return handoff;
  }

  /** Makes the grant staged under `stageId` live; see GatekeeperUser.commitReconnect. */
  async commitReconnect(stageId: string): Promise<void> {
    const grant = commitStagedCredentials<LinearOAuthGrant>(this.ctx.storage.kv, Date.now(), stageId);
    if (!grant) throw new Error("No reconnect is awaiting confirmation. Please try again.");
    this.ctx.storage.kv.put<LinearOAuthGrant>("grant", grant);
    this.ctx.storage.kv.put<string>("credentialsId", crypto.randomUUID());
    clearCredentialExpiryLatch(this.ctx.storage.kv);
  }

  /** Returns a currently-valid access token, refreshing it first if it is about to expire. */
  async getAccessToken(): Promise<string> {
    const grant = this.ctx.storage.kv.get<LinearOAuthGrant>("grant");
    if (!grant) throw new Error("Linear credentials have not been configured for this account.");

    if (Date.now() < grant.expiresAt - TOKEN_REFRESH_SKEW_MS) {
      return grant.accessToken;
    }
    if (!grant.refreshToken || !this.env.CLIENT_ID || !this.env.CLIENT_SECRET) {
      return grant.accessToken;
    }

    // Named before the request, so a reconnect or revoke that replaces this grant while it runs is
    // seen when it returns.
    const installed = this.#credentialsId();
    try {
      const refreshed = await refreshAccessToken({
        refreshToken: grant.refreshToken,
        clientId: this.env.CLIENT_ID,
        clientSecret: this.env.CLIENT_SECRET,
      });
      // Storing a refresh of a replaced grant would put the old account's tokens under the new
      // installation's name, where the access cache would serve one account's answers to the other.
      if (this.ctx.storage.kv.get<string>("credentialsId") !== installed) return this.#installedAccessToken();
      this.ctx.storage.kv.put<LinearOAuthGrant>("grant", refreshed);
      return refreshed.accessToken;
    } catch (err) {
      // The grant that failed to refresh is no longer installed, so its failure says nothing about
      // the one that is.
      if (this.ctx.storage.kv.get<string>("credentialsId") !== installed) return this.#installedAccessToken();
      // A revoked/expired refresh token (invalid_grant) means the connection is dead. Notify the
      // Workshop here, since the error type is lost when it crosses the RPC boundary to the caller.
      if (err instanceof LinearApiError && err.isAuthError) {
        await this.noteCredentialsExpired();
        throw new Error("Linear credentials have expired or been revoked. Please reconnect the account.", { cause: err });
      }
      throw err;
    }
  }

  // The installed grant's access token, for a refresh that a reconnect or revoke overtook.
  #installedAccessToken(): string {
    const grant = this.ctx.storage.kv.get<LinearOAuthGrant>("grant");
    if (!grant) throw new Error("Linear credentials have not been configured for this account.");
    return grant.accessToken;
  }

  async noteCredentialsExpired(): Promise<void> {
    await notifyCredentialsExpiredOnce(this.ctx.storage.kv,
      this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback"), VENDOR_ID);
  }

  /**
   * Whether this account can read each Linear subresource, in order: a workspace when its token
   * belongs to it; a team or an issue when, in addition, Linear shows the token that team or issue
   * (a private team the user isn't in, and its issues, come back as not found). An allowed answer is
   * reused for up to SUBRESOURCE_ACCESS_ALLOWED_TTL_MS and a denial for up to
   * SUBRESOURCE_ACCESS_DENIED_TTL_MS, until credentials are next installed. Throws for an ID it
   * can't check, or when access can't be determined (no or expired credentials, a rate limit, an
   * outage), which is never reused. Every answer comes from the credentials installed when the
   * check began: a reconnect partway through could otherwise combine one Linear account's answers
   * with another's, so it fails the check.
   */
  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    // Parsed before anything is asked, so an ID this account can't check is refused outright.
    const resources = subresources.map(parseLinearSubresource);
    const installed = this.#credentialsId();
    const api = new LinearApi(() => this.getAccessToken());
    // The url key of the workspace this account's token belongs to (a Linear grant is for one
    // workspace), asked at most once per call and credential installation, and only when some
    // answer isn't cached. Keyed by the installation each load starts under, so a reconnect during
    // the call can't decide the new credentials' answers with the old grant's workspace. It is kept
    // only in the answers it decides.
    const organizations = new Map<string | undefined, Promise<string>>();
    // Linear answers for one resource per request, so each is cached on its own and a few are asked
    // at a time; a failure starts no more, but keeps what the others learned.
    const answers = await mapLimit([...subresources.entries()], SUBRESOURCE_ACCESS_CONCURRENCY,
      ([index, subresource]) => this.#access.cached<boolean>(subresource,
        allowed => allowed ? SUBRESOURCE_ACCESS_ALLOWED_TTL_MS : SUBRESOURCE_ACCESS_DENIED_TTL_MS,
        async () => {
          const resource = resources[index];
          try {
            const generation = this.#credentialsId();
            let organization = organizations.get(generation);
            if (organization === undefined) {
              organization = api.getOrganization().then(org => org.urlKey);
              organizations.set(generation, organization);
            }
            if ((await organization) !== resource.workspaceUrlKey) return false;
            switch (resource.kind) {
              case "workspace": return true;
              case "team": return (await api.findTeam(resource.teamKeyOrId)) !== null;
              case "issue": return (await api.getIssue(resource.issueRef)) !== null;
            }
          } catch (error) {
            // Unlike LinearVerifier's legacy checks, a rejected token is no answer here: it says
            // nothing about what this account may read, so it throws rather than denying.
            if (error instanceof LinearApiError && error.isAuthError) {
              throw new Error(
                "This collaborator's Linear credentials have expired or been revoked, so their access " +
                "can't be checked.", { cause: error });
            }
            throw error;
          }
        }));
    if (this.ctx.storage.kv.get<string>("credentialsId") !== installed) {
      throw new Error("This collaborator's Linear connection changed while their access was being checked.");
    }
    return answers;
  }

  async alarm(): Promise<void> {
    if (!this.ctx.storage.kv.get<LinearOAuthGrant>("grant")) {
      await this.ctx.storage.deleteAll();
    }
  }

  async revoke(): Promise<void> {
    const grant = this.ctx.storage.kv.get<LinearOAuthGrant>("grant");
    if (grant) {
      try {
        await revokeToken(grant.accessToken);
        if (grant.refreshToken) await revokeToken(grant.refreshToken);
      } catch (err) {
        logger.error("failed to revoke Linear token", {
          event: "oauth.token.revoke.failed", error: err,
        });
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

// ---------------------------------------------------------------------------
// UserImpl — maps resource URLs to gatekeeper DO classes and serves configurators.

type GatekeeperUserImplProps = {
  userObjectId: string;
};

@validateRpc()
export class GatekeeperUserImpl extends WorkerEntrypoint<Env, GatekeeperUserImplProps>
    implements GatekeeperUser {
  #account() {
    return this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
  }

  async #withApi<T>(fn: (api: LinearApi) => Promise<T>): Promise<T> {
    const account = this.#account();
    const api = new LinearApi(() => account.getAccessToken());
    try {
      return await fn(api);
    } catch (error) {
      if (error instanceof LinearApiError && error.isAuthError) {
        try { await account.noteCredentialsExpired(); } catch (notifyErr) {
          logger.warn("failed to note credential expiry", {
            event: "credentials.expiry.note.failed", error: notifyErr,
          });
        }
        throw new Error("Linear credentials have expired or been revoked. Please reconnect the account.", { cause: error });
      }
      throw error;
    }
  }

  async describe(): Promise<AccountDescription> {
    return await this.#withApi(async api => {
      const { user } = await api.getViewer();
      return {
        displayName: user.displayName ?? user.name,
        uniqueName: user.email ?? user.name,
        avatar: { url: user.avatarUrl ?? "" },
      };
    });
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    // This vendor does not advertise providesAuth, so this is never used for sign-in.
    return null;
  }

  async ensureResources(_resourceUrlPatterns: string[]): Promise<{url?: string}> {
    return {};
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    const parsed = new URL(url);
    if (parsed.hostname !== "linear.app") {
      throw new Error(`Unsupported Linear URL: ${url}`);
    }
    const segments = parsed.pathname.split("/").filter(Boolean);
    const workspaceUrlKey = segments[0];
    if (!workspaceUrlKey) {
      throw new Error(`Unsupported Linear URL: ${url}`);
    }

    const props: LinearGatekeeperImplProps = {
      userObjectId: this.ctx.props.userObjectId,
      workspaceUrlKey,
      resourceKind: "workspace",
    };
    let resource = WORKSPACE_RESOURCE;

    if (segments[1] === "team" && segments[2]) {
      props.resourceKind = "team";
      props.teamKeyOrId = decodeURIComponent(segments[2]);
      resource = TEAM_RESOURCE;
    } else if (segments[1] === "issue" && segments[2]) {
      props.resourceKind = "issue";
      props.issueRef = decodeURIComponent(segments[2]);
      resource = ISSUE_RESOURCE;
    }

    return { class: this.ctx.exports.LinearGatekeeperImpl({ props }), resource };
  }

  async startResourceConfigurator(resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    const account = this.#account();
    const getToken = () => account.getAccessToken();

    if (resourceUrlPattern === WORKSPACE_RESOURCE.urlPattern) {
      return {
        iframeHtml: LINEAR_WORKSPACE_CONFIGURATOR_HTML,
        ui: new RpcStub(new LinearWorkspaceConfiguratorUI(getToken)),
      };
    }
    if (resourceUrlPattern === TEAM_RESOURCE.urlPattern) {
      return {
        iframeHtml: LINEAR_TEAM_CONFIGURATOR_HTML,
        ui: new RpcStub(new LinearTeamConfiguratorUI(getToken)),
      };
    }
    if (resourceUrlPattern === ISSUE_RESOURCE.urlPattern) {
      return {
        iframeHtml: LINEAR_ISSUE_CONFIGURATOR_HTML,
        ui: new RpcStub(new LinearIssueConfiguratorUI(getToken)),
      };
    }
    throw new Error(`Unsupported Linear resource configurator type: ${resourceUrlPattern}`);
  }

  async revoke(): Promise<void> {
    await this.#account().revoke();
  }

  async reconnect(): Promise<{ url: string }> {
    const initiationNonce = generateNonce();
    await this.#account().prepareReconnect(initiationNonce);
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
  }

  async commitReconnect(stageId: string): Promise<void> {
    await this.#account().commitReconnect(stageId);
  }

  /**
   * Mint a verifier representing this account, used by LinearGatekeeperImpl.verifyObserverAccess
   * to confirm an observer may read the workspace, teams and issue a binding's reads report, and by
   * its legacy addObserver for reads made before they reported them. The verifier carries this
   * user's own account id, so the access checks run against the observer's *own* Linear token.
   */
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    const props: LinearVerifierProps = { userObjectId: this.ctx.props.userObjectId };
    return this.ctx.exports.LinearVerifier({ props });
  }
}

// ---------------------------------------------------------------------------
// Verifier
//
// Every read reports the subresources it depends on (see LinearGatekeeperImpl.authorizeRead), which
// the Workshop checks through verifyObserverAccess, and that asks checkSubresourceAccess, answered
// by the observer's UserAccount from its own token and recent answers.
//
// The has*Access methods serve the legacy addObserver, which still guards reads made before reads
// reported subresources. Each answers against the observer's *own* token, now:
//   - hasWorkspaceAccess(urlKey): the observer belongs to the workspace (their viewer's organization
//     urlKey matches). Gates workspace-level metadata/member-directory reads, which any member sees.
//   - hasTeamAccess(urlKey, teamKeyOrId): the observer is in the workspace AND can see the team.
//     Linear's `teams` query only returns teams visible to the token's user, so a private team the
//     observer isn't a member of resolves to null — honoring team privacy. Public teams resolve for
//     any member. Team UUIDs are global, so this also rejects a same-key team in another workspace.
//   - hasIssueAccess(urlKey, issueRef): the observer is in the workspace AND can see the issue
//     (issues inherit their team's ACL, so getIssue returns null when the team is hidden).
// checkSubresourceAccess asks the same questions, except that a token Linear rejects throws there
// instead of reading as a denial. The overseer only ever hands this verifier back to a Linear
// gatekeeper, which may therefore trust the boolean results.

type LinearVerifierProps = {
  userObjectId: string;
};

/**
 * The non-standard methods the Linear gatekeeper calls on its own verifier (see addObserver and
 * verifyObserverAccess). Not part of the generic GatekeeperUserVerifier contract.
 */
export interface LinearVerifierApi extends GatekeeperUserVerifier {
  hasWorkspaceAccess(workspaceUrlKey: string): Promise<boolean>;
  hasTeamAccess(workspaceUrlKey: string, teamKeyOrId: string): Promise<boolean>;
  hasIssueAccess(workspaceUrlKey: string, issueRef: string): Promise<boolean>;
  /**
   * Whether the observer's account can read each Linear subresource, in order, reusing recent
   * answers (see UserAccount.checkSubresourceAccess). Throws for an ID it can't check, or when
   * access can't be determined (expired credentials, a rate limit, an outage).
   */
  checkSubresourceAccess(subresources: string[]): Promise<boolean[]>;
}

type ObservedTeamState = true | "pending" | "observed";

@validateRpc()
export class LinearVerifier extends WorkerEntrypoint<Env, LinearVerifierProps>
    implements LinearVerifierApi {
  #orgUrlKey?: Promise<string | null>;

  #api(): LinearApi {
    const account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    return new LinearApi(() => account.getAccessToken());
  }

  // Memoized within this instance: the urlKey of the workspace the observer's token belongs to, or
  // null if the token is broken/expired (a token that can't demonstrate access is treated as "no
  // access" rather than failing the whole open; the observer is re-checked on their next open).
  #workspaceUrlKey(): Promise<string | null> {
    if (!this.#orgUrlKey) {
      this.#orgUrlKey = (async () => {
        try {
          return (await this.#api().getOrganization()).urlKey;
        } catch (error) {
          if (error instanceof LinearApiError && error.isAuthError) return null;
          throw error;
        }
      })();
    }
    return this.#orgUrlKey;
  }

  async hasWorkspaceAccess(workspaceUrlKey: string): Promise<boolean> {
    return (await this.#workspaceUrlKey()) === workspaceUrlKey;
  }

  async hasTeamAccess(workspaceUrlKey: string, teamKeyOrId: string): Promise<boolean> {
    if (!(await this.hasWorkspaceAccess(workspaceUrlKey))) return false;
    try {
      return (await this.#api().findTeam(teamKeyOrId)) !== null;
    } catch (error) {
      if (error instanceof LinearApiError && error.isAuthError) return false;
      throw error;
    }
  }

  async hasIssueAccess(workspaceUrlKey: string, issueRef: string): Promise<boolean> {
    if (!(await this.hasWorkspaceAccess(workspaceUrlKey))) return false;
    try {
      return (await this.#api().getIssue(issueRef)) !== null;
    } catch (error) {
      if (error instanceof LinearApiError && error.isAuthError) return false;
      throw error;
    }
  }

  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    const accounts = this.ctx.exports.UserAccount;
    return await accounts.get(accounts.idFromString(this.ctx.props.userObjectId))
      .checkSubresourceAccess(subresources);
  }
}

// Admits an observer only if their own account can read every workspace, team and issue a
// binding's reads reported, as its UserAccount last learned (see UserAccount.checkSubresourceAccess).
const verifyLinearAccess = observerAccessVerifier({
  hasCollectionAccess: (verifier: Fetcher<LinearVerifierApi>, subresources: readonly string[]) =>
    verifier.checkSubresourceAccess([...subresources]),
});

// ---------------------------------------------------------------------------
// Action records — stored in the gatekeeper DO and applied/reverted on approval.

type ActionStatus = "pending" | "applied";

// A display-level patch merged into a RawIssue when simulating a pending updateIssue action.
// Captured at submit time (with resolved display objects) so reads need no extra lookups.
type IssueOverlayPatch = {
  title?: string;
  description?: string;
  priority?: number;
  dueDate?: string | null;
  state?: RawWorkflowState;
  assignee?: RawUser | null;
  project?: RawProject | null;
  /**
   * Carries the parent's team, which a read showing it reports (see
   * LinearGatekeeperImpl.issueTeamIds), except on actions stored before it was recorded, whose
   * pre-read the legacy tracker recorded.
   */
  parent?: RawIssue["parent"];
};

type StoredAction = (
  | { id: number; status: ActionStatus; kind: "createIssue"; input: IssueCreateInput;
      provisionalId: string; createdIssueId?: string; synthetic: RawIssue; title: string }
  | { id: number; status: ActionStatus; kind: "updateIssue"; issueRef: string;
      input: IssueUpdateInput; previous: IssueUpdateInput; patch: IssueOverlayPatch; title: string }
  | { id: number; status: ActionStatus; kind: "addLabels"; issueRef: string;
      labelIds: string[]; labels: RawLabel[]; title: string }
  | { id: number; status: ActionStatus; kind: "removeLabels"; issueRef: string;
      labelIds: string[]; title: string }
  | { id: number; status: ActionStatus; kind: "postComment"; issueRef: string; body: string;
      createdCommentId?: string; synthetic: RawComment; title: string }
  | { id: number; status: ActionStatus; kind: "createLabel"; teamId: string; name: string;
      color?: string; description?: string; createdLabelId?: string; synthetic: RawLabel; title: string }
  | { id: number; status: ActionStatus; kind: "archive"; issueRef: string; archived: boolean; title: string }
) & {
  /**
   * Set when the overseer first applies the action, which proves it received it even if the submit
   * reply was lost (see `enqueue`).
   */
  applyStarted?: true;
};

/**
 * A stored action before `enqueue` assigns its id and status. The Omit is distributive, so each
 * variant keeps its own fields.
 */
export type StoredActionDraft = StoredAction extends infer T
  ? T extends { id: number } ? Omit<T, "id" | "status"> : never
  : never;

// The approver-facing text is always built with `buildDescription`, so every value the agent
// supplied is shown in full and the completeness claim is the builder's, never hand-set.
type ActionDescriptionDraft = { title: string; implementsRevert: boolean } & RenderedDescription;

type LinearGatekeeperImplProps = {
  userObjectId: string;
  workspaceUrlKey: string;
  resourceKind: "workspace" | "team" | "issue";
  teamKeyOrId?: string;
  issueRef?: string;
};

@validateRpc()
export class LinearGatekeeperImpl extends DurableObject<Env, LinearGatekeeperImplProps>
    implements Gatekeeper<LinearWorkspace | LinearTeam | LinearIssue> {

  // ---- private API access (token never leaves the DO) ----

  #account() {
    return this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
  }

  async #run<T>(fn: (api: LinearApi) => Promise<T>): Promise<T> {
    const account = this.#account();
    const api = new LinearApi(() => account.getAccessToken());
    try {
      return await fn(api);
    } catch (error) {
      if (error instanceof LinearApiError && error.isAuthError) {
        try { await account.noteCredentialsExpired(); } catch (notifyErr) {
          logger.warn("failed to note credential expiry", {
            event: "credentials.expiry.note.failed", error: notifyErr,
          });
        }
        throw new Error("Linear credentials have expired or been revoked. Please reconnect the account.", { cause: error });
      }
      throw error;
    }
  }

  #nextCounter(name: string): number {
    const key = `counter:${name}`;
    const value = (this.ctx.storage.kv.get<number>(key) ?? 0) + 1;
    this.ctx.storage.kv.put(key, value);
    return value;
  }

  // ---- helpers used by session impls (local, same-DO calls; non-generic, no token) ----

  nextProvisionalIssueId(): string {
    return `~${this.#nextCounter("provisional")}`;
  }

  nextProvisionalCommentId(): string {
    return `~comment:${this.#nextCounter("comment")}`;
  }

  /** The workspace url key (first path segment of linear.app URLs), used to build canonical URLs. */
  workspaceKey(): string {
    return this.ctx.props.workspaceUrlKey;
  }

  // -------------------------------------------------------------------------
  // Observations
  //
  // Every read authorizes through authorizeRead, which reports what the binding's access depends on
  // (see #observationSubresources); the Workshop checks those through verifyObserverAccess.

  /**
   * The subresources a read revealing data of `teamIds` reports: what this binding's addObserver
   * checks for every read, plus, on a workspace binding, each of those teams. A workspace binding
   * reports `workspace/<urlKey>` and `workspace/<urlKey>/team/<teamId>` for each team (none for
   * workspace metadata or the member directory); a team binding only its team and an issue binding
   * only its issue, as their URLs named them, since nothing they read is checked more finely. No
   * other teams or issues are reported, however many a read reveals.
   * @throws Error when the binding lacks the team or issue its kind names.
   */
  #observationSubresources(teamIds: readonly string[]): string[] {
    const { workspaceUrlKey, resourceKind, teamKeyOrId, issueRef } = this.ctx.props;
    switch (resourceKind) {
      case "team":
        if (!teamKeyOrId) throw new Error("This Linear team connection names no team. Please reconnect it.");
        return [teamSubresourceId(workspaceUrlKey, teamKeyOrId)];
      case "issue":
        if (!issueRef) throw new Error("This Linear issue connection names no issue. Please reconnect it.");
        return [issueSubresourceId(workspaceUrlKey, issueRef)];
      default:
        return [
          workspaceSubresourceId(workspaceUrlKey),
          ...[...new Set(teamIds)].map(teamId => teamSubresourceId(workspaceUrlKey, teamId)),
        ];
    }
  }

  /**
   * Authorizes a read that reveals data of the teams `teamIds` (empty for workspace metadata and
   * the member directory, which any workspace member may see), reporting the subresources this
   * binding's access depends on (see #observationSubresources). Every read goes through this, a
   * cursor's every page included, rather than calling approvalQueue.authorizeObservation directly.
   */
  async authorizeRead(
    queue: RpcStub<ApprovalQueue>,
    teamIds: readonly string[],
    observation: Omit<ObservationDescription, "subresources" | "excludeObservers">,
  ): Promise<void> {
    await queue.authorizeObservation({ ...observation, subresources: this.#observationSubresources(teamIds) });
  }

  // -------------------------------------------------------------------------
  // Legacy observer tracking (see addObserver/removeObserver). Only workspace bindings track state:
  // the teams whose data reads revealed before they reported subresources, and the verifiers of
  // the observers addObserver admitted. Reads no longer feed it or exclude observers, but a read
  // still running an older Worker version during rollout may, so addObserver keeps checking every
  // observer against those teams and storing verifiers, through the has*Access methods, which
  // reuse no answers.

  #observerKey(id: string): string { return `observer:${id}`; }

  #listTrackedTeams(): string[] {
    const prefix = "observedTeam:";
    return [...this.ctx.storage.kv.list<ObservedTeamState>({ prefix })]
      .map(([key]) => key.slice(prefix.length));
  }

  /**
   * Resolve an issue reference (real identifier/UUID, or provisional id) to the id usable against
   * Linear. Throws if a provisional issue's create has not actually been applied yet (used by
   * applyAction/revertAction, which must hit the real API).
   */
  resolveIssueRef(ref: string): string {
    if (!ref.startsWith("~")) return ref;
    const real = this.ctx.storage.kv.get<string>(`provisional:${ref}`);
    if (!real) {
      throw new Error(
        `Issue ${ref} has not been created on Linear yet — its create action has not been applied.`);
    }
    return real;
  }

  // Resolve a label id that may be a provisional `~label:` id (from a pending createLabel) to the
  // real label id its create produced. Returns the id unchanged if already real; undefined for a
  // provisional label whose create hasn't been applied yet.
  #resolveLabelId(id: string): string | undefined {
    if (!id.startsWith("~label:")) return id;
    return this.ctx.storage.kv.get<string>(`provisionalLabel:${id}`);
  }

  // Like #resolveLabelId, but throws if a provisional label hasn't been created yet (used by
  // applyAction, where the create must have been applied first).
  #requireLabelId(id: string): string {
    const real = this.#resolveLabelId(id);
    if (!real) {
      throw new Error(`Label ${id} has not been created on Linear yet — its create action has not been applied.`);
    }
    return real;
  }

  async enqueue(
    approvalQueue: RpcStub<ApprovalQueue>,
    action: StoredActionDraft,
    description: ActionDescriptionDraft,
  ): Promise<void> {
    const id = this.#nextCounter("action");
    this.ctx.storage.kv.put<StoredAction>(`action:${id}`, { ...action, id, status: "pending" } as StoredAction);
    this.#invalidatePendingActions();
    try {
      // The verdict comes from the stored payload, so it always describes what applies.
      await approvalQueue.submitAction(id, { ...description, ...autoApprovalOf(action) });
    } catch (err) {
      // An auto-approval can apply the action mid-flight, which proves the overseer received it --
      // only the reply was lost, and reporting failure would invite a repeated provider write. A
      // missing record proves nothing: a dependency's rejection cascade deletes it too.
      const current = this.ctx.storage.kv.get<StoredAction>(`action:${id}`);
      if (current?.status === "applied" || current?.applyStarted) return;
      if (current) {
        // Drop the record so simulated reads don't show an action no approver can resolve.
        this.ctx.storage.kv.delete(`action:${id}`);
        this.#invalidatePendingActions();
      }
      throw err;
    }
  }

  // ---- simulation: overlay pending (submitted-but-not-applied) actions onto reads ----

  // Memoized within a DO instance; invalidated by #invalidatePendingActions() whenever any action
  // record changes. Avoids re-scanning storage once per issue during a page overlay.
  #pendingActionsCache?: StoredAction[];

  #pendingActions(): StoredAction[] {
    if (!this.#pendingActionsCache) {
      this.#pendingActionsCache = [...this.ctx.storage.kv.list<StoredAction>({ prefix: "action:" })]
        .map(([, value]) => value)
        .filter(a => a.status === "pending")
        .toSorted((a, b) => a.id - b.id);
    }
    return this.#pendingActionsCache;
  }

  #invalidatePendingActions(): void {
    this.#pendingActionsCache = undefined;
  }

  // Real UUID for a provisional ref, if its create has been applied.
  #provisionalRealId(ref: string): string | undefined {
    return ref.startsWith("~") ? this.ctx.storage.kv.get<string>(`provisional:${ref}`) : ref;
  }

  // Does this action target the given issue? Matches on the issue's UUID, human identifier, or the
  // provisional ref it was created under.
  #actionTargetsIssue(actionRef: string, issue: RawIssue): boolean {
    if (actionRef === issue.id || actionRef === issue.identifier) return true;
    if (actionRef.startsWith("~")) {
      // Either the synthetic provisional issue itself, or a real issue this ref now resolves to.
      if (issue.id === actionRef) return true;
      const real = this.ctx.storage.kv.get<string>(`provisional:${actionRef}`);
      return real !== undefined && real === issue.id;
    }
    return false;
  }

  // Apply pending field/label edits for an issue to a copy. Does not consider archive state
  // (that's handled separately by #isPendingArchived, so direct reads still return the issue).
  #overlayIssue(issue: RawIssue): RawIssue {
    const result: RawIssue = { ...issue };
    let labels = [...(issue.labels?.nodes ?? [])];
    for (const action of this.#pendingActions()) {
      if (!("issueRef" in action) || !this.#actionTargetsIssue(action.issueRef, issue)) continue;
      switch (action.kind) {
        case "updateIssue": {
          const p = action.patch;
          if (p.title !== undefined) result.title = p.title;
          if (p.description !== undefined) result.description = p.description;
          if (p.priority !== undefined) result.priority = p.priority;
          if (p.dueDate !== undefined) result.dueDate = p.dueDate;
          if (p.state !== undefined) result.state = p.state;
          if (p.assignee !== undefined) result.assignee = p.assignee;
          if (p.project !== undefined) result.project = p.project;
          if (p.parent !== undefined) result.parent = p.parent;
          break;
        }
        case "addLabels": {
          const have = new Set(labels.map(l => l.id));
          labels = [...labels, ...action.labels.filter(l => !have.has(l.id))];
          break;
        }
        case "removeLabels": {
          const drop = new Set(action.labelIds);
          labels = labels.filter(l => !drop.has(l.id));
          break;
        }
      }
    }
    result.labels = { nodes: labels, pageInfo: { hasNextPage: false, endCursor: null } };
    return result;
  }

  // True if the most recent pending archive action for this issue archives it.
  #isPendingArchived(issue: RawIssue): boolean {
    let archived = false;
    let seen = false;
    for (const action of this.#pendingActions()) {
      if (action.kind === "archive" && this.#actionTargetsIssue(action.issueRef, issue)) {
        archived = action.archived;
        seen = true;
      }
    }
    return seen && archived;
  }

  // Synthetic issues for pending creates that haven't been applied, after overlaying any pending
  // edits queued against them. Optionally filtered to a team.
  #pendingCreatedIssues(teamId: string | null): RawIssue[] {
    const out: RawIssue[] = [];
    for (const action of this.#pendingActions()) {
      if (action.kind !== "createIssue" || action.createdIssueId) continue;
      if (teamId && action.synthetic.team.id !== teamId) continue;
      if (this.#isPendingArchived(action.synthetic)) continue;
      out.push(this.#overlayIssue(action.synthetic));
    }
    return out;
  }

  /**
   * The teams a read showing `issue`, as issueRaw returned it, reveals data of: its own, plus its
   * parent's, whose title and URL it shows. That is the parent Linear returns, whether set there or
   * by an applied action, or one a pending setParent or sub-issue create put there, read under the
   * authorization of whichever chat or gadget queued the action, which doesn't carry over to the
   * one reading it now.
   */
  issueTeamIds(issue: RawIssue): string[] {
    const parentTeamId = issue.parent?.team?.id;
    return parentTeamId === undefined ? [issue.team.id] : [issue.team.id, parentTeamId];
  }

  // Match pending comments to an issue by the exact ref used, by the resolved real id (so a
  // comment posted on a now-applied provisional issue still shows), or via #actionTargetsIssue
  // when the full issue is available.
  #pendingCommentsFor(issueRef: string, realId: string | undefined, issue: RawIssue | null): RawComment[] {
    const out: RawComment[] = [];
    for (const action of this.#pendingActions()) {
      if (action.kind !== "postComment") continue;
      const matches =
        action.issueRef === issueRef ||
        (realId !== undefined && this.#provisionalRealId(action.issueRef) === realId) ||
        (issue !== null && this.#actionTargetsIssue(action.issueRef, issue));
      if (matches) out.push(action.synthetic);
    }
    return out;
  }

  #pendingCreatedLabels(teamId: string): RawLabel[] {
    const out: RawLabel[] = [];
    for (const action of this.#pendingActions()) {
      if (action.kind === "createLabel" && !action.createdLabelId && action.teamId === teamId) {
        out.push(action.synthetic);
      }
    }
    return out;
  }

  // ---- concrete observation methods (return raw data; sessions normalize + authorize) ----

  async orgRaw(): Promise<RawOrganization> {
    return await this.#run(api => api.getOrganization());
  }

  async teamsPage(after: string | undefined, first: number, includeArchived: boolean): Promise<RawConnection<RawTeam>> {
    return await this.#run(api => api.listTeams({ first, after, includeArchived }));
  }

  async findTeamRaw(keyOrId: string): Promise<RawTeam> {
    const team = await this.#run(api => api.findTeam(keyOrId));
    if (!team) throw new Error(`Linear team not found: ${keyOrId}`);
    return team;
  }

  async projectsPage(teamId: string | null, after: string | undefined, first: number, includeArchived: boolean): Promise<RawConnection<RawProject>> {
    return await this.#run(api => api.listProjects(teamId ? { teamId } : {}, { first, after, includeArchived }));
  }

  // Overlay pending edits onto a fetched page, drop pending-archived issues, and (on the first
  // page) inject pending-created issues for this scope.
  #simulatePage(conn: RawConnection<RawIssue>, after: string | undefined, teamId: string | null,
                includeArchived: boolean | undefined, inject: boolean): RawConnection<RawIssue> {
    const nodes = conn.nodes
      .filter(n => includeArchived || !this.#isPendingArchived(n))
      .map(n => this.#overlayIssue(n));
    const injected = inject && after === undefined ? this.#pendingCreatedIssues(teamId) : [];
    return { nodes: [...injected, ...nodes], pageInfo: conn.pageInfo };
  }

  async issuesPage(args: IssuePageArgs, after: string | undefined, first: number): Promise<RawConnection<RawIssue>> {
    const { filter, orderBy } = buildIssueFilter(args);
    const conn = await this.#run(api => api.listIssues({ first, after, filter, orderBy, includeArchived: args.includeArchived }));
    return this.#simulatePage(conn, after, args.teamId ?? null, args.includeArchived, true);
  }

  async searchPage(term: string, args: IssuePageArgs, after: string | undefined, first: number): Promise<RawConnection<RawIssue>> {
    const { filter } = buildIssueFilter(args);
    const conn = await this.#run(api => api.searchIssues({ term, first, after, filter, includeArchived: args.includeArchived }));
    // No injection for search: synthetic issues can't be meaningfully matched against the query.
    return this.#simulatePage(conn, after, args.teamId ?? null, args.includeArchived, false);
  }

  async issueRaw(ref: string): Promise<RawIssue> {
    // A provisional issue whose create hasn't been applied: return its synthetic, overlaid copy.
    if (ref.startsWith("~") && !this.#provisionalRealId(ref)) {
      const create = this.#pendingActions().find(
        (a): a is Extract<StoredAction, { kind: "createIssue" }> =>
          a.kind === "createIssue" && a.provisionalId === ref);
      if (!create) throw new Error(`Linear issue not found: ${ref}`);
      return this.#overlayIssue(create.synthetic);
    }
    const issue = await this.#run(api => api.getIssue(this.resolveIssueRef(ref)));
    if (!issue) throw new Error(`Linear issue not found: ${ref}`);
    return this.#overlayIssue(issue);
  }

  /**
   * A page of the issue's comments, with pending comments appended after the last real page.
   * `issue`, when the caller has it, lets pending comments staged under the issue's UUID match a
   * `ref` that is its identifier (see #pendingCommentsFor).
   */
  async commentsPage(ref: string, after: string | undefined, first: number,
                     issue: RawIssue | null = null): Promise<RawConnection<RawComment>> {
    // A provisional issue whose create hasn't been applied: only pending comments exist.
    if (ref.startsWith("~") && !this.#provisionalRealId(ref)) {
      const nodes = after === undefined ? this.#pendingCommentsFor(ref, undefined, issue) : [];
      return { nodes, pageInfo: { hasNextPage: false, endCursor: null } };
    }
    const id = this.resolveIssueRef(ref);
    const conn = await this.#run(api => api.listComments(id, { first, after }));
    // Comments are oldest-first, so append pending comments once the real pages are exhausted.
    if (!conn.pageInfo.hasNextPage) {
      const pending = this.#pendingCommentsFor(ref, id, issue);
      if (pending.length > 0) return { nodes: [...conn.nodes, ...pending], pageInfo: conn.pageInfo };
    }
    return conn;
  }

  // Short-TTL cache in DO storage for rarely-changing team metadata that sits on hot paths
  // (setState/addLabels/createIssue each resolve these). Avoids redundant GraphQL calls.
  async #cachedFetch<T>(key: string, ttlMs: number, fetcher: () => Promise<T>): Promise<T> {
    const hit = this.ctx.storage.kv.get<{ data: T; expiresAt: number }>(key);
    if (hit && Date.now() < hit.expiresAt) return hit.data;
    const data = await fetcher();
    this.ctx.storage.kv.put(key, { data, expiresAt: Date.now() + ttlMs });
    return data;
  }

  async workflowStatesRaw(teamId: string): Promise<RawWorkflowState[]> {
    return await this.#cachedFetch(`cache:states:${teamId}`, METADATA_CACHE_TTL_MS,
      () => this.#run(api => api.listWorkflowStates(teamId)));
  }

  /** Real labels only — used internally to resolve label names to real ids. */
  async labelsRaw(teamId: string): Promise<RawLabel[]> {
    return await this.#cachedFetch(`cache:labels:${teamId}`, METADATA_CACHE_TTL_MS,
      () => this.#run(api => api.listLabels(teamId)));
  }

  /** Labels for display to the gadget: real labels plus pending-created ones. */
  async labelsForDisplay(teamId: string): Promise<RawLabel[]> {
    const real = await this.labelsRaw(teamId);
    return [...real, ...this.#pendingCreatedLabels(teamId)];
  }

  async cyclesPage(teamId: string, after: string | undefined, first: number): Promise<RawConnection<RawCycle>> {
    return await this.#run(api => api.listCycles(teamId, { first, after }));
  }

  async getProjectRaw(projectId: string): Promise<RawProject | null> {
    return await this.#run(api => api.getProject(projectId));
  }

  async teamMembersRaw(teamId: string): Promise<RawUser[]> {
    return await this.#cachedFetch(`cache:members:${teamId}`, METADATA_CACHE_TTL_MS,
      () => this.#run(api => api.listTeamMembers(teamId)));
  }

  async findMembersRaw(query: string | undefined): Promise<RawUser[]> {
    const filter = query
      ? { or: [
          { email: { containsIgnoreCase: query } },
          { displayName: { containsIgnoreCase: query } },
          { name: { containsIgnoreCase: query } },
        ] }
      : undefined;
    return await this.#run(api => api.listUsers({ first: 50, filter }));
  }

  /** Resolve an assignee string (email / display name / UUID) to a single member. */
  async resolveMemberRaw(query: string): Promise<RawUser> {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(query)) {
      const byId = await this.#run(api => api.listUsers({ first: 1, filter: { id: { eq: query } } }));
      if (byId[0]) return byId[0];
    }
    const users = await this.#run(api => api.listUsers({
      first: 10,
      filter: { or: [
        { email: { eqIgnoreCase: query } },
        { displayName: { eqIgnoreCase: query } },
        { name: { eqIgnoreCase: query } },
      ] },
    }));
    if (users.length === 0) throw new Error(`No workspace member matches "${query}".`);
    if (users.length > 1) {
      throw new Error(`"${query}" matches multiple members; use an email or UUID to disambiguate.`);
    }
    return users[0];
  }

  // ---- Gatekeeper interface ----

  async describe(): Promise<ResourceDescription> {
    const kind = this.ctx.props.resourceKind;
    const workspace = this.ctx.props.workspaceUrlKey;

    if (kind === "team") {
      const teamKeyOrId = this.ctx.props.teamKeyOrId!;
      const team = await this.#run(api => api.findTeam(teamKeyOrId));
      return {
        url: `https://linear.app/${workspace}/team/${team?.key ?? teamKeyOrId}`,
        title: team ? `${team.key} · ${team.name}` : `Linear team ${teamKeyOrId}`,
        snippet: snippet(team?.description, "Linear team"),
        suggestedBindingName: "LINEAR_TEAM",
        tsType: "LinearTeam",
        hasActionCard: true,
      };
    }

    if (kind === "issue") {
      const issueRef = this.ctx.props.issueRef!;
      const issue = await this.#run(api => api.getIssue(issueRef));
      return {
        url: issue?.url ?? `https://linear.app/${workspace}/issue/${issueRef}`,
        title: issue ? `${issue.identifier} ${issue.title}` : `Linear issue ${issueRef}`,
        snippet: snippet(issue?.description, "Linear issue"),
        suggestedBindingName: "LINEAR_ISSUE",
        tsType: "LinearIssue",
        hasActionCard: true,
      };
    }

    const org = await this.#run(api => api.getOrganization());
    return {
      url: `https://linear.app/${org.urlKey}`,
      title: `${org.name} (Linear)`,
      snippet: "Linear workspace",
      suggestedBindingName: "LINEAR_WORKSPACE",
      tsType: "LinearWorkspace",
      hasActionCard: true,
    };
  }

  async renderActionCard(actionId: number, description: ActionDescription): Promise<string | null> {
    const action = this.ctx.storage.kv.get<StoredAction>(`action:${actionId}`);
    if (!action || action.status !== "pending") return null;
    return renderLinearActionCard(action, description)?.toHtml() ?? null;
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return autoApprovableKindsOf(this.ctx.props.resourceKind);
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<LinearWorkspace | LinearTeam | LinearIssue> {
    switch (this.ctx.props.resourceKind) {
      case "team":
        return new LinearTeamSessionImpl(this, approvalQueue.dup(), this.ctx.props.teamKeyOrId!);
      case "issue":
        return new LinearIssueImpl(this, approvalQueue.dup(), this.ctx.props.issueRef!);
      default:
        return new LinearWorkspaceSessionImpl(this, approvalQueue.dup());
    }
  }

  /**
   * Legacy observer tracking. Every read now reports the subresources it depends on (see
   * authorizeRead), which the Workshop checks through verifyObserverAccess. This check stays for
   * reads made before they did, and for reads an older Worker version makes during rollout, so it
   * is unchanged. Strategy depends on the binding's granularity:
   *
   * - Team / Issue binding — "ACL check (single unit)". The binding is one team (or one issue, which
   *   inherits its team's ACL), so we just confirm the observer can see it (hasTeamAccess /
   *   hasIssueAccess, against their own token, honoring team privacy). Nothing read later could be
   *   outside that unit, so no observers are tracked and removeObserver is a no-op.
   *
   * - Workspace binding — "data-set tracking (by team)". Workspace members may belong to different
   *   teams, so the teams whose data the Gadget observed before reads reported them are tracked and
   *   each observer verified against them. addObserver requires workspace membership (so
   *   workspace-level metadata and the member directory are fine to show) plus access to every
   *   tracked team. Verified observers are remembered (their verifier stored), because an older
   *   Worker version's read excludes those lacking a team it observes for the first time.
   *
   * The overseer re-runs addObserver on every open, catching loss of access promptly.
   */
  async addObserver(id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    const verifier = user as unknown as Fetcher<LinearVerifierApi>;
    const ws = this.ctx.props.workspaceUrlKey;

    if (this.ctx.props.resourceKind === "team") {
      const teamKeyOrId = this.ctx.props.teamKeyOrId!;
      if (!(await verifier.hasTeamAccess(ws, teamKeyOrId))) {
        throw new Error(
          `This collaborator does not have access to the Linear team \`${teamKeyOrId}\`, so they ` +
          `cannot be allowed to observe data this workspace read from it.`);
      }
      return;
    }

    if (this.ctx.props.resourceKind === "issue") {
      const issueRef = this.ctx.props.issueRef!;
      if (!(await verifier.hasIssueAccess(ws, issueRef))) {
        throw new Error(
          `This collaborator does not have access to the Linear issue \`${issueRef}\`, so they ` +
          `cannot be allowed to observe data this workspace read from it.`);
      }
      return;
    }

    // Workspace binding.
    if (!(await verifier.hasWorkspaceAccess(ws))) {
      throw new Error(
        `This collaborator is not a member of the Linear workspace \`${ws}\`, so they cannot be ` +
        `allowed to observe it.`);
    }
    const checked = new Set<string>();
    while (true) {
      const teamIds = this.#listTrackedTeams().filter(teamId => !checked.has(teamId));
      if (teamIds.length === 0) {
        this.ctx.storage.kv.put(this.#observerKey(id), verifier);
        return;
      }
      const teamAccess = await Promise.all(
        teamIds.map(teamId => verifier.hasTeamAccess(ws, teamId)));
      if (teamAccess.some(hasAccess => !hasAccess)) {
        throw new Error(
          `This collaborator does not have access to a Linear team whose data this workspace has read, ` +
          `so they cannot be allowed to observe it.`);
      }
      for (const teamId of teamIds) checked.add(teamId);
    }
  }

  async removeObserver(id: string): Promise<void> {
    this.ctx.storage.kv.delete(this.#observerKey(id));
  }

  /**
   * Checks the subresources this binding's reads report (see #observationSubresources), failing the
   * whole call for any other ID: one in another workspace, or of a kind or resource this binding
   * never reports (on a team or issue binding, anything but its own team or issue; on a workspace
   * binding, any issue). An observer is allowed when their own account can read each of them, as
   * their UserAccount last learned (see UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    const { workspaceUrlKey, resourceKind, teamKeyOrId, issueRef } = this.ctx.props;
    for (const subresource of subresources) {
      const resource = parseLinearSubresource(subresource);
      const reported = resource.workspaceUrlKey === workspaceUrlKey && (
        resourceKind === "team" ? resource.kind === "team" && resource.teamKeyOrId === teamKeyOrId
        : resourceKind === "issue" ? resource.kind === "issue" && resource.issueRef === issueRef
        : resource.kind !== "issue");
      if (!reported) throw new Error("Not a subresource this Linear connection reports.");
    }
    return await verifyLinearAccess(observers, subresources);
  }

  /**
   * What addObserver required of every collaborator, as the subresources reads report it (see
   * #observationSubresources): a team or issue binding's own team or issue; on a workspace binding,
   * membership as `workspace/<urlKey>`, plus `workspace/<urlKey>/team/<teamId>` for each team the
   * legacy tracker recorded, pending or observed, by the UUID it recorded and reads now report.
   * Reads storage only.
   */
  async getHistoricalSubresources(): Promise<string[]> {
    return this.#observationSubresources(this.#listTrackedTeams());
  }

  async applyAction(actionId: number): Promise<void> {
    const action = this.ctx.storage.kv.get<StoredAction>(`action:${actionId}`);
    if (!action) throw new Error(`Unknown action: ${actionId}`);
    // The overseer records completion only after this returns, so a lost reply or a restart in
    // between re-delivers an apply that already ran; running it again would repeat the write.
    if (action.status === "applied") return;
    if (!action.applyStarted) {
      action.applyStarted = true;
      this.ctx.storage.kv.put<StoredAction>(`action:${actionId}`, action);
    }

    await this.#run(async api => {
      switch (action.kind) {
        case "createIssue": {
          // A parent that was itself a pending create may now be real — resolve its provisional id.
          if (action.input.parentId) action.input.parentId = this.resolveIssueRef(action.input.parentId);
          // Resolve any provisional `~label:` ids (labels created earlier in the batch).
          if (action.input.labelIds) action.input.labelIds = action.input.labelIds.map(id => this.#requireLabelId(id));
          const issue = await api.createIssue(action.input);
          action.createdIssueId = issue.id;
          this.ctx.storage.kv.put<StoredAction>(`action:${actionId}`, action);
          this.ctx.storage.kv.put<string>(`provisional:${action.provisionalId}`, issue.id);
          break;
        }
        case "updateIssue": {
          // Resolve a provisional parent id (set via setParent against a pending-created issue).
          if (action.input.parentId) action.input.parentId = this.resolveIssueRef(action.input.parentId);
          await api.updateIssue(this.resolveIssueRef(action.issueRef), action.input);
          break;
        }
        case "addLabels": {
          const issue = await api.getIssue(this.resolveIssueRef(action.issueRef));
          if (!issue) break;
          // Resolve any provisional `~label:` ids to the real labels their create actions produced.
          const add = action.labelIds.map(id => this.#requireLabelId(id));
          const current = (issue.labels?.nodes ?? []).map(l => l.id);
          await api.updateIssue(issue.id, { labelIds: [...new Set([...current, ...add])] });
          break;
        }
        case "removeLabels": {
          const issue = await api.getIssue(this.resolveIssueRef(action.issueRef));
          if (!issue) break;
          // Skip unresolved provisional labels: they were never really attached, so nothing to remove.
          const remove = new Set(action.labelIds.map(id => this.#resolveLabelId(id)).filter((id): id is string => !!id));
          const next = (issue.labels?.nodes ?? []).map(l => l.id).filter(id => !remove.has(id));
          await api.updateIssue(issue.id, { labelIds: next });
          break;
        }
        case "postComment": {
          const comment = await api.createComment(this.resolveIssueRef(action.issueRef), action.body);
          action.createdCommentId = comment.id;
          this.ctx.storage.kv.put<StoredAction>(`action:${actionId}`, action);
          break;
        }
        case "createLabel": {
          const label = await api.createLabel({
            teamId: action.teamId, name: action.name, color: action.color, description: action.description,
          });
          action.createdLabelId = label.id;
          this.ctx.storage.kv.put<StoredAction>(`action:${actionId}`, action);
          // Map the provisional label id to the real one, so dependent addLabels can resolve it.
          this.ctx.storage.kv.put<string>(`provisionalLabel:${action.synthetic.id}`, label.id);
          // The team's real label set changed; drop the cache so the new label shows promptly.
          this.ctx.storage.kv.delete(`cache:labels:${action.teamId}`);
          break;
        }
        case "archive":
          await api.setIssueArchived(this.resolveIssueRef(action.issueRef), action.archived);
          break;
      }
    });

    // Mark applied and keep the record (so revert can find it). The change is now real, so the
    // simulation overlay (which only considers "pending" actions) stops applying it.
    action.status = "applied";
    this.ctx.storage.kv.put<StoredAction>(`action:${actionId}`, action);
    this.#invalidatePendingActions();
  }

  // Recursively drop every pending action that depends on a rejected provisional issue: edits and
  // comments targeting it (issueRef), and sub-issues / re-parents pointing at it (input.parentId).
  // Sub-issues are themselves creates, so recurse into their provisional ids.
  #cascadeRejectProvisional(provisionalId: string): void {
    this.#invalidatePendingActions();
    this.ctx.storage.kv.delete(`provisional:${provisionalId}`);
    for (const dep of this.#pendingActions()) {
      const targetsRef = "issueRef" in dep && dep.issueRef === provisionalId;
      const targetsParent =
        (dep.kind === "createIssue" || dep.kind === "updateIssue") && dep.input.parentId === provisionalId;
      if (!targetsRef && !targetsParent) continue;
      this.ctx.storage.kv.delete(`action:${dep.id}`);
      if (dep.kind === "createIssue") this.#cascadeRejectProvisional(dep.provisionalId);
    }
    this.#invalidatePendingActions();
  }

  async rejectAction(actionId: number): Promise<void | { restart?: boolean }> {
    const action = this.ctx.storage.kv.get<StoredAction>(`action:${actionId}`);
    this.ctx.storage.kv.delete(`action:${actionId}`);
    this.#invalidatePendingActions();
    if (!action) return;

    // Rejecting a create invalidates every action queued against its provisional id, which can
    // never be applied. Drop them all and ask the Overseer to restart the gadget.
    if (action.kind === "createIssue") {
      this.#cascadeRejectProvisional(action.provisionalId);
      return { restart: true };
    }

    // Rejecting a label create invalidates any pending addLabels/removeLabels that referenced its
    // provisional id (they could never resolve to a real label). Drop them. No restart needed —
    // createLabel returns no handle the gadget holds.
    if (action.kind === "createLabel") {
      const provisionalLabelId = action.synthetic.id;
      for (const dep of this.#pendingActions()) {
        if ((dep.kind === "addLabels" || dep.kind === "removeLabels") &&
            dep.labelIds.includes(provisionalLabelId)) {
          this.ctx.storage.kv.delete(`action:${dep.id}`);
        }
      }
      this.#invalidatePendingActions();
    }
  }

  async revertAction(actionId: number):
      Promise<void | { message?: string; canRetry?: boolean; restart?: boolean }> {
    const action = this.ctx.storage.kv.get<StoredAction>(`action:${actionId}`);
    if (!action) throw new Error(`Unknown action: ${actionId}`);

    await this.#run(async api => {
      switch (action.kind) {
        case "createIssue":
          if (action.createdIssueId) {
            await api.deleteIssue(action.createdIssueId);
            this.ctx.storage.kv.delete(`provisional:${action.provisionalId}`);
          }
          break;
        case "updateIssue":
          await api.updateIssue(this.resolveIssueRef(action.issueRef), action.previous);
          break;
        case "addLabels": {
          // Remove the labels we added (only those still present).
          const issue = await api.getIssue(this.resolveIssueRef(action.issueRef));
          if (!issue) break;
          const added = new Set(action.labelIds.map(id => this.#resolveLabelId(id)).filter((id): id is string => !!id));
          const next = (issue.labels?.nodes ?? []).map(l => l.id).filter(id => !added.has(id));
          await api.updateIssue(issue.id, { labelIds: next });
          break;
        }
        case "removeLabels": {
          // Re-add the labels we removed.
          const issue = await api.getIssue(this.resolveIssueRef(action.issueRef));
          if (!issue) break;
          const restore = action.labelIds.map(id => this.#resolveLabelId(id)).filter((id): id is string => !!id);
          const current = (issue.labels?.nodes ?? []).map(l => l.id);
          await api.updateIssue(issue.id, { labelIds: [...new Set([...current, ...restore])] });
          break;
        }
        case "postComment":
          if (action.createdCommentId) await api.deleteComment(action.createdCommentId);
          break;
        case "createLabel":
          if (action.createdLabelId) await api.deleteLabel(action.createdLabelId);
          break;
        case "archive":
          await api.setIssueArchived(this.resolveIssueRef(action.issueRef), !action.archived);
          break;
      }
    });

    // The action has been undone; drop its record so it can't be reverted twice. (Reverting an
    // applied action doesn't affect the pending set, but keep the cache honest regardless.)
    this.ctx.storage.kv.delete(`action:${actionId}`);
    this.#invalidatePendingActions();
  }
}

// ---------------------------------------------------------------------------
// Cursor: lazily pages through a Linear connection, authorizing each page.

class StreamingCursor<TRaw, TOut> extends RpcTarget implements Cursor<TOut> {
  #gk: LinearGatekeeperImpl;
  #fetchPage: (after: string | undefined) => Promise<RawConnection<TRaw>>;
  #normalize: (raw: TRaw) => TOut;
  #queue: RpcStub<ApprovalQueue>;
  #describe: (items: TOut[]) => Omit<ObservationDescription, "subresources" | "excludeObservers">;
  // The team(s) whose data a given raw page reveals, which a workspace binding reports (see
  // LinearGatekeeperImpl.authorizeRead). Empty for workspace-level pages any member sees.
  #teamIdsOf: (rawItems: TRaw[]) => string[];
  #after: string | undefined = undefined;
  #done = false;

  constructor(
    gk: LinearGatekeeperImpl,
    queue: RpcStub<ApprovalQueue>,
    fetchPage: (after: string | undefined) => Promise<RawConnection<TRaw>>,
    normalize: (raw: TRaw) => TOut,
    describe: (items: TOut[]) => Omit<ObservationDescription, "subresources" | "excludeObservers">,
    teamIdsOf: (rawItems: TRaw[]) => string[],
  ) {
    super();
    this.#gk = gk;
    this.#queue = queue;
    this.#fetchPage = fetchPage;
    this.#normalize = normalize;
    this.#describe = describe;
    this.#teamIdsOf = teamIdsOf;
  }

  async next(): Promise<TOut[] | null> {
    if (this.#done) return null;
    const conn = await this.#fetchPage(this.#after);
    const items = conn.nodes.map(this.#normalize);
    // Authorize before advancing pagination state, so a denied page can be retried. An empty page is
    // authorized too: it still reports the binding's resource, since absence is an answer from it.
    await this.#gk.authorizeRead(this.#queue, this.#teamIdsOf(conn.nodes), this.#describe(items));
    this.#after = conn.pageInfo.endCursor ?? undefined;
    if (!conn.pageInfo.hasNextPage) this.#done = true;
    return items;
  }

  [Symbol.dispose](): void {
    disposeStub(this.#queue);
  }
}

// ---------------------------------------------------------------------------
// Session: Workspace

@validateRpc()
class LinearWorkspaceSessionImpl extends RpcTarget implements LinearWorkspace {
  #gk: LinearGatekeeperImpl;
  #queue: RpcStub<ApprovalQueue>;
  #wsKey: string;

  constructor(gk: LinearGatekeeperImpl, queue: RpcStub<ApprovalQueue>) {
    super();
    this.#gk = gk;
    this.#queue = queue;
    this.#wsKey = gk.workspaceKey();
  }

  [Symbol.dispose](): void {
    disposeStub(this.#queue);
  }

  async getMetadata(): Promise<LinearWorkspaceMetadata> {
    const org = await this.#gk.orgRaw();
    // Workspace-level metadata is visible to any workspace member, so no team attribution is needed.
    await this.#gk.authorizeRead(this.#queue, [], {
      title: "Read workspace info",
      description: `Read metadata for the Linear workspace **${org.name}**.`,
    });
    return { id: org.id, name: org.name, urlKey: org.urlKey, url: `https://linear.app/${org.urlKey}` };
  }

  async listTeams(options?: LinearPageOptions): Promise<Cursor<LinearTeamSummary>> {
    const first = clampPageSize(options?.resultsPerPage);
    return new StreamingCursor<RawTeam, LinearTeamSummary>(
      this.#gk,
      this.#queue.dup(),
      after => this.#gk.teamsPage(after, first, options?.includeArchived ?? false),
      raw => normTeamSummary(raw, this.#wsKey),
      items => ({ title: "List teams", description: `Listed ${items.length} team(s) in the workspace.` }),
      // Each listed team is itself a data set whose existence/metadata (incl. private teams) the
      // observer must be allowed to see.
      teams => teams.map(t => t.id),
    );
  }

  async getTeam(teamKeyOrId: string): Promise<LinearTeam> {
    return new LinearTeamSessionImpl(this.#gk, this.#queue.dup(), teamKeyOrId);
  }

  async listProjects(options?: LinearPageOptions): Promise<Cursor<LinearProjectSummary>> {
    const first = clampPageSize(options?.resultsPerPage);
    return new StreamingCursor<RawProject, LinearProjectSummary>(
      this.#gk,
      this.#queue.dup(),
      after => this.#gk.projectsPage(null, after, first, options?.includeArchived ?? false),
      normProjectSummary,
      items => ({ title: "List projects", description: `Listed ${items.length} project(s) in the workspace.` }),
      // A project's access is gated by the team(s) it belongs to (populated by the workspace-wide
      // query via PROJECT_LIST_FIELDS), so attribute the listing to all of them.
      projects => projects.flatMap(p => (p.teams?.nodes ?? []).map(t => t.id)),
    );
  }

  async listIssues(filter?: LinearIssueFilter): Promise<Cursor<LinearIssueSummary>> {
    const first = clampPageSize(filter?.resultsPerPage);
    const args = issueArgs(filter);
    return new StreamingCursor<RawIssue, LinearIssueSummary>(
      this.#gk,
      this.#queue.dup(),
      after => this.#gk.issuesPage(args, after, first),
      raw => normIssueSummary(raw, this.#wsKey),
      items => ({ title: "List issues", description: `Listed ${items.length} issue(s) across the workspace.` }),
      issues => issues.map(i => i.team.id),
    );
  }

  async searchIssues(query: LinearIssueSearch): Promise<Cursor<LinearIssueSummary>> {
    const first = clampPageSize(query.resultsPerPage);
    const args = issueArgs(query);
    return new StreamingCursor<RawIssue, LinearIssueSummary>(
      this.#gk,
      this.#queue.dup(),
      after => this.#gk.searchPage(query.text, args, after, first),
      raw => normIssueSummary(raw, this.#wsKey),
      items => ({ title: "Search issues", description: `Searched workspace issues for "${query.text}" (${items.length} result(s)).` }),
      issues => issues.map(i => i.team.id),
    );
  }

  async getIssue(id: string): Promise<LinearIssue> {
    return new LinearIssueImpl(this.#gk, this.#queue.dup(), id);
  }

  async createIssue(options: LinearCreateIssueOptions): Promise<LinearIssue> {
    return await createIssueViaQueue(this.#gk, this.#queue, options, { requireTeam: true });
  }

  async findMembers(query?: string): Promise<LinearUser[]> {
    const users = await this.#gk.findMembersRaw(query);
    // The workspace member directory is visible to any workspace member, so no team attribution.
    await this.#gk.authorizeRead(this.#queue, [], {
      title: "Find members",
      description: `Looked up ${users.length} workspace member(s)${query ? ` matching "${query}"` : ""}.`,
    });
    return users.map(u => normUser(u)!).filter(Boolean);
  }
}

// ---------------------------------------------------------------------------
// Session: Team

@validateRpc()
class LinearTeamSessionImpl extends RpcTarget implements LinearTeam {
  #gk: LinearGatekeeperImpl;
  #queue: RpcStub<ApprovalQueue>;
  #teamKeyOrId: string;
  #wsKey: string;
  #teamPromise?: Promise<RawTeam>;

  constructor(gk: LinearGatekeeperImpl, queue: RpcStub<ApprovalQueue>, teamKeyOrId: string) {
    super();
    this.#gk = gk;
    this.#queue = queue;
    this.#teamKeyOrId = teamKeyOrId;
    this.#wsKey = gk.workspaceKey();
  }

  [Symbol.dispose](): void {
    disposeStub(this.#queue);
  }

  #team(): Promise<RawTeam> {
    if (!this.#teamPromise) {
      this.#teamPromise = this.#gk.findTeamRaw(this.#teamKeyOrId).catch(err => {
        this.#teamPromise = undefined;
        throw err;
      });
    }
    return this.#teamPromise;
  }

  async getMetadata(): Promise<LinearTeamMetadata> {
    const team = await this.#team();
    await this.#gk.authorizeRead(this.#queue, [team.id], {
      title: "Read team info",
      description: `Read metadata for team **${team.key} · ${team.name}**.`,
    });
    return normTeamSummary(team, this.#wsKey);
  }

  async listIssues(filter?: LinearIssueFilter): Promise<Cursor<LinearIssueSummary>> {
    const team = await this.#team();
    const first = clampPageSize(filter?.resultsPerPage);
    const args = { ...issueArgs(filter), teamId: team.id };
    return new StreamingCursor<RawIssue, LinearIssueSummary>(
      this.#gk,
      this.#queue.dup(),
      after => this.#gk.issuesPage(args, after, first),
      raw => normIssueSummary(raw, this.#wsKey),
      items => ({ title: "List team issues", description: `Listed ${items.length} issue(s) in team ${team.key}.` }),
      () => [team.id],
    );
  }

  async searchIssues(query: LinearIssueSearch): Promise<Cursor<LinearIssueSummary>> {
    const team = await this.#team();
    const first = clampPageSize(query.resultsPerPage);
    const args = { ...issueArgs(query), teamId: team.id };
    return new StreamingCursor<RawIssue, LinearIssueSummary>(
      this.#gk,
      this.#queue.dup(),
      after => this.#gk.searchPage(query.text, args, after, first),
      raw => normIssueSummary(raw, this.#wsKey),
      items => ({ title: "Search team issues", description: `Searched team ${team.key} for "${query.text}" (${items.length} result(s)).` }),
      () => [team.id],
    );
  }

  async getIssue(id: string): Promise<LinearIssue> {
    const team = await this.#team();
    return new LinearIssueImpl(this.#gk, this.#queue.dup(), id, team.id);
  }

  async createIssue(options: LinearCreateIssueOptions): Promise<LinearIssue> {
    const team = await this.#team();
    return await createIssueViaQueue(this.#gk, this.#queue, { ...options, teamId: team.id }, { requireTeam: false }, team.id);
  }

  async listWorkflowStates(): Promise<LinearWorkflowState[]> {
    const team = await this.#team();
    const states = await this.#gk.workflowStatesRaw(team.id);
    await this.#gk.authorizeRead(this.#queue, [team.id], {
      title: "List workflow states",
      description: `Listed ${states.length} workflow state(s) for team ${team.key}.`,
    });
    return states.map(normState).toSorted((a, b) => (a.position ?? 0) - (b.position ?? 0));
  }

  async listLabels(): Promise<LinearLabel[]> {
    const team = await this.#team();
    const labels = await this.#gk.labelsForDisplay(team.id);
    await this.#gk.authorizeRead(this.#queue, [team.id], {
      title: "List labels",
      description: `Listed ${labels.length} label(s) for team ${team.key}.`,
    });
    return labels.map(normLabel);
  }

  async createLabel(name: string, options?: LinearCreateLabelOptions): Promise<LinearLabel> {
    const team = await this.#team();
    // Check real labels and any pending-created ones, so two creates can't collide on the same
    // name (which would also collide on the `~label:<name>` provisional id).
    const existing = await this.#gk.labelsForDisplay(team.id);
    // The duplicate check and the description reveal this team, so on a workspace binding the log
    // must only reach observers who may see it. Authorized after the read, as in listLabels, so a
    // failed read records nothing.
    await this.#gk.authorizeRead(this.#queue, [team.id], {
      title: "Read team for new label",
      description: `Read team ${team.key} and its labels to create a label.`,
    });
    if (existing.some(l => l.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`A label named "${name}" already exists in team ${team.key}.`);
    }
    const synthetic: RawLabel = { id: `~label:${name}`, name, color: options?.color ?? null };
    await this.#gk.enqueue(
      this.#queue,
      { kind: "createLabel", teamId: team.id, name, color: options?.color, description: options?.description,
        synthetic, title: `Create label "${name}"` },
      {
        title: `Create label "${name}" in ${team.key}`,
        ...describeCreateLabel(team, name, options),
        implementsRevert: true,
      },
    );
    // Pending approval — return the same provisional descriptor that listLabels will show.
    return normLabel(synthetic);
  }

  async listProjects(options?: LinearPageOptions): Promise<Cursor<LinearProjectSummary>> {
    const team = await this.#team();
    const first = clampPageSize(options?.resultsPerPage);
    return new StreamingCursor<RawProject, LinearProjectSummary>(
      this.#gk,
      this.#queue.dup(),
      after => this.#gk.projectsPage(team.id, after, first, options?.includeArchived ?? false),
      normProjectSummary,
      items => ({ title: "List team projects", description: `Listed ${items.length} project(s) for team ${team.key}.` }),
      // Team-scoped listing: the projects are reached through this team, so attribute to it.
      () => [team.id],
    );
  }

  async listCycles(options?: LinearPageOptions): Promise<Cursor<LinearCycleSummary>> {
    const team = await this.#team();
    const first = clampPageSize(options?.resultsPerPage);
    return new StreamingCursor<RawCycle, LinearCycleSummary>(
      this.#gk,
      this.#queue.dup(),
      after => this.#gk.cyclesPage(team.id, after, first),
      normCycle,
      items => ({ title: "List cycles", description: `Listed ${items.length} cycle(s) for team ${team.key}.` }),
      () => [team.id],
    );
  }

  async listMembers(): Promise<LinearUser[]> {
    const team = await this.#team();
    const members = await this.#gk.teamMembersRaw(team.id);
    await this.#gk.authorizeRead(this.#queue, [team.id], {
      title: "List team members",
      description: `Listed ${members.length} member(s) of team ${team.key}.`,
    });
    return members.map(m => normUser(m)!).filter(Boolean);
  }
}

// ---------------------------------------------------------------------------
// Session: Issue

@validateRpc()
class LinearIssueImpl extends RpcTarget implements LinearIssue {
  #gk: LinearGatekeeperImpl;
  #queue: RpcStub<ApprovalQueue>;
  #ref: string;
  #wsKey: string;
  // When set, this handle is limited to issues in this team (a team-scoped grant). Prevents a
  // team grant from reaching issues in other teams via getIssue / setParent.
  #teamScope?: string;

  constructor(gk: LinearGatekeeperImpl, queue: RpcStub<ApprovalQueue>, ref: string, teamScope?: string) {
    super();
    this.#gk = gk;
    this.#queue = queue;
    this.#ref = ref;
    this.#wsKey = gk.workspaceKey();
    this.#teamScope = teamScope;
  }

  [Symbol.dispose](): void {
    disposeStub(this.#queue);
  }

  // Fetch this issue, enforcing the team scope (if any) so a team grant can't reach other teams.
  // Methods that enqueue an action use #requireIssueForAction, which also authorizes the team.
  // Actions stage the returned issue's `id` as their issueRef: the UUID of a real issue, or the
  // `~N` provisional ID of one whose create is still pending, which keeps them tied to that create.
  async #requireIssue(): Promise<RawIssue> {
    const issue = await this.#gk.issueRaw(this.#ref);
    if (this.#teamScope && issue.team.id !== this.#teamScope) {
      throw new Error(`Issue ${issue.identifier} is not in the team this connection is limited to.`);
    }
    return issue;
  }

  // #requireIssue for a method that enqueues an action. The description shows the issue's IDs,
  // title, state, labels and assignee, so on a workspace binding the log must only reach observers
  // who may see the issue's team (and `extraTeamIds`, such as a new parent's team).
  async #requireIssueForAction(extraTeamIds: string[] = []): Promise<RawIssue> {
    const issue = await this.#requireIssue();
    await this.#gk.authorizeRead(this.#queue, [issue.team.id, ...extraTeamIds], {
      title: `Read issue ${issue.identifier}`,
      description: `Read issue ${issueLabel(issue)} to describe an action on it.`,
    });
    return issue;
  }

  async getDetails(): Promise<LinearIssueDetails> {
    const issue = await this.#requireIssue();
    await this.#gk.authorizeRead(this.#queue, this.#gk.issueTeamIds(issue), {
      title: `Read issue ${issue.identifier}`,
      description: `Read details of issue ${issueLabel(issue)}.`,
    });
    return normIssueDetails(issue, this.#wsKey);
  }

  async setTitle(title: string): Promise<void> {
    const issue = await this.#requireIssueForAction();
    await this.#gk.enqueue(
      this.#queue,
      { kind: "updateIssue", issueRef: issue.id, input: { title },
        previous: { title: issue.title }, patch: { title }, title: `Set title of ${issue.identifier}` },
      { title: `Rename ${issue.identifier}`,
        ...onIssue(issue, label => `Change the title of ${label}.`)
          .inline("Current title", issue.title)
          .inline("New title", title)
          .finish(),
        implementsRevert: true },
    );
  }

  async setDescription(descriptionMarkdown: string): Promise<void> {
    const issue = await this.#requireIssueForAction();
    await this.#gk.enqueue(
      this.#queue,
      { kind: "updateIssue", issueRef: issue.id, input: { description: descriptionMarkdown },
        previous: { description: issue.description ?? "" }, patch: { description: descriptionMarkdown },
        title: `Edit description of ${issue.identifier}` },
      { title: `Edit description of ${issue.identifier}`,
        ...onIssue(issue, label => `Replace the description of ${label}.`)
          .verbatim("New description", descriptionMarkdown, "markdown")
          .finish(),
        implementsRevert: true },
    );
  }

  async setState(state: string): Promise<void> {
    const issue = await this.#requireIssueForAction();
    const states = await this.#gk.workflowStatesRaw(issue.team.id);
    const target = states.find(s => s.name.toLowerCase() === state.toLowerCase());
    if (!target) {
      throw new Error(`No workflow state named "${state}" in team ${issue.team.key}.`);
    }
    await this.#gk.enqueue(
      this.#queue,
      { kind: "updateIssue", issueRef: issue.id, input: { stateId: target.id },
        previous: { stateId: issue.state?.id }, patch: { state: target },
        title: `Move ${issue.identifier} to ${target.name}` },
      { title: `Move ${issue.identifier} to ${target.name}`,
        ...onIssue(issue, label => `Change the state of ${label}.`)
          .inline("Current state", issue.state?.name ?? "Unknown")
          .inline("New state", target.name)
          .inline("New state ID", target.id)
          .finish(),
        implementsRevert: true },
    );
  }

  async setAssignee(assignee: string | null): Promise<void> {
    const issue = await this.#requireIssueForAction();
    let assigneeId: string | null = null;
    let assigneeUser: RawUser | null = null;
    let label = "Unassign";
    if (assignee !== null) {
      assigneeUser = await this.#gk.resolveMemberRaw(assignee);
      assigneeId = assigneeUser.id;
      label = `Assign to ${plainInline(assigneeUser.displayName ?? assigneeUser.name)}`;
    }
    await this.#gk.enqueue(
      this.#queue,
      { kind: "updateIssue", issueRef: issue.id, input: { assigneeId },
        previous: { assigneeId: issue.assignee?.id ?? null }, patch: { assignee: assigneeUser },
        title: `${label} (${issue.identifier})` },
      { title: `${label}: ${issue.identifier}`,
        ...(assigneeUser
          ? describeAssignee(onIssue(issue, name => `Assign issue ${name}.`), assigneeUser)
          : onIssue(issue, name => `Unassign issue ${name}.`)).finish(),
        implementsRevert: true },
    );
  }

  async setPriority(priority: LinearPriority): Promise<void> {
    const issue = await this.#requireIssueForAction();
    await this.#gk.enqueue(
      this.#queue,
      { kind: "updateIssue", issueRef: issue.id, input: { priority: PRIORITY_TO_NUM[priority] },
        previous: { priority: issue.priority }, patch: { priority: PRIORITY_TO_NUM[priority] },
        title: `Set priority of ${issue.identifier}` },
      { title: `Set priority of ${issue.identifier} to ${priority}`,
        ...onIssue(issue, label => `Change the priority of ${label}.`)
          .inline("Priority", priority)
          .finish(),
        implementsRevert: true },
    );
  }

  async addLabels(labels: string[]): Promise<void> {
    const issue = await this.#requireIssueForAction();
    // Resolve against real labels *and* labels created earlier in this session that haven't been
    // applied yet — those are attachable too (their ids resolve to the real label at apply time).
    const teamLabels = await this.#gk.labelsForDisplay(issue.team.id);
    const byName = new Map(teamLabels.map(l => [l.name.toLowerCase(), l]));
    const resolved: RawLabel[] = [];
    for (const name of labels) {
      const found = byName.get(name.toLowerCase());
      if (!found) {
        throw new Error(
          `No label named "${name}" exists in team ${issue.team.key}. ` +
          `Create it with createLabel() first.`);
      }
      resolved.push(found);
    }
    await this.#gk.enqueue(
      this.#queue,
      { kind: "addLabels", issueRef: issue.id, labelIds: resolved.map(l => l.id), labels: resolved,
        title: `Add labels to ${issue.identifier}` },
      { title: `Add labels to ${issue.identifier}`,
        ...describeLabels(onIssue(issue, label => `Add labels to ${label}.`), resolved)
          .finish(),
        implementsRevert: true },
    );
  }

  async removeLabels(labels: string[]): Promise<void> {
    const issue = await this.#requireIssueForAction();
    const removeNames = new Set(labels.map(l => l.toLowerCase()));
    // Map the requested names to the label ids currently on the issue; ignore names not present.
    const removed = (issue.labels?.nodes ?? []).filter(l => removeNames.has(l.name.toLowerCase()));
    const removeIds = removed.map(l => l.id);
    await this.#gk.enqueue(
      this.#queue,
      { kind: "removeLabels", issueRef: issue.id, labelIds: removeIds, title: `Remove labels from ${issue.identifier}` },
      { title: `Remove labels from ${issue.identifier}`,
        ...(removed.length > 0
          ? describeLabels(onIssue(issue, label => `Remove labels from ${label}.`), removed)
          : onIssue(issue, label =>
            `Remove labels from ${label}. None of the named labels is on this issue, so its labels stay as they are.`))
          .finish(),
        implementsRevert: true },
    );
  }

  async setProject(projectId: string | null): Promise<void> {
    // An empty id means no project, as the description says.
    projectId = projectId || null;
    const issue = await this.#requireIssueForAction();
    const project = projectId ? await this.#gk.getProjectRaw(projectId) : null;
    if (projectId && !project) throw new Error(`Project not found: ${projectId}`);
    await this.#gk.enqueue(
      this.#queue,
      { kind: "updateIssue", issueRef: issue.id, input: { projectId },
        previous: { projectId: issue.project?.id ?? null }, patch: { project },
        title: `Set project of ${issue.identifier}` },
      { title: `${projectId ? "Move" : "Remove"} ${issue.identifier} ${projectId ? "into a project" : "from its project"}`,
        ...(projectId
          ? onIssue(issue, label => `Move ${label} into a project.`)
            .inline("Project ID", projectId).finish()
          : onIssue(issue, label => `Remove ${label} from its project.`)
            .finish()),
        implementsRevert: true },
    );
  }

  async setDueDate(date: string | null): Promise<void> {
    // An empty date clears it, as the description says.
    date = date || null;
    const issue = await this.#requireIssueForAction();
    await this.#gk.enqueue(
      this.#queue,
      { kind: "updateIssue", issueRef: issue.id, input: { dueDate: date },
        previous: { dueDate: issue.dueDate ?? null }, patch: { dueDate: date },
        title: `Set due date of ${issue.identifier}` },
      { title: `Set due date of ${issue.identifier}`,
        ...(date
          ? onIssue(issue, label => `Set the due date of ${label}.`).inline("Due date", date).finish()
          : onIssue(issue, label => `Clear the due date of ${label}.`).finish()),
        implementsRevert: true },
    );
  }

  async setParent(parentId: string | null): Promise<void> {
    let resolvedParentId: string | null = null;
    let parentOverlay: NonNullable<RawIssue["parent"]> | null = null;
    const parentTeamIds: string[] = [];
    if (parentId !== null) {
      const parent = await this.#gk.issueRaw(parentId);
      if (this.#teamScope && parent.team.id !== this.#teamScope) {
        throw new Error(`Parent issue ${parent.identifier} is not in the team this connection is limited to.`);
      }
      resolvedParentId = parent.id;
      parentOverlay = {
        id: parent.id, identifier: parent.identifier, url: parent.url, title: parent.title, team: { id: parent.team.id },
      };
      parentTeamIds.push(parent.team.id);
    }
    const issue = await this.#requireIssueForAction(parentTeamIds);
    await this.#gk.enqueue(
      this.#queue,
      { kind: "updateIssue", issueRef: issue.id, input: { parentId: resolvedParentId },
        previous: { parentId: issue.parent?.id ?? null }, patch: { parent: parentOverlay },
        title: `Set parent of ${issue.identifier}` },
      { title: `${parentId ? "Set" : "Clear"} parent of ${issue.identifier}`,
        ...(parentOverlay
          ? describeParent(onIssue(issue, label => `Make ${label} a sub-issue.`), parentOverlay).finish()
          : onIssue(issue, label => `Detach ${label} from its parent.`).finish()),
        implementsRevert: true },
    );
  }

  async readComments(options?: LinearPageOptions): Promise<Cursor<LinearComment>> {
    // Resolve the issue (also enforcing team scope, if any) so the comment thread can be attributed
    // to the issue's team, which a workspace binding reports.
    const issue = await this.#requireIssue();
    const teamId = issue.team.id;
    const ref = this.#ref;
    const first = clampPageSize(options?.resultsPerPage);
    return new StreamingCursor<RawComment, LinearComment>(
      this.#gk,
      this.#queue.dup(),
      after => this.#gk.commentsPage(ref, after, first, issue),
      normComment,
      items => ({ title: `Read comments on ${ref}`, description: `Read ${items.length} comment(s) on issue ${ref}.` }),
      () => [teamId],
    );
  }

  async postComment(bodyMarkdown: string): Promise<void> {
    const issue = await this.#requireIssueForAction();
    const synthetic: RawComment = {
      id: this.#gk.nextProvisionalCommentId(),
      body: bodyMarkdown,
      url: issue.url,
      createdAt: new Date().toISOString(),
      user: null,
    };
    await this.#gk.enqueue(
      this.#queue,
      { kind: "postComment", issueRef: issue.id, body: bodyMarkdown, synthetic, title: `Comment on ${issue.identifier}` },
      { title: `Comment on ${issue.identifier}`,
        ...onIssue(issue, label => `Post a comment on ${label}.`)
          .verbatim("Comment", bodyMarkdown, "markdown")
          .finish(),
        implementsRevert: true },
    );
  }

  async createSubIssue(options: LinearCreateIssueOptions): Promise<LinearIssue> {
    const issue = await this.#requireIssue();
    // Always scope the sub-issue handle to the parent issue's team, so an issue-scoped grant (which
    // has no #teamScope of its own) can't use the returned handle to queue cross-team mutations.
    return await createIssueViaQueue(
      this.#gk, this.#queue,
      { ...options, teamId: issue.team.id, parentId: issue.id },
      { requireTeam: false },
      issue.team.id);
  }

  async archive(): Promise<void> {
    const issue = await this.#requireIssueForAction();
    await this.#gk.enqueue(
      this.#queue,
      { kind: "archive", issueRef: issue.id, archived: true, title: `Archive ${issue.identifier}` },
      { title: `Archive ${issue.identifier}`,
        ...onIssue(issue, label => `Archive issue ${label}.`).finish(),
        implementsRevert: true },
    );
  }

  async unarchive(): Promise<void> {
    const issue = await this.#requireIssueForAction();
    await this.#gk.enqueue(
      this.#queue,
      { kind: "archive", issueRef: issue.id, archived: false, title: `Unarchive ${issue.identifier}` },
      { title: `Unarchive ${issue.identifier}`,
        ...onIssue(issue, label => `Restore archived issue ${label}.`).finish(),
        implementsRevert: true },
    );
  }
}

// ---------------------------------------------------------------------------
// Shared helpers

// How an issue is named in description prose. The title is agent text for an issue created in this
// workspace and provider text otherwise; either way it is flattened so it cannot open Markdown or
// HTML structure that would hide the fields after it.
function issueLabel(issue: RawIssue): string {
  return `**${plainInline(issue.identifier)} ${plainInline(issue.title)}**`;
}

// Issue IDs of the form `~N` stand for an issue a pending createIssue makes (see
// nextProvisionalIssueId); applyAction swaps in the ID Linear assigned once that create is applied.
function isProvisionalIssueId(id: string): boolean {
  return id.startsWith("~");
}

// Label IDs of the form `~label:<name>` stand for a label a pending createLabel makes; applyAction
// swaps in the ID Linear assigned once that create is applied.
function isProvisionalLabelId(id: string): boolean {
  return id.startsWith("~label:");
}

const PROVISIONAL_ISSUE_NOTE =
  "_This ID stands for an issue that an earlier pending action creates, whose description shows " +
  "it as its provisional ID. Applying this action sends the ID Linear assigns to that issue; " +
  "rejecting that action drops this one._";

const PROVISIONAL_LABEL_NOTE =
  "_An ID starting with `~label:` stands for a label that an earlier pending action creates. " +
  "Applying this action uses the ID Linear assigns to that label._";

const LINEAR_ISSUE_ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%235E6AD2'/%3E%3Ccircle cx='8' cy='8' r='4' fill='none' stroke='%23fff' stroke-width='1.8'/%3E%3C/svg%3E";

const LINEAR_COMMENT_ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%235E6AD2'/%3E%3Cpath d='M4 5.2h8v4.8H7.2L5 11.8V10H4z' fill='%23fff'/%3E%3C/svg%3E";

const WORKFLOW_STATE_TONE: Record<string, CardTone> = {
  triage: "warning",
  backlog: "neutral",
  unstarted: "neutral",
  started: "info",
  completed: "success",
  canceled: "danger",
};

const PRIORITY_TONE: Record<LinearPriority, CardTone> = {
  none: "neutral",
  low: "neutral",
  medium: "warning",
  high: "warning",
  urgent: "danger",
};

function workflowStateTone(type: string | undefined): CardTone {
  return (type && WORKFLOW_STATE_TONE[type]) || "neutral";
}

// Opens the description of an action on an existing issue: the gatekeeper's summary, naming the
// issue by its identifier and title, then the exact ID the stored action applies to.
function onIssue(issue: RawIssue, summary: (label: string) => string): ActionDescriptionBuilder {
  const builder = buildDescription(summary(issueLabel(issue))).inline("Issue ID", issue.id);
  if (isProvisionalIssueId(issue.id)) builder.prose(PROVISIONAL_ISSUE_NOTE);
  return builder;
}

// Names a resolved user exactly. Display names need not be unique, so the ID and email go beside it.
function describeAssignee(builder: ActionDescriptionBuilder, user: RawUser): ActionDescriptionBuilder {
  builder.inline("Assignee", user.displayName ?? user.name).inline("Assignee ID", user.id);
  if (user.email) builder.inline("Assignee email", user.email);
  return builder;
}

// Names resolved labels by name, then lists the exact IDs the action sends.
function describeLabels(builder: ActionDescriptionBuilder, labels: readonly RawLabel[]): ActionDescriptionBuilder {
  builder.list("Labels", labels.map(l => l.name)).list("Label IDs", labels.map(l => l.id));
  if (labels.some(l => isProvisionalLabelId(l.id))) builder.prose(PROVISIONAL_LABEL_NOTE);
  return builder;
}

// Names a parent issue by identifier, then gives the exact ID the action sends.
function describeParent(
  builder: ActionDescriptionBuilder, parent: NonNullable<RawIssue["parent"]>,
): ActionDescriptionBuilder {
  builder.inline("Parent issue", parent.identifier).inline("Parent issue ID", parent.id);
  if (isProvisionalIssueId(parent.id)) builder.prose(PROVISIONAL_ISSUE_NOTE);
  return builder;
}

function fieldTextValue(description: ActionDescription, label: string): string | undefined {
  const field = description.fields?.find(f => f.label === label);
  if (!field || field.truncated !== undefined) return undefined;
  if (field.kind === "inline" || field.kind === "text") return field.value;
  return undefined;
}

function fieldListValue(description: ActionDescription, label: string): string[] | undefined {
  const field = description.fields?.find(f => f.label === label);
  if (!field || field.truncated !== undefined) return undefined;
  return field.kind === "list" ? field.items : undefined;
}

// Formats a Linear assignee with unique identity (email, falling back to ID) and labels app users
// because assigning a coding-agent app can trigger a billed run.
function formatAssigneeCard(user: RawUser): string {
  const name = user.displayName ?? user.name;
  const identity = user.email ?? user.id;
  const base = identity && identity !== name ? `${name} (${identity})` : name;
  return user.app ? `${base} (app)` : base;
}

// On-demand approval card rendered strictly from the gatekeeper's pending `StoredAction` and the
// submitted `ActionDescription` (no provider API calls, nothing stored in Overseer SQL).
function renderLinearActionCard(action: StoredAction, description: ActionDescription) {
  switch (action.kind) {
    case "createIssue": {
      const attrs: ItemCardAttribute[] = [];
      if (action.synthetic.assignee) {
        attrs.push({ label: "Assignee", value: formatAssigneeCard(action.synthetic.assignee) });
      }
      const labelNodes = action.synthetic.labels?.nodes ?? [];
      if (labelNodes.length) {
        attrs.push({ label: "Labels", value: { kind: "tags", items: labelNodes.map(l => l.name) } });
      }
      if (action.input.priority !== undefined) {
        const p = numToPriority(action.input.priority);
        attrs.push({ label: "Priority", value: { kind: "badge", label: p, tone: PRIORITY_TONE[p] } });
      }
      if (action.input.dueDate) attrs.push({ label: "Due date", value: action.input.dueDate });
      if (action.synthetic.parent) attrs.push({ label: "Parent", value: action.synthetic.parent.identifier });
      return itemCard({
        iconUrl: LINEAR_ISSUE_ICON,
        key: `${action.synthetic.team.key} / new`,
        ...(action.synthetic.state
          ? { status: { label: action.synthetic.state.name, tone: workflowStateTone(action.synthetic.state.type) } }
          : {}),
        title: action.input.title,
        ...(action.input.description ? { body: action.input.description } : {}),
        ...(attrs.length ? { attributes: attrs } : {}),
      });
    }
    case "createLabel": {
      const attrs: ItemCardAttribute[] = [];
      if (action.color !== undefined) attrs.push({ label: "Color", value: action.color });
      return itemCard({
        iconUrl: LINEAR_ISSUE_ICON,
        key: "new label",
        title: action.name,
        ...(action.description !== undefined ? { body: action.description } : {}),
        ...(attrs.length ? { attributes: attrs } : {}),
      });
    }
    case "updateIssue": {
      const attrs: ItemCardAttribute[] = [];
      if (action.patch.title !== undefined) {
        const before = fieldTextValue(description, "Current title") ?? action.previous.title;
        attrs.push({ label: "Title", ...(before !== undefined ? { before } : {}), value: action.patch.title });
      }
      if (action.patch.state !== undefined) {
        const before = fieldTextValue(description, "Current state");
        attrs.push({
          label: "State",
          ...(before !== undefined ? { before: { kind: "badge" as const, label: before, tone: "neutral" as const } } : {}),
          value: { kind: "badge", label: action.patch.state.name, tone: workflowStateTone(action.patch.state.type) },
        });
      }
      if ("assignee" in action.patch) {
        attrs.push({
          label: "Assignee",
          value: action.patch.assignee ? formatAssigneeCard(action.patch.assignee) : "",
        });
      }
      if (action.patch.priority !== undefined) {
        const p = numToPriority(action.patch.priority);
        attrs.push({ label: "Priority", value: { kind: "badge", label: p, tone: PRIORITY_TONE[p] } });
      }
      if ("dueDate" in action.patch) {
        attrs.push({ label: "Due date", value: action.patch.dueDate ?? "" });
      }
      if ("parent" in action.patch) {
        attrs.push({ label: "Parent", value: action.patch.parent?.identifier ?? "" });
      }
      if (attrs.length === 0 && action.patch.description === undefined) return null;
      return itemCard({
        iconUrl: LINEAR_ISSUE_ICON,
        ...(action.patch.state
          ? { status: { label: action.patch.state.name, tone: workflowStateTone(action.patch.state.type) } }
          : {}),
        title: action.patch.title ?? description.title,
        ...(action.patch.description !== undefined ? { body: action.patch.description } : {}),
        ...(attrs.length ? { attributes: attrs } : {}),
      });
    }
    case "addLabels":
      return itemCard({
        iconUrl: LINEAR_ISSUE_ICON,
        title: description.title,
        attributes: [{ label: "Add labels", value: { kind: "tags", items: action.labels.map(l => l.name) } }],
      });
    case "removeLabels": {
      const names = fieldListValue(description, "Labels");
      if (!names || names.length === 0) return null;
      return itemCard({
        iconUrl: LINEAR_ISSUE_ICON,
        title: description.title,
        attributes: [{ label: "Remove labels", value: { kind: "tags", items: names } }],
      });
    }
    case "postComment":
      return itemCard({
        iconUrl: LINEAR_COMMENT_ICON,
        title: description.title,
        body: action.body,
      });
    case "archive":
      return null;
  }
}

// Every field the new label will carry. Color and description are sent only when given.
function describeCreateLabel(team: RawTeam, name: string, options: LinearCreateLabelOptions | undefined): RenderedDescription {
  const builder = buildDescription(`Create a new label in team ${plainInline(team.key)}.`)
    .inline("Team ID", team.id)
    .inline("Name", name);
  if (options?.color !== undefined) builder.inline("Color", options.color);
  if (options?.description !== undefined) builder.verbatim("Description", options.description);
  return builder.finish();
}

// Every field the new issue will carry, with the agent's values shown in full and the resolved
// provider objects named beside the exact IDs the create sends.
function describeCreateIssue(
  team: RawTeam,
  options: LinearCreateIssueOptions,
  provisionalId: string,
  resolved: {
    stateObj: RawWorkflowState | null;
    assigneeObj: RawUser | null;
    labelObjs: RawLabel[];
    parentObj: RawIssue["parent"];
  },
): RenderedDescription {
  const builder = buildDescription(`Create a new issue in team ${plainInline(team.key)}.`)
    .inline("Team ID", team.id)
    .inline("Provisional ID", provisionalId)
    .inline("Title", options.title)
    .verbatim("Description", options.descriptionMarkdown ?? "", "markdown");
  if (resolved.stateObj) {
    builder.inline("State", resolved.stateObj.name).inline("State ID", resolved.stateObj.id);
  }
  if (resolved.assigneeObj) describeAssignee(builder, resolved.assigneeObj);
  if (resolved.labelObjs.length) describeLabels(builder, resolved.labelObjs);
  if (options.priority) builder.inline("Priority", options.priority);
  if (options.projectId) builder.inline("Project ID", options.projectId);
  if (options.dueDate) builder.inline("Due date", options.dueDate);
  if (resolved.parentObj) describeParent(builder, resolved.parentObj);
  return builder.finish();
}

function issueArgs(filter: LinearIssueFilter | undefined): IssuePageArgs {
  return {
    state: filter?.state,
    assignee: filter?.assignee,
    labels: filter?.labels,
    priority: filter?.priority,
    projectId: filter?.projectId,
    sort: filter?.sort,
    includeArchived: filter?.includeArchived,
  };
}

async function createIssueViaQueue(
  gk: LinearGatekeeperImpl,
  queue: RpcStub<ApprovalQueue>,
  options: LinearCreateIssueOptions,
  opts: { requireTeam: boolean },
  teamScope?: string,
): Promise<LinearIssue> {
  if (!options.teamId && !options.teamKey && opts.requireTeam) {
    throw new Error("createIssue requires a teamKey (or teamId) at this granularity.");
  }
  const teamKeyOrId = options.teamId ?? options.teamKey;
  if (!teamKeyOrId) throw new Error("Could not determine which team to create the issue in.");
  const team = await gk.findTeamRaw(teamKeyOrId);
  const teamId = team.id;

  const input: IssueCreateInput = {
    teamId,
    title: options.title,
    description: options.descriptionMarkdown,
    priority: options.priority ? PRIORITY_TO_NUM[options.priority] : undefined,
    // Empty strings are omitted, matching the description's truthiness checks.
    projectId: options.projectId || undefined,
    dueDate: options.dueDate || undefined,
  };

  // Resolve display objects alongside the ids so the pending issue can be simulated faithfully.
  let stateObj: RawWorkflowState | null = null;
  if (options.state) {
    const states = await gk.workflowStatesRaw(teamId);
    const target = states.find(s => s.name.toLowerCase() === options.state!.toLowerCase());
    if (!target) throw new Error(`No workflow state named "${options.state}" in this team.`);
    input.stateId = target.id;
    stateObj = target;
  }
  let assigneeObj: RawUser | null = null;
  if (options.assignee) {
    assigneeObj = await gk.resolveMemberRaw(options.assignee);
    input.assigneeId = assigneeObj.id;
  }
  const labelObjs: RawLabel[] = [];
  if (options.labels && options.labels.length > 0) {
    // Resolve against real + pending-created labels, like addLabels; provisional `~label:` ids
    // are resolved to real ids in applyAction.
    const teamLabels = await gk.labelsForDisplay(teamId);
    const byName = new Map(teamLabels.map(l => [l.name.toLowerCase(), l]));
    for (const name of options.labels) {
      const found = byName.get(name.toLowerCase());
      if (!found) throw new Error(`No label named "${name}" in the team. Create it with createLabel() first.`);
      labelObjs.push(found);
    }
    input.labelIds = labelObjs.map(l => l.id);
  }
  let projectObj: RawProject | null = null;
  if (options.projectId) {
    projectObj = await gk.getProjectRaw(options.projectId);
  }
  let parentObj: RawIssue["parent"] = null;
  let parentTeamId: string | undefined;
  if (options.parentId) {
    const parent = await gk.issueRaw(options.parentId);
    input.parentId = parent.id;
    parentObj = {
      id: parent.id, identifier: parent.identifier, url: parent.url, title: parent.title, team: { id: parent.team.id },
    };
    parentTeamId = parent.team.id;
  }

  // The description shows the team, state, label and parent names and the assignee's email, so on
  // a workspace binding the log must only reach observers who may see those teams.
  await gk.authorizeRead(queue, [teamId, parentTeamId ?? teamId], {
    title: "Read team for new issue",
    description: "Read the team, workflow state, labels, assignee and parent issue named in a new issue.",
  });

  const provisionalId = gk.nextProvisionalIssueId();
  const now = new Date().toISOString();
  const synthetic: RawIssue = {
    id: provisionalId,
    identifier: provisionalId,
    url: `https://linear.app/${gk.workspaceKey()}/issue/${provisionalId}`,
    title: options.title,
    description: options.descriptionMarkdown ?? "",
    priority: input.priority ?? 0,
    createdAt: now,
    updatedAt: now,
    dueDate: options.dueDate || null,
    state: stateObj,
    assignee: assigneeObj,
    labels: { nodes: labelObjs, pageInfo: { hasNextPage: false, endCursor: null } },
    team,
    project: projectObj,
    parent: parentObj,
    cycle: null,
  };

  await gk.enqueue(
    queue,
    { kind: "createIssue", input, provisionalId, synthetic, title: `Create issue "${options.title}"` },
    { title: `Create issue "${options.title}"`,
      ...describeCreateIssue(team, options, provisionalId, { stateObj, assigneeObj, labelObjs, parentObj }),
      implementsRevert: true },
  );

  return new LinearIssueImpl(gk, queue.dup(), provisionalId, teamScope);
}
