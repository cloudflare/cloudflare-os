import { CredentialsExpiredError, isCredentialsExpired, type RefreshCredentials } from "@gadgets/gatekeeper-kit/credentials";
import { validateBranchName } from "@gadgets/gatekeeper-kit/git-transport";
import {
  isInvalidGrant, mergeOAuthTokens, OAuthClient, OAuthResponseError, oauthRefresh,
} from "@gadgets/gatekeeper-kit/oauth-client";
import type { UserAccount } from "./github";
import {
  ISSUE_PROJECTS_QUERY, PROJECT_FIELDS_QUERY, connectionPage, normalizeMilestone, normalizeProjectField,
  type IssueProjectsResponse, type MilestoneResponse, type PlanningPage, type ProjectFieldsResponse,
} from "./github-planning";
import type { GitHubMilestone, GitHubMilestoneFilter, GitHubProjectItem, GitHubProjectFieldValue } from "./types";

/**
 * A GitHub OAuth grant. An expiring grant -- the default for OAuth apps registered since August
 * 2026, opt-in before -- also carries `refreshToken` and `expiresAt`: its access token lasts eight
 * hours, and each refresh rotates both tokens. A grant without them does not expire.
 */
export type GitHubOAuthGrant = {
  accessToken: string;
  scopes: string[];
  refreshToken?: string;
  /** Absolute access-token expiry, epoch milliseconds. */
  expiresAt?: number;
};

export type GitHubSimpleUser = {
  id: number;
  login: string;
  name?: string | null;
  avatar_url: string;
  html_url: string;
};

export type GitHubLabelResponse = {
  name: string;
  color?: string;
  description?: string | null;
};

export type GitHubRepoResponse = {
  node_id?: string;
  id: number;
  name: string;
  full_name: string;
  html_url: string;
  description?: string | null;
  visibility?: "public" | "private" | "internal";
  private?: boolean;
  default_branch: string;
  owner: GitHubSimpleUser;
  /** The authenticated account's permissions on the repository. */
  permissions?: { admin: boolean };
};

export type GitHubIssueResponse = {
  milestone?: MilestoneResponse | null;
  number: number;
  html_url: string;
  title: string;
  state: "open" | "closed";
  state_reason?: "completed" | "not_planned" | "reopened" | null;
  body?: string | null;
  user: GitHubSimpleUser | null;
  labels: GitHubLabelResponse[];
  assignees?: GitHubSimpleUser[];
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  comments: number;
  pull_request?: {
    html_url?: string | null;
    url?: string | null;
  };
};

export type GitHubPullRequestBranchResponse = {
  ref: string;
  sha: string;
  repo: GitHubRepoResponse | null;
};

export type GitHubPullRequestResponse = {
  milestone?: MilestoneResponse | null;
  number: number;
  html_url: string;
  title: string;
  state: "open" | "closed";
  body?: string | null;
  user: GitHubSimpleUser | null;
  labels: GitHubLabelResponse[];
  assignees?: GitHubSimpleUser[];
  requested_reviewers?: GitHubSimpleUser[];
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  comments: number;
  draft: boolean;
  merged_at?: string | null;
  mergeable?: boolean | null;
  /** Why it can or cannot merge, e.g. `clean` or `blocked`; unset until GitHub has computed it. */
  mergeable_state?: string | null;
  commits: number;
  additions: number;
  deletions: number;
  changed_files: number;
  head: GitHubPullRequestBranchResponse;
  base: GitHubPullRequestBranchResponse;
};

export type GitHubIssueCommentResponse = {
  id: number;
  html_url: string;
  body?: string | null;
  user: GitHubSimpleUser | null;
  created_at: string;
  updated_at: string;
};

export type GitHubPullRequestReviewResponse = {
  id: number;
  body?: string | null;
  state: string;
  html_url: string;
  user: GitHubSimpleUser | null;
  submitted_at?: string | null;
  commit_id?: string | null;
};

export type GitHubPullRequestReviewCommentResponse = {
  id: number;
  pull_request_review_id?: number | null;
  in_reply_to_id?: number;
  html_url: string;
  body?: string | null;
  user: GitHubSimpleUser | null;
  created_at: string;
  updated_at: string;
  path: string;
  line?: number;
  original_line?: number;
  side?: "LEFT" | "RIGHT";
  start_line?: number | null;
  original_start_line?: number | null;
  start_side?: "LEFT" | "RIGHT" | null;
  subject_type?: "line" | "file";
  position?: number | null;
  original_position?: number | null;
};

export type GitHubPullFileResponse = {
  sha?: string;
  filename: string;
  status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged";
  previous_filename?: string;
  additions: number;
  deletions: number;
  patch?: string;
};

export type GitHubBranchResponse = {
  name: string;
  commit: {
    sha: string;
  };
  protected?: boolean;
};

export type GitHubTagResponse = {
  name: string;
  commit: {
    sha: string;
  };
};

/** A repository webhook as this gatekeeper configures one: JSON payloads, signed with `secret`. */
export type GitHubRepoWebhookConfig = {
  url: string;
  secret: string;
  events: readonly string[];
};

/** A repository webhook, as GitHub reports one (never with its secret). */
export type GitHubRepoWebhookResponse = {
  id: number;
  active?: boolean;
  events?: string[];
  /** Where and how it delivers: `content_type` `"json"` or `"form"`; `insecure_ssl` `"0"` verifies TLS. */
  config: { url?: string; content_type?: string; insecure_ssl?: string | number };
};

/** One attempt at a webhook delivery, as the webhook's delivery log lists it. */
export type GitHubWebhookDeliveryResponse = {
  id: number;
  /** The delivery's `X-GitHub-Delivery` id, which every redelivery of it keeps. */
  guid: string;
  delivered_at: string;
  /** The HTTP status the attempt was answered with. */
  status_code: number;
};

function webhookBody({ url, secret, events }: GitHubRepoWebhookConfig) {
  return { active: true, events, config: { url, secret, content_type: "json", insecure_ssl: "0" } };
}

/** Bounds one read of a webhook's delivery log, at 100 attempts a page. */
const MAX_DELIVERY_PAGES = 10;
/**
 * Bounds one listing of a repository's webhooks, at 100 a page: far beyond the 20 per event that
 * GitHub allows a repository, for any likely number of events.
 */
const MAX_WEBHOOK_PAGES = 20;

/** The `cursor` of the page a `Link` header names as the next, if any. */
function nextCursor(headers: Headers): string | undefined {
  const next = headers.get("Link")?.split(",").find(link => /;\s*rel="next"/.test(link));
  const url = next?.match(/<([^>]+)>/)?.[1];
  return (url && URL.parse(url)?.searchParams.get("cursor")) || undefined;
}

/** A commit author/committer identity as recorded in the git commit object itself. */
export type GitHubGitIdentityResponse = {
  name?: string | null;
  email?: string | null;
  date?: string | null;
};

export type GitHubCommitResponse = {
  sha: string;
  html_url: string;
  commit: {
    message: string;
    author?: GitHubGitIdentityResponse | null;
    committer?: GitHubGitIdentityResponse | null;
    tree?: {
      sha: string;
    };
  };
  author?: GitHubSimpleUser | null;
  parents: Array<{
    sha: string;
  }>;
  /** Present on single-commit lookups; omitted from list responses. */
  stats?: {
    additions: number;
    deletions: number;
    total: number;
  };
};

export type GitHubCompareResponse = {
  base_commit: {
    sha: string;
  };
  /**
   * The merge base of the two compared commits (what a three-dot compare diffs from). GitHub
   * documents it as always present; it is optional here so a malformed response is handled
   * explicitly (see `mergeBaseOfCompare` in github.ts) rather than crashing on a blind read.
   */
  merge_base_commit?: {
    sha: string;
  };
  commits?: GitHubCommitResponse[];
  total_commits: number;
  files?: GitHubPullFileResponse[];
};

/** One entry of a git tree object, as the git-data trees API reports it. */
export type GitHubGitTreeEntryResponse = {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
};

export type GitHubGitTreeResponse = {
  sha: string;
  tree: GitHubGitTreeEntryResponse[];
  truncated?: boolean;
};

type GitHubGitBlobResponse = {
  sha: string;
  size: number;
  content: string;
  encoding: string;
};

/** A check run, as the checks API reports it. */
export type GitHubCheckRunResponse = {
  id: number;
  /** The GraphQL node id. */
  node_id: string;
  head_sha: string;
  name: string;
  html_url: string | null;
  details_url: string | null;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  output: {
    title: string | null;
    summary: string | null;
    text: string | null;
    annotations_count: number;
  };
  app: { name: string; slug?: string } | null;
};

export type GitHubCheckAnnotationResponse = {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: string | null;
  title: string | null;
  message: string;
};

/** A GitHub Actions job, as the workflow jobs API reports it. */
export type GitHubWorkflowJobResponse = {
  id: number;
  run_id: number;
  run_attempt?: number;
  head_sha: string;
  name: string;
  workflow_name?: string | null;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string | null;
  /** The job's check run, `.../check-runs/<id>`. */
  check_run_url: string;
  steps?: Array<{ number: number; name: string; status: string; conclusion: string | null }>;
};

/** A GitHub Actions workflow run, as the workflow runs API reports it. */
export type GitHubWorkflowRunResponse = {
  id: number;
  name?: string | null;
  event: string;
  head_branch: string | null;
  head_sha: string;
  status: string | null;
  conclusion: string | null;
  run_attempt?: number;
  created_at: string;
  updated_at: string;
  run_started_at?: string;
  html_url: string;
  actor?: GitHubSimpleUser | null;
};

/** One entry of a repository's activity log. */
export type GitHubActivityResponse = {
  after: string;
  timestamp: string;
  activity_type: string;
};

/** One rule that applies to a branch, from any ruleset. */
export type GitHubBranchRuleResponse = {
  type: string;
  parameters?: { required_status_checks?: Array<{ context: string }> };
};

/** The required status checks of a branch's classic protection, where the reader may see them. */
export type GitHubBranchProtectionChecksResponse = {
  contexts?: string[];
  checks?: Array<{ context: string }>;
};

/** A GraphQL error: `path` names the field it nulled, when it concerns one. */
export type GitHubGraphqlError = { message: string; type?: string; path?: (string | number)[] };

/** A GraphQL response: `data` may be partial when `errors` is set. */
export type GitHubGraphqlResult<T> = {
  data: T;
  errors: GitHubGraphqlError[];
  headers?: Headers;
  httpStatus?: number;
};

export class GitHubApiError extends Error {
  status: number;
  /** Actual HTTP transport status from GitHub (differs from `status` for HTTP 200 GraphQL error payloads). */
  httpStatus: number;
  details?: unknown;
  isAuthError: boolean;
  /**
   * Whether GitHub refused the request for a rate limit:
   * - `"confirmed"`: 429, HTTP 200 GraphQL rate limit, or a readable 403 with positive rate-limit
   *   body evidence and no SAML/structured denial (safe to degrade to fallback or start a cooldown).
   * - `"suspected"`: an ambiguous 403 carrying rate-limit headers without confirmed body evidence
   *   (callers that treat non-rate-limited 403 as a refusal should fail closed instead).
   * - `false`: no rate-limit signal.
   */
  rateLimit: "confirmed" | "suspected" | false;
  /** Whether response headers reported zero remaining primary quota (`x-ratelimit-remaining: 0`). */
  quotaExhausted: boolean;
  /** Whether this error was raised locally because a pinned repository moved or redirected out of bounds. */
  outOfBoundRepository: boolean;
  /** Epoch ms when GitHub says a rate-limited request may be retried, if reported in headers. */
  retryAfterAt?: number;

  constructor(
    status: number,
    message: string,
    details?: unknown,
    headers?: Headers,
    options?: {
      rateLimit?: "confirmed" | "suspected" | false;
      outOfBoundRepository?: boolean;
      httpStatus?: number;
      bodyUnreadable?: boolean;
    },
  ) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.httpStatus = options?.httpStatus ?? status;
    this.details = details;
    this.isAuthError = status === 401;
    this.outOfBoundRepository = options?.outOfBoundRepository ?? false;
    const bodyUnreadable = options?.bodyUnreadable ?? false;
    const remainingZero = headers?.get("x-ratelimit-remaining")?.trim() === "0";
    const bodyErrors = details && typeof details === "object" && "errors" in details && Array.isArray(details.errors)
      ? details.errors as GitHubGraphqlError[]
      : undefined;
    const hasSsoRequired = /\brequired\b/i.test(headers?.get("x-github-sso") ?? "");
    const hasStructuredDenial = bodyErrors !== undefined && graphqlErrorStatus(bodyErrors) !== 502;
    const rateLimitInMessage = /\b(?:api rate limit|secondary rate limit|rate limit exceeded|abuse detection)\b/i.test(message);
    const rateLimitInBody = bodyErrors !== undefined && isGraphqlRateLimitError(bodyErrors);
    const confirmed403RateLimit = status === 403 && !bodyUnreadable && !hasSsoRequired && !hasStructuredDenial
      && (rateLimitInMessage || rateLimitInBody);
    this.quotaExhausted = remainingZero;
    const confirmed = status === 429 || confirmed403RateLimit;
    const suspected = status === 403 && (
      remainingZero ||
      headers?.has("retry-after") === true ||
      /\bsecondary rate limit\b/i.test(message) ||
      rateLimitInBody
    );
    this.rateLimit = options?.rateLimit ?? (confirmed ? "confirmed" : suspected ? "suspected" : false);
    if (this.rateLimit === "confirmed" || this.quotaExhausted) {
      this.retryAfterAt = parseRetryAfterAt(headers);
    }
  }
}

/** Thrown when a caller's `beforeFetch` guard cancels a request immediately before `fetch()`. */
export class GitHubRequestSkippedError extends Error {
  constructor() {
    super("GitHub request skipped before dispatch.");
    this.name = "GitHubRequestSkippedError";
  }
}

/**
 * Raised when a GitHub HTTP fetch or 2xx response body read fails at the transport/parsing layer
 * (including workerd's plain `Error("Network connection lost.")`, timeouts, or malformed 200 JSON).
 */
export class GitHubTransportError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error || cause instanceof DOMException ? cause.message : String(cause), { cause });
    this.name = "GitHubTransportError";
  }
}

async function fetchGitHub(url: URL, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    throw new GitHubTransportError(error);
  }
}

type RequestOptions = {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  auth?: "bearer" | "basic" | "none";
  headers?: Record<string, string | undefined>;
  okStatuses?: number[];
  /**
   * Answer a redirect to an https location off the API host with the redirect itself, unfollowed,
   * as for a download GitHub hands off to its blob storage.
   */
  externalRedirect?: true;
  /** Synchronous guard invoked after credential retrieval, immediately before `fetch()`. */
  beforeFetch?: () => boolean;
  /** Keep HTTP status and headers authoritative even if reading or parsing an error body fails. */
  preserveErrorStatus?: true;
  boundedText?: number;
  basicAuth?: {
    username: string;
    password: string;
  };
};

/**
 * A repository with its GitHub id, which survives renames and owner transfers and is never reused.
 * A request beneath `/repos/<owner>/<repo>` is sent beneath `/repositories/<id>` instead (see
 * requestUrl): the same address GitHub redirects a renamed repository's old path to, and one no
 * other repository can take over, as a repository created under a deleted or renamed one's freed
 * name takes over that name.
 */
export type PinnedRepo = { owner: string; repo: string; id: number };

export type RequestResult<T> = {
  data: T;
  headers: Headers;
  status: number;
};

export type ConditionalRequestResult<T> =
  | { status: 304; headers: Headers }
  | { status: 200; headers: Headers; data: T };

export type ConditionalRequestOptions = {
  ifNoneMatch?: string;
  /** Keep HTTP status and headers authoritative even if reading or parsing an error body fails. */
  preserveErrorStatus?: true;
};

const API_BASE_URL = "https://api.github.com";
const LOGIN_BASE_URL = "https://github.com";
const API_VERSION = "2022-11-28";
const DEFAULT_ACCEPT = "application/vnd.github+json";
const USER_AGENT = "Cloudflare-Gadgets";
const REQUEST_TIMEOUT_MS = 30_000;
const GIT_UPLOAD_PACK_TIMEOUT_MS = 120_000;
/** Also covers streaming the log body, which may run to tens of megabytes. */
const LOG_DOWNLOAD_TIMEOUT_MS = 120_000;

function encodeBasicAuth(username: string, password: string): string {
  return btoa(`${username}:${password}`);
}

async function parseBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 304) {
    return undefined;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return await response.json();
  }

  return await response.text();
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400 && status !== 304;
}

const REPO_ROOT_PATH = /^\/repos\/[^/]+\/[^/]+$/;
const REPO_ID_PATH = /^\/repositories\/\d+$/;

/**
 * Where a request for `path` is sent: with `pin`, a path beneath the pinned repository's name goes
 * to the same path beneath its id (see PinnedRepo); every other path is sent as given.
 */
function requestUrl(path: string, pin: PinnedRepo | undefined): URL {
  const url = new URL(path, API_BASE_URL);
  if (!pin) return url;
  const prefix = `/repos/${encodeURIComponent(pin.owner)}/${encodeURIComponent(pin.repo)}`;
  const suffix = url.pathname.slice(prefix.length);
  if (url.pathname.startsWith(prefix) && (suffix === "" || suffix.startsWith("/"))) {
    url.pathname = `/repositories/${pin.id}${suffix}`;
  }
  return url;
}

/**
 * The URL to re-issue a redirected request to, built rather than taken from `location`. Only an
 * unpinned request for a repository's root is followed, to `/repositories/<id>`: GitHub redirects
 * a renamed or transferred repository there, and at the root the id can only be that same
 * repository's. A pinned request is addressed by id already, and beneath a repository GitHub
 * redirects only into another one, as for a transferred issue.
 */
function redirectTarget(url: URL, location: string | null, pin: PinnedRepo | undefined): URL | undefined {
  const moved = location === null ? null : URL.parse(location);
  if (pin || moved?.origin !== API_BASE_URL) return undefined;
  return REPO_ROOT_PATH.test(url.pathname) && REPO_ID_PATH.test(moved.pathname)
    ? new URL(`${moved.pathname}${url.search}`, API_BASE_URL) : undefined;
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("GitHub README exceeds the 256 KiB limit.");
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function request<T>(
  method: string,
  path: string,
  options: RequestOptions = {},
  getToken?: () => Promise<string>,
  pin?: PinnedRepo,
): Promise<RequestResult<T>> {
  const url = requestUrl(path, pin);

  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }

  const headers = new Headers({
    Accept: DEFAULT_ACCEPT,
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": API_VERSION,
  });

  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (value !== undefined) {
      headers.set(key, value);
    }
  }

  const authMode = options.auth ?? "bearer";
  if (authMode === "bearer") {
    if (!getToken) {
      throw new Error("Bearer auth requested without a token callback");
    }
    headers.set("Authorization", `Bearer ${await getToken()}`);
  } else if (authMode === "basic") {
    if (!options.basicAuth) {
      throw new Error("Basic auth requested without credentials");
    }
    headers.set(
      "Authorization",
      `Basic ${encodeBasicAuth(options.basicAuth.username, options.basicAuth.password)}`,
    );
  }

  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.body);
  }

  const init: RequestInit = { method, headers, body, redirect: "manual" };
  // A redirect off the API host to another https origin, such as GitHub's blob storage.
  const handedOff = (r: Response) => {
    const location = URL.parse(r.headers.get("location") ?? "");
    return options.externalRedirect === true && isRedirect(r.status) &&
      location?.protocol === "https:" && location.origin !== API_BASE_URL;
  };
  if (options.beforeFetch && !options.beforeFetch()) {
    throw new GitHubRequestSkippedError();
  }
  let response = await fetchGitHub(url, init);
  if (isRedirect(response.status) && !handedOff(response)) {
    const target = redirectTarget(url, response.headers.get("location"), pin);
    if (target) {
      response = await fetchGitHub(target, init);
    }
    if (!target || (isRedirect(response.status) && !handedOff(response))) {
      // The destination is withheld: it may name a repository the binding's observers cannot read.
      throw new GitHubApiError(
        response.status,
        `GitHub moved ${url.pathname} out of the bound repository; it was not followed.`,
        undefined,
        undefined,
        { outOfBoundRepository: true },
      );
    }
  }
  if (isRedirect(response.status)) {
    await response.body?.cancel();
    return { data: undefined as T, headers: response.headers, status: response.status };
  }

  if (options.boundedText !== undefined) {
    if (!response.ok) {
      await response.body?.cancel();
      throw new GitHubApiError(response.status,
        `GitHub README unavailable or access denied (HTTP ${response.status}).`);
    }
    return {
      data: await readBoundedText(response, options.boundedText) as T,
      headers: response.headers,
      status: response.status,
    };
  }

  if (!response.ok && !(options.okStatuses ?? []).includes(response.status)) {
    let parsed: unknown;
    let bodyUnreadable = false;
    if (options.preserveErrorStatus) {
      try {
        parsed = await parseBody(response);
      } catch {
        // Keep HTTP status and headers authoritative even if reading or parsing the error body fails.
        bodyUnreadable = true;
      }
    } else {
      parsed = await parseBody(response);
    }
    let message = `${response.status} ${response.statusText}`;
    if (typeof parsed === "string" && parsed.length > 0) {
      message = parsed;
    } else if (parsed && typeof parsed === "object") {
      const { message: bodyMessage, error: bodyError } = parsed as { message?: unknown; error?: unknown };
      if (typeof bodyMessage === "string" && bodyMessage.length > 0) {
        message = bodyMessage;
      } else if (typeof bodyError === "string" && bodyError.length > 0) {
        message = bodyError;
      }
      // A 422's `message` is just "Unprocessable Entity" or "Validation Failed"; what failed is in
      // `errors`, each a string or an object with its own `message` or `code`.
      const details = (parsed as { errors?: unknown }).errors;
      if (Array.isArray(details)) {
        const described = details
          .map(detail => typeof detail === "string" ? detail
            : (detail as { message?: unknown; code?: unknown } | null)?.message ?? (detail as { code?: unknown } | null)?.code)
          .filter((detail): detail is string => typeof detail === "string" && detail.length > 0);
        if (described.length > 0) message = `${message}: ${described.join("; ")}`;
      }
    }
    throw new GitHubApiError(response.status, message, parsed, response.headers, { bodyUnreadable });
  }

  let parsed: unknown;
  try {
    parsed = await parseBody(response);
  } catch (error) {
    throw new GitHubTransportError(error);
  }
  return {
    data: parsed as T,
    headers: response.headers,
    status: response.status,
  };
}

function oauthClient(clientId: string, clientSecret: string): OAuthClient {
  return new OAuthClient({
    label: "GitHub",
    client: { method: "post", id: clientId, secret: clientSecret },
    tokenEndpoint: `${LOGIN_BASE_URL}/login/oauth/access_token`,
    headers: { "User-Agent": USER_AGENT },
    scopeSeparator: ",",
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
}

export async function exchangeAuthCode(
  code: string,
  clientId: string,
  clientSecret: string,
  redirectUri: string,
): Promise<GitHubOAuthGrant> {
  const tokens = await oauthClient(clientId, clientSecret).exchangeCode({ code, redirectUri });
  const grant: GitHubOAuthGrant = {
    accessToken: tokens.accessToken,
    scopes: tokens.scopes?.map(scope => scope.trim()).filter(Boolean) ?? [],
  };
  if (tokens.refreshToken !== undefined) grant.refreshToken = tokens.refreshToken;
  if (tokens.expiresAt !== undefined) grant.expiresAt = tokens.expiresAt;
  return grant;
}

/**
 * Refreshes an expiring grant. The scopes are kept as stored, since GitHub never changes them on
 * refresh. GitHub answers a refresh token that is expired, revoked, or already used with
 * `bad_refresh_token` (in an HTTP 200), which proves the grant dead.
 */
export function refreshGitHubGrant(
  clientId: string,
  clientSecret: string,
  expiredMessage: string,
): RefreshCredentials<GitHubOAuthGrant> {
  return oauthRefresh<GitHubOAuthGrant>(oauthClient(clientId, clientSecret), {
    refreshToken: grant => grant.refreshToken,
    merge: (grant, tokens) => ({ ...mergeOAuthTokens(grant, tokens), scopes: grant.scopes }),
    isGrantDeath: error => isInvalidGrant(error)
      || (error.oauthError === "bad_refresh_token" && error.httpStatus < 500),
    expiredMessage,
  });
}

/**
 * Whether a token refresh failed only because GitHub's token endpoint was briefly unavailable: a
 * 5xx or 429 answer, or no answer at all. A transport failure takes whatever shape the runtime gives
 * it (workerd throws a plain `Error` for a dropped connection), so any failure other than a dead
 * grant or the endpoint's 4xx refusal counts.
 */
export function isTransientRefreshFailure(error: unknown): boolean {
  return error instanceof OAuthResponseError
    ? error.httpStatus >= 500 || error.httpStatus === 429
    : !isCredentialsExpired(error);
}

/**
 * Revokes one OAuth token, and only that token. The neighbouring `/applications/{id}/grant`
 * endpoint revokes every token the user holds for this OAuth app at once, which took a working
 * connection down whenever a duplicate or an abandoned pending connect for the same user was
 * revoked; a user may legitimately hold several tokens (one per connected account, plus the
 * transient sign-in grant).
 */
export async function revokeOAuthToken(
  accessToken: string,
  clientId: string,
  clientSecret: string,
): Promise<void> {
  await request<void>(
    "DELETE",
    `/applications/${encodeURIComponent(clientId)}/token`,
    {
      auth: "basic",
      basicAuth: {
        username: clientId,
        password: clientSecret,
      },
      body: {
        access_token: accessToken,
      },
    },
  );
}

/**
 * GitHub's REST API as one account. With `repo`, a request beneath its name is sent by its id (see
 * PinnedRepo) and no redirect is followed; without it, only a repository root's redirect to its id
 * is (see redirectTarget). Every other redirect fails with a GitHubApiError.
 */
export class GitHubApi {
  #getToken: () => Promise<string>;
  #repo?: PinnedRepo;

  constructor(getToken: () => Promise<string>, options: { repo?: PinnedRepo } = {}) {
    this.#getToken = getToken;
    this.#repo = options.repo;
  }

  async #request<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<RequestResult<T>> {
    return await request<T>(method, path, options, this.#getToken, this.#repo);
  }

  /** GraphQL can return HTTP 200 with partial data and errors: never serve that as complete. */
  async planningGraphql<T>(query: string, variables: Record<string, unknown>, write = false): Promise<T> {
    const permission = write ? "project write permission (OAuth project scope)" : "project read permission";
    const response = await this.#request<{ data?: T; errors?: { type?: string }[] }>(
      "POST", "/graphql", { body: { query, variables } }).catch(error => {
      // `rateLimit === false` only, not `!== "confirmed"`: a 403 merely suspected of being a rate
      // limit must keep its own error rather than be reported as a permission the user can fix.
      if (error instanceof GitHubApiError && error.status === 403 && error.rateLimit === false) {
        throw new GitHubApiError(403,
          `GitHub project access was denied. Reconnect GitHub with ${permission} and check project access.`);
      }
      throw error;
    });
    const result = response.data;
    if (result.errors?.length || !result.data) {
      const denied = result.errors?.length && result.errors.every(error =>
        ["FORBIDDEN", "NOT_FOUND", "INSUFFICIENT_SCOPES"].includes(error.type ?? ""));
      throw new GitHubApiError(denied ? 403 : 502, denied
        ? `GitHub project access was denied. Reconnect GitHub with ${permission} and check project access.`
        : "GitHub could not return complete project data. Please retry.");
    }
    return result.data;
  }

  async listMilestones(owner: string, repo: string, options: GitHubMilestoneFilter,
    page: number, perPage: number): Promise<GitHubMilestone[]> {
    const { data } = await this.#request<MilestoneResponse[]>("GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/milestones`, {
        query: { state: options.state ?? "all", sort: options.sort, direction: options.direction,
          page, per_page: perPage },
      });
    return data.map(normalizeMilestone);
  }

  async getMilestone(owner: string, repo: string, number: number): Promise<GitHubMilestone> {
    const { data } = await this.#request<MilestoneResponse>("GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/milestones/${number}`);
    return normalizeMilestone(data);
  }

  async listIssueProjects(number: number, kind: "issue" | "pull", first: number, after?: string)
    : Promise<PlanningPage<GitHubProjectItem>> {
    if (!this.#repo) throw new Error("Cannot read projects without a verified repository identity.");
    // Resolve the GraphQL node through the pinned numeric identity, including after a rename.
    const { data: repository } = await this.#request<GitHubRepoResponse>("GET", `/repositories/${this.#repo.id}`);
    if (!repository.node_id || repository.id !== this.#repo.id) {
      throw new Error("GitHub did not return the connected repository identity.");
    }
    const result = await this.planningGraphql<IssueProjectsResponse>(ISSUE_PROJECTS_QUERY,
      { repo: repository.node_id, number, first, after });
    const issue = result.node?.issueOrPullRequest;
    if (!issue || issue.__typename !== (kind === "issue" ? "Issue" : "PullRequest")) {
      throw new Error("The connected GitHub issue or pull request is no longer available.");
    }
    return connectionPage(issue.projectItems, after);
  }

  async listIssueProjectFields(number: number, kind: "issue" | "pull", item: string,
    first: number, after?: string): Promise<PlanningPage<GitHubProjectFieldValue> & { projectId: string }> {
    if (!this.#repo) throw new Error("Cannot read projects without a verified repository identity.");
    const { node } = await this.planningGraphql<ProjectFieldsResponse>(PROJECT_FIELDS_QUERY, { item, first, after });
    const content = node?.content;
    if (!node || !content || content.__typename !== (kind === "issue" ? "Issue" : "PullRequest") ||
        content.number !== number || content.repository?.databaseId !== this.#repo.id) {
      throw new Error("This project item does not belong to the connected issue or pull request.");
    }
    const page = connectionPage(node.fieldValues, after);
    return { items: page.items.map(normalizeProjectField), next: page.next, projectId: node.project.id };
  }

  /** Probe one project's ACL using this API's account, without disclosing its metadata. */
  async hasProjectAccess(id: string): Promise<boolean> {
    try {
      const { node } = await this.planningGraphql<{ node: { id?: string } | null }>(
        "query ProjectAccess($id: ID!) { node(id: $id) { ... on ProjectV2 { id } } }", { id });
      return node?.id === id;
    } catch (error) {
      // A rate limit, even an unconfirmed one, says nothing about access: fail closed and let the
      // caller retry rather than reporting the project as one this account cannot see.
      if (error instanceof GitHubApiError && error.rateLimit === false &&
          (error.status === 403 || error.status === 404)) return false;
      throw error;
    }
  }

  async #conditionalGet<T>(
    path: string,
    query: Record<string, string | number | boolean | undefined> | undefined,
    options: ConditionalRequestOptions = {},
    accept?: string,
  ): Promise<ConditionalRequestResult<T>> {
    const result = await this.#request<T>("GET", path, {
      query,
      headers: {
        ...(options.ifNoneMatch ? { "If-None-Match": options.ifNoneMatch } : undefined),
        ...(accept ? { Accept: accept } : undefined),
      },
      okStatuses: [304],
      preserveErrorStatus: options.preserveErrorStatus,
    });
    if (result.status === 304) {
      return {
        status: 304,
        headers: result.headers,
      };
    }

    return {
      status: 200,
      headers: result.headers,
      data: result.data,
    };
  }

  async getViewer(): Promise<{ user: GitHubSimpleUser; scopes: string[] }> {
    const result = await this.getViewerConditional();
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional viewer request.");
    }
    const user = result.data;
    const scopes = result.headers
      .get("x-oauth-scopes")
      ?.split(",")
      .map((scope: string) => scope.trim())
      .filter(Boolean) ?? [];

    return {
      user,
      scopes,
    };
  }

  async getViewerConditional(
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubSimpleUser>> {
    return await this.#conditionalGet<GitHubSimpleUser>("/user", undefined, options);
  }

  /**
   * Returns the account's primary, verified email (for use as a sign-in identity), or null if the
   * account has no verified email. Requires the `user:email` scope.
   */
  async getPrimaryVerifiedEmail(): Promise<string | null> {
    const result = await this.#request<Array<{
      email: string; primary: boolean; verified: boolean;
    }>>("GET", "/user/emails", {});
    const emails = result.data ?? [];
    const primary = emails.find(e => e.primary && e.verified);
    const verified = primary ?? emails.find(e => e.verified);
    return verified?.email ?? null;
  }

  async getRepo(owner: string, repo: string): Promise<GitHubRepoResponse> {
    const result = await this.getRepoConditional(owner, repo);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional repo request.");
    }
    return result.data;
  }

  async getRepoConditional(
    owner: string,
    repo: string,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubRepoResponse>> {
    return await this.#conditionalGet<GitHubRepoResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      undefined,
      options,
    );
  }

  /**
   * The repository with GitHub id `id`, whatever it is named now. `/repositories/<id>` is where
   * GitHub redirects a renamed repository's old path.
   */
  async getRepoByIdConditional(
    id: number,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubRepoResponse>> {
    return await this.#conditionalGet<GitHubRepoResponse>(`/repositories/${id}`, undefined, options);
  }

  /** Reads only the selected repository's default-branch README, bounded to 256 KiB. */
  async readReadme(owner: string, repo: string): Promise<string> {
    const result = await this.#request<string>("GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/readme`, {
        headers: { Accept: "application/vnd.github.raw+json" },
        boundedText: 256 * 1024,
      });
    return result.data;
  }

  async listRepos(options: {
    affiliation?: string;
    sort?: string;
    direction?: string;
    per_page: number;
    page: number;
  }): Promise<GitHubRepoResponse[]> {
    const result = await this.#request<GitHubRepoResponse[]>("GET", "/user/repos", { query: options });
    return result.data;
  }

  /**
   * GitHub's `/search/repositories` endpoint. Use this when the user has typed a query so we
   * only fetch the matching repos rather than enumerating their entire affiliation list. The
   * query string follows GitHub's search-syntax (e.g. "react user:jonesphillip in:name").
   */
  async searchRepos(options: {
    q: string;
    per_page: number;
    page: number;
    sort?: "stars" | "forks" | "help-wanted-issues" | "updated";
    order?: "asc" | "desc";
  }): Promise<GitHubRepoResponse[]> {
    const result = await this.#request<{ items: GitHubRepoResponse[] }>("GET", "/search/repositories", { query: options });
    return result.data.items;
  }

  // A repository's webhooks are addressed by its id, as `/repositories/<id>` is where GitHub
  // redirects a renamed repository's old path: a name a rename freed can name another repository.

  /** The repository's webhooks, every page of them. GitHub answers only a repository admin. */
  async listRepoWebhooks(repoId: number): Promise<GitHubRepoWebhookResponse[]> {
    const webhooks: GitHubRepoWebhookResponse[] = [];
    // A short page is the last.
    for (let page = 1; page <= MAX_WEBHOOK_PAGES; page++) {
      const { data } = await this.#request<GitHubRepoWebhookResponse[]>(
        "GET", `/repositories/${repoId}/hooks`, { query: { per_page: 100, page } });
      webhooks.push(...data);
      if (data.length < 100) return webhooks;
    }
    throw new Error(`Repository ${repoId} has more webhooks than can be listed.`);
  }

  /** Adds an active webhook to the repository. GitHub allows only a repository admin to. */
  async createRepoWebhook(repoId: number, webhook: GitHubRepoWebhookConfig): Promise<GitHubRepoWebhookResponse> {
    return (await this.#request<GitHubRepoWebhookResponse>(
      "POST", `/repositories/${repoId}/hooks`, { body: { name: "web", ...webhookBody(webhook) } },
    )).data;
  }

  /** Makes an existing webhook active, with exactly `webhook`'s URL, secret and events. */
  async updateRepoWebhook(
    repoId: number, hookId: number, webhook: GitHubRepoWebhookConfig,
  ): Promise<GitHubRepoWebhookResponse> {
    return (await this.#request<GitHubRepoWebhookResponse>(
      "PATCH", `/repositories/${repoId}/hooks/${hookId}`, { body: webhookBody(webhook) },
    )).data;
  }

  /** A repository webhook, which GitHub shows only to a repository admin. */
  async getRepoWebhook(repoId: number, hookId: number): Promise<GitHubRepoWebhookResponse> {
    return (await this.#request<GitHubRepoWebhookResponse>("GET", `/repositories/${repoId}/hooks/${hookId}`)).data;
  }

  /**
   * A webhook's delivery attempts since `since` (in ms since the epoch), newest first, as GitHub
   * lists them. GitHub keeps three days of them.
   */
  async listRepoWebhookDeliveries(repoId: number, hookId: number, since: number): Promise<GitHubWebhookDeliveryResponse[]> {
    const path = `/repositories/${repoId}/hooks/${hookId}/deliveries`;
    const deliveries: GitHubWebhookDeliveryResponse[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_DELIVERY_PAGES; page++) {
      const { data, headers } = await this.#request<GitHubWebhookDeliveryResponse[]>(
        "GET", path, { query: { per_page: 100, cursor } });
      const recent = data.filter(delivery => Date.parse(delivery.delivered_at) >= since);
      deliveries.push(...recent);
      cursor = nextCursor(headers);
      if (cursor === undefined || recent.length < data.length) break;
    }
    return deliveries;
  }

  /** Asks GitHub to make a webhook delivery again, which it does in its own time. */
  async redeliverRepoWebhookDelivery(repoId: number, hookId: number, deliveryId: number): Promise<void> {
    await this.#request<void>("POST", `/repositories/${repoId}/hooks/${hookId}/deliveries/${deliveryId}/attempts`);
  }

  /**
   * Deletes a webhook. A 404 is not an error, though it means either that the webhook is gone or
   * that the account may no longer manage it: GitHub answers a non-admin the same.
   */
  async deleteRepoWebhook(repoId: number, hookId: number): Promise<void> {
    await this.#request<void>("DELETE", `/repositories/${repoId}/hooks/${hookId}`, { okStatuses: [404] });
  }

  async getIssue(owner: string, repo: string, issueNumber: number): Promise<GitHubIssueResponse> {
    const result = await this.getIssueConditional(owner, repo, issueNumber);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional issue request.");
    }
    return result.data;
  }

  async getIssueConditional(
    owner: string,
    repo: string,
    issueNumber: number,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubIssueResponse>> {
    return await this.#conditionalGet<GitHubIssueResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
      undefined,
      options,
    );
  }

  async getPullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<GitHubPullRequestResponse> {
    const result = await this.getPullRequestConditional(owner, repo, pullNumber);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional pull request request.");
    }
    return result.data;
  }

  async getPullRequestConditional(
    owner: string,
    repo: string,
    pullNumber: number,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubPullRequestResponse>> {
    return await this.#conditionalGet<GitHubPullRequestResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`,
      undefined,
      options,
    );
  }

  async listIssues(
    owner: string,
    repo: string,
    options: {
      state?: string;
      labels?: string;
      creator?: string;
      assignee?: string;
      milestone?: number | "none" | "*";
      sort?: string;
      direction?: string;
      per_page: number;
      page: number;
    },
  ): Promise<GitHubIssueResponse[]> {
    const result = await this.listIssuesConditional(owner, repo, options);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional issue list request.");
    }
    return result.data;
  }

  async listIssuesConditional(
    owner: string,
    repo: string,
    query: {
      state?: string;
      labels?: string;
      creator?: string;
      assignee?: string;
      milestone?: number | "none" | "*";
      sort?: string;
      direction?: string;
      per_page: number;
      page: number;
    },
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubIssueResponse[]>> {
    return await this.#conditionalGet<GitHubIssueResponse[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
      query,
      options,
    );
  }

  async searchIssues(
    query: string,
    page: number,
    perPage: number,
    sort?: string,
    order?: string,
  ): Promise<GitHubIssueResponse[]> {
    const result = await this.searchIssuesConditional(query, page, perPage, sort, order);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional issue search request.");
    }
    return result.data.items;
  }

  async searchIssuesConditional(
    query: string,
    page: number,
    perPage: number,
    sort?: string,
    order?: string,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<{ items: GitHubIssueResponse[] }>> {
    return await this.#conditionalGet<{ items: GitHubIssueResponse[] }>(
      "/search/issues",
      {
        q: query,
        advanced_search: true,
        page,
        per_page: perPage,
        sort,
        order,
      },
      options,
    );
  }

  async listPullRequests(
    owner: string,
    repo: string,
    options: {
      state?: string;
      head?: string;
      base?: string;
      sort?: string;
      direction?: string;
      per_page: number;
      page: number;
    },
  ): Promise<GitHubPullRequestResponse[]> {
    const result = await this.listPullRequestsConditional(owner, repo, options);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional pull request list request.");
    }
    return result.data;
  }

  async listPullRequestsConditional(
    owner: string,
    repo: string,
    query: {
      state?: string;
      head?: string;
      base?: string;
      sort?: string;
      direction?: string;
      per_page: number;
      page: number;
    },
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubPullRequestResponse[]>> {
    return await this.#conditionalGet<GitHubPullRequestResponse[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      query,
      options,
    );
  }

  async listIssueComments(
    owner: string,
    repo: string,
    issueNumber: number,
    page: number,
    perPage: number,
    since?: string,
  ): Promise<GitHubIssueCommentResponse[]> {
    return (await this.#request<GitHubIssueCommentResponse[]>(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`,
      {
        query: {
          page,
          per_page: perPage,
          since,
        },
      },
    )).data;
  }

  async createIssue(
    owner: string,
    repo: string,
    options: {
      title: string;
      body?: string;
      labels?: string[];
      assignees?: string[];
    },
  ): Promise<GitHubIssueResponse> {
    return (await this.#request<GitHubIssueResponse>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
      { body: options },
    )).data;
  }

  async createPullRequest(
    owner: string,
    repo: string,
    options: {
      title: string;
      body?: string;
      head: string;
      base: string;
      draft?: boolean;
    },
  ): Promise<GitHubPullRequestResponse> {
    return (await this.#request<GitHubPullRequestResponse>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      { body: options },
    )).data;
  }

  /** One bounded page of repository users eligible for issue/PR assignment. */
  async listAssignees(owner: string, repo: string, page: number, perPage: number): Promise<GitHubSimpleUser[]> {
    return (await this.#request<GitHubSimpleUser[]>("GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/assignees`,
      { query: { page, per_page: perPage } })).data;
  }

  /** Reject ineligible users before staging an assignment GitHub would silently ignore. */
  async checkAssignee(owner: string, repo: string, login: string): Promise<void> {
    await this.#request<void>("GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/assignees/${encodeURIComponent(login)}`);
  }

  async updateIssue(
    owner: string,
    repo: string,
    issueNumber: number,
    patch: {
      title?: string;
      body?: string;
      state?: "open" | "closed";
      state_reason?: "completed" | "not_planned" | null;
      milestone?: number | null;
      assignees?: string[];
    },
  ): Promise<GitHubIssueResponse> {
    return (await this.#request<GitHubIssueResponse>(
      "PATCH",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
      { body: patch },
    )).data;
  }

  async addLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    labels: string[],
  ): Promise<GitHubLabelResponse[]> {
    return (await this.#request<GitHubLabelResponse[]>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels`,
      {
        body: { labels },
      },
    )).data;
  }

  async removeLabel(
    owner: string,
    repo: string,
    issueNumber: number,
    label: string,
  ): Promise<void> {
    await this.#request<void>(
      "DELETE",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
    );
  }

  async setLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    labels: string[],
  ): Promise<GitHubLabelResponse[]> {
    return (await this.#request<GitHubLabelResponse[]>(
      "PUT",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels`,
      {
        body: { labels },
      },
    )).data;
  }

  async createIssueComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string,
  ): Promise<GitHubIssueCommentResponse> {
    return (await this.#request<GitHubIssueCommentResponse>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`,
      {
        body: { body },
      },
    )).data;
  }

  async updateIssueComment(
    owner: string,
    repo: string,
    commentId: number,
    body: string,
  ): Promise<GitHubIssueCommentResponse> {
    return (await this.#request<GitHubIssueCommentResponse>(
      "PATCH",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${commentId}`,
      {
        body: { body },
      },
    )).data;
  }

  async deleteIssueComment(owner: string, repo: string, commentId: number): Promise<void> {
    await this.#request<void>(
      "DELETE",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${commentId}`,
    );
  }

  async listPullRequestReviews(
    owner: string,
    repo: string,
    pullNumber: number,
    page: number,
    perPage: number,
  ): Promise<GitHubPullRequestReviewResponse[]> {
    const result = await this.listPullRequestReviewsConditional(owner, repo, pullNumber, page, perPage);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional pull request review list request.");
    }
    return result.data;
  }

  async listPullRequestReviewsConditional(
    owner: string,
    repo: string,
    pullNumber: number,
    page: number,
    perPage: number,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubPullRequestReviewResponse[]>> {
    return await this.#conditionalGet<GitHubPullRequestReviewResponse[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`,
      {
        page,
        per_page: perPage,
      },
      options,
    );
  }

  async listPullRequestReviewComments(
    owner: string,
    repo: string,
    pullNumber: number,
    page: number,
    perPage: number,
    since?: string,
  ): Promise<GitHubPullRequestReviewCommentResponse[]> {
    return (await this.#request<GitHubPullRequestReviewCommentResponse[]>(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/comments`,
      {
        query: {
          page,
          per_page: perPage,
          since,
        },
      },
    )).data;
  }

  async getPullRequestReviewComment(
    owner: string,
    repo: string,
    commentId: number,
  ): Promise<GitHubPullRequestReviewCommentResponse> {
    const result = await this.getPullRequestReviewCommentConditional(owner, repo, commentId);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional review comment request.");
    }
    return result.data;
  }

  async getPullRequestReviewCommentConditional(
    owner: string,
    repo: string,
    commentId: number,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubPullRequestReviewCommentResponse>> {
    return await this.#conditionalGet<GitHubPullRequestReviewCommentResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments/${commentId}`,
      undefined,
      options,
    );
  }

  async createPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    body: {
      commit_id: string;
      body?: string;
      /** Omitted, the review is left pending. */
      event?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
      comments?: Array<{
        path: string;
        body: string;
        side?: "LEFT" | "RIGHT";
        line?: number;
        start_line?: number;
        start_side?: "LEFT" | "RIGHT";
      }>;
    },
  ): Promise<GitHubPullRequestReviewResponse & { node_id: string }> {
    return (await this.#request<GitHubPullRequestReviewResponse & { node_id: string }>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`,
      {
        body,
      },
    )).data;
  }

  /**
   * Adds a file-level comment thread to a pending review. Only GraphQL can: REST's create-review
   * `comments` take no `subject_type`, and its standalone review comment joins no review.
   */
  async addPendingReviewFileThread(reviewNodeId: string, path: string, body: string): Promise<void> {
    const { data, errors } = await this.graphql<{ addPullRequestReviewThread: { thread: { id: string } | null } | null }>(
      `mutation($review: ID!, $path: String!, $body: String!) {
        addPullRequestReviewThread(input: {
          pullRequestReviewId: $review, path: $path, body: $body, subjectType: FILE
        }) { thread { id } }
      }`,
      { review: reviewNodeId, path, body },
    );
    if (!data.addPullRequestReviewThread?.thread) {
      throw new GitHubApiError(422,
        `GitHub refused a file-level review comment: ${errors.map(error => error.message).join("; ") || "no thread"}`,
        errors);
    }
  }

  async getPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    reviewId: number,
  ): Promise<GitHubPullRequestReviewResponse> {
    return (await this.#request<GitHubPullRequestReviewResponse>(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews/${reviewId}`,
    )).data;
  }

  async submitPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    reviewId: number,
    body: { event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body?: string },
  ): Promise<GitHubPullRequestReviewResponse> {
    return (await this.#request<GitHubPullRequestReviewResponse>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews/${reviewId}/events`,
      { body },
    )).data;
  }

  /** Deletes a review that is still pending; GitHub refuses once it is submitted. */
  async deletePendingPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    reviewId: number,
  ): Promise<void> {
    await this.#request<void>(
      "DELETE",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews/${reviewId}`,
    );
  }

  async updatePullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    reviewId: number,
    body: string,
  ): Promise<GitHubPullRequestReviewResponse> {
    return (await this.#request<GitHubPullRequestReviewResponse>(
      "PUT",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews/${reviewId}`,
      {
        body: { body },
      },
    )).data;
  }

  async replyToPullRequestReviewComment(
    owner: string,
    repo: string,
    pullNumber: number,
    commentId: number,
    body: string,
  ): Promise<GitHubPullRequestReviewCommentResponse> {
    return (await this.#request<GitHubPullRequestReviewCommentResponse>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/comments/${commentId}/replies`,
      {
        body: { body },
      },
    )).data;
  }

  async updatePullRequestReviewComment(
    owner: string,
    repo: string,
    commentId: number,
    body: string,
  ): Promise<GitHubPullRequestReviewCommentResponse> {
    return (await this.#request<GitHubPullRequestReviewCommentResponse>(
      "PATCH",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments/${commentId}`,
      {
        body: { body },
      },
    )).data;
  }

  async deletePullRequestReviewComment(
    owner: string,
    repo: string,
    commentId: number,
  ): Promise<void> {
    await this.#request<void>(
      "DELETE",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments/${commentId}`,
    );
  }

  async listPullRequestFiles(
    owner: string,
    repo: string,
    pullNumber: number,
    page: number,
    perPage: number,
  ): Promise<GitHubPullFileResponse[]> {
    const result = await this.listPullRequestFilesConditional(owner, repo, pullNumber, page, perPage);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional pull request files request.");
    }
    return result.data;
  }

  async listPullRequestFilesConditional(
    owner: string,
    repo: string,
    pullNumber: number,
    page: number,
    perPage: number,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubPullFileResponse[]>> {
    return await this.#conditionalGet<GitHubPullFileResponse[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/files`,
      {
        page,
        per_page: perPage,
      },
      options,
    );
  }

  async mergePullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
    options: {
      merge_method?: "merge" | "squash" | "rebase";
      commit_title?: string;
      commit_message?: string;
      sha?: string;
    },
  ): Promise<{ sha: string; merged: boolean; message: string }> {
    return (await this.#request<{ sha: string; merged: boolean; message: string }>(
      "PUT",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/merge`,
      {
        body: options,
      },
    )).data;
  }

  /**
   * `paging` pages the compare's commit listing. Callers that only want the comparison's
   * metadata (e.g. its `merge_base_commit`) should pass `{ perPage: 1, page: 2 }`: GitHub puts
   * the full changed-files array -- up to 300 entries, patches included -- on the *first* page
   * of a compare regardless of `per_page`, while every page carries the static metadata.
   */
  async compareBranches(
    owner: string,
    repo: string,
    base: string,
    head: string,
    paging?: { perPage: number; page: number },
  ): Promise<GitHubCompareResponse> {
    const result = await this.compareBranchesConditional(owner, repo, base, head, {}, paging);
    if (result.status === 304) {
      throw new Error("GitHub unexpectedly returned 304 for an unconditional branch compare request.");
    }
    return result.data;
  }

  async compareBranchesConditional(
    owner: string,
    repo: string,
    base: string,
    head: string,
    options: ConditionalRequestOptions = {},
    paging?: { perPage: number; page: number },
  ): Promise<ConditionalRequestResult<GitHubCompareResponse>> {
    return await this.#conditionalGet<GitHubCompareResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(`${base}...${head}`)}`,
      paging === undefined ? undefined : { per_page: paging.perPage, page: paging.page },
      options,
    );
  }

  async listBranchesConditional(
    owner: string,
    repo: string,
    query: {
      protected?: boolean;
      per_page: number;
      page: number;
    },
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubBranchResponse[]>> {
    return await this.#conditionalGet<GitHubBranchResponse[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`,
      query,
      options,
    );
  }

  /**
   * Look up a single branch's current head commit sha, or null if the branch does not exist.
   * Always an unconditional, uncached read: callers use this to bind a push's expected old head,
   * which must reflect the remote's live state. Read as the exact git ref, because
   * `/branches/<name>` redirects a renamed branch's old name to the new one (as `master` does in
   * many repositories), and git has no such alias. The name is validated first: it is encoded
   * segment by segment, so a `..` segment would otherwise climb out of the repository.
   */
  async getBranchHead(owner: string, repo: string, branch: string): Promise<string | null> {
    try {
      const result = await this.#request<{ object: { sha: string } }>(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${
          validateBranchName(branch).split("/").map(encodeURIComponent).join("/")}`,
      );
      return result.data.object.sha;
    } catch (error) {
      // 409 is GitHub's answer for an empty repository, which has no branches at all.
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 409)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Whether GitHub reports a branch as protected; false for a branch that does not exist. An
   * unconditional, uncached read, since it decides whether a push may apply without a person. A
   * renamed branch's old name redirects to the new branch, which is not followed, so it counts
   * as protected: the branch it names may be.
   */
  async isBranchProtected(owner: string, repo: string, branch: string): Promise<boolean> {
    try {
      const result = await this.#request<GitHubBranchResponse>(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${
          validateBranchName(branch).split("/").map(encodeURIComponent).join("/")}`,
      );
      return result.data.protected === true;
    } catch (error) {
      if (!(error instanceof GitHubApiError)) throw error;
      if (isRedirect(error.status)) return true;
      // 409 is GitHub's answer for an empty repository, which has no branches at all.
      if (error.status === 404 || error.status === 409) return false;
      throw error;
    }
  }

  async listTagsConditional(
    owner: string,
    repo: string,
    query: {
      per_page: number;
      page: number;
    },
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubTagResponse[]>> {
    return await this.#conditionalGet<GitHubTagResponse[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tags`,
      query,
      options,
    );
  }

  /**
   * Look up a single commit. `ref` may be a full or truncated commit SHA, a branch name, or a tag
   * name; GitHub resolves truncated SHAs natively (404 if unknown or ambiguous).
   */
  async getCommitConditional(
    owner: string,
    repo: string,
    ref: string,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubCommitResponse>> {
    return await this.#conditionalGet<GitHubCommitResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
      undefined,
      options,
    );
  }

  /**
   * Resolve a ref to its commit sha only, via the same endpoint as `getCommitConditional` but
   * with GitHub's `sha` media type, so the response is the bare sha instead of the full commit
   * with its whole diff. Same ref grammar: full or truncated commit SHA, branch name, or tag
   * name (404 if unknown or ambiguous).
   */
  async getCommitShaConditional(
    owner: string,
    repo: string,
    ref: string,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<string>> {
    return await this.#conditionalGet<string>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
      undefined,
      options,
      "application/vnd.github.sha",
    );
  }

  /**
   * One level of a git tree object via the git-data API, or null if the tree is unknown to
   * GitHub. Used to enumerate the on-remote side of a simulated pull request diff when the tree
   * object is not in the workspace git cache.
   */
  async getGitTree(owner: string, repo: string, sha: string): Promise<GitHubGitTreeResponse | null> {
    try {
      return (await this.#request<GitHubGitTreeResponse>(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(sha)}`,
      )).data;
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  /**
   * A blob's raw bytes via the git-data API. Returns null if the blob is unknown to GitHub, and
   * `"oversized"` when its size exceeds `maxBytes` (the content is then never downloaded) or the
   * response is not base64 (GitHub's signal that the blob is too large to inline).
   */
  async getGitBlob(
    owner: string,
    repo: string,
    sha: string,
    maxBytes: number,
  ): Promise<Uint8Array | "oversized" | null> {
    let response: GitHubGitBlobResponse;
    try {
      response = (await this.#request<GitHubGitBlobResponse>(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(sha)}`,
      )).data;
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
    if (response.size > maxBytes || response.encoding !== "base64") {
      return "oversized";
    }
    return Uint8Array.from(atob(response.content.replace(/\s+/g, "")), char => char.charCodeAt(0));
  }

  async listCommitsConditional(
    owner: string,
    repo: string,
    query: {
      /** Branch name, tag name, or commit SHA to start listing from. */
      sha?: string;
      path?: string;
      author?: string;
      since?: string;
      until?: string;
      per_page: number;
      page: number;
    },
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubCommitResponse[]>> {
    return await this.#conditionalGet<GitHubCommitResponse[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits`,
      query,
      options,
    );
  }

  async listPullRequestCommitsConditional(
    owner: string,
    repo: string,
    pullNumber: number,
    page: number,
    perPage: number,
    options: ConditionalRequestOptions = {},
  ): Promise<ConditionalRequestResult<GitHubCommitResponse[]>> {
    return await this.#conditionalGet<GitHubCommitResponse[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/commits`,
      {
        page,
        per_page: perPage,
      },
      options,
    );
  }

  /**
   * A GraphQL query. Throws when GitHub answers with errors and no data; with partial data, the
   * fields that failed are null and `errors` says why.
   */
  async graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    options?: { beforeFetch?: () => boolean },
  ): Promise<GitHubGraphqlResult<T>> {
    const { data, headers, status: httpStatus } = await this.#request<{ data?: T | null; errors?: GitHubGraphqlError[] }>(
      "POST", "/graphql", { body: { query, variables }, beforeFetch: options?.beforeFetch, preserveErrorStatus: true });
    const errors = data.errors ?? [];
    if (data.data === undefined || data.data === null) {
      const status = graphqlErrorStatus(errors);
      const rateLimited = status === 502 && isGraphqlRateLimitError(errors);
      const message = status === 404
        ? "GitHub GraphQL resource was not found."
        : status === 403
          ? "GitHub GraphQL access was denied."
          : "GitHub GraphQL query failed.";
      throw new GitHubApiError(
        status,
        message,
        undefined,
        status === 502 ? headers : undefined,
        { rateLimit: rateLimited ? "confirmed" : false, httpStatus },
      );
    }
    return { data: data.data, errors, headers, httpStatus };
  }

  /**
   * A GraphQL query that reads `repository(owner: $owner, name: $name, followRenames:
   * $followRenames) { databaseId ... }`, with those variables supplied here. A renamed or
   * transferred repository is followed only while it is still the pinned one, by id, as REST
   * redirects are; without a pin, renames are not followed.
   */
  async queryRepository<T extends { repository: { databaseId: number | null } | null }>(
    owner: string,
    repo: string,
    query: string,
    variables: Record<string, unknown>,
    options?: { beforeFetch?: () => boolean },
  ): Promise<GitHubGraphqlResult<T>> {
    const result = await this.graphql<T>(query, {
      ...variables, owner, name: repo, followRenames: this.#repo !== undefined,
    }, options);
    const found = result.data.repository;
    if (found === null) {
      const status = result.errors.length > 0 ? graphqlErrorStatus(result.errors) : 404;
      const rateLimited = status === 502 && isGraphqlRateLimitError(result.errors);
      throw new GitHubApiError(
        status,
        status === 404 ? `Repository ${owner}/${repo} was not found.`
          : status === 403 ? `Access to repository ${owner}/${repo} was denied.`
          : `GitHub GraphQL repository query failed for ${owner}/${repo}.`,
        undefined,
        status === 502 ? result.headers : undefined,
        { rateLimit: rateLimited ? "confirmed" : false, httpStatus: result.httpStatus },
      );
    }
    if (this.#repo !== undefined && found.databaseId !== this.#repo.id) {
      const databaseIdFailed = found.databaseId === null && result.errors.some(error =>
        error.path?.length === 2 && error.path[0] === "repository" && error.path[1] === "databaseId",
      );
      if (databaseIdFailed && graphqlErrorStatus(result.errors) === 502) {
        const rateLimited = isGraphqlRateLimitError(result.errors);
        throw new GitHubApiError(
          502,
          `GitHub GraphQL repository query failed for ${owner}/${repo}.`,
          undefined,
          result.headers,
          { rateLimit: rateLimited ? "confirmed" : false, httpStatus: result.httpStatus },
        );
      }
      throw new GitHubApiError(
        404,
        `GitHub moved ${owner}/${repo} out of the bound repository; it was not followed.`,
        undefined,
        undefined,
        { outOfBoundRepository: true, httpStatus: result.httpStatus },
      );
    }
    return result;
  }

  async getCheckRun(owner: string, repo: string, checkRunId: number): Promise<GitHubCheckRunResponse> {
    return (await this.#request<GitHubCheckRunResponse>(
      "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs/${checkRunId}`)).data;
  }

  async listCheckRunAnnotations(
    owner: string, repo: string, checkRunId: number, page: number, perPage: number,
  ): Promise<GitHubCheckAnnotationResponse[]> {
    return (await this.#request<GitHubCheckAnnotationResponse[]>(
      "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs/${checkRunId}/annotations`,
      { query: { page, per_page: perPage } })).data;
  }

  async getWorkflowJob(owner: string, repo: string, jobId: number): Promise<GitHubWorkflowJobResponse> {
    return (await this.#request<GitHubWorkflowJobResponse>(
      "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${jobId}`)).data;
  }

  /**
   * Where a job's log can be downloaded from for the next minute: GitHub answers with a redirect
   * to its blob storage, which is not followed here. Null once the log is gone (404 or 410).
   */
  async getWorkflowJobLogLocation(owner: string, repo: string, jobId: number): Promise<string | null> {
    const result = await this.#request<unknown>(
      "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${jobId}/logs`,
      { externalRedirect: true, okStatuses: [404, 410] });
    if (result.status === 404 || result.status === 410) return null;
    const location = result.headers.get("location");
    if (!isRedirect(result.status) || location === null) {
      throw new GitHubApiError(result.status, `GitHub did not hand off the log of job ${jobId} for download.`);
    }
    return location;
  }

  /**
   * Downloads a log from the location `getWorkflowJobLogLocation()` returned. The location is
   * signed and off GitHub's API host, so the request carries no `Authorization`: the token must
   * never reach blob storage.
   */
  async downloadJobLog(location: string): Promise<ReadableStream<Uint8Array>> {
    const response = await fetch(location, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(LOG_DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok || response.body === null) {
      await response.body?.cancel();
      throw new GitHubApiError(response.status, `Downloading the log failed: ${response.status} ${response.statusText}`);
    }
    return response.body;
  }

  async listWorkflowRuns(owner: string, repo: string, query: {
    branch?: string; head_sha?: string; event?: string; status?: string; page: number; per_page: number;
  }): Promise<GitHubWorkflowRunResponse[]> {
    return (await this.#request<{ workflow_runs: GitHubWorkflowRunResponse[] }>(
      "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs`,
      { query: { ...query, exclude_pull_requests: true } })).data.workflow_runs;
  }

  async getWorkflowRun(owner: string, repo: string, runId: number): Promise<GitHubWorkflowRunResponse> {
    return (await this.#request<GitHubWorkflowRunResponse>(
      "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}`,
      { query: { exclude_pull_requests: true } })).data;
  }

  /** A run's jobs: those of `attempt`, or of its latest attempt. */
  async listWorkflowRunJobs(
    owner: string, repo: string, runId: number, attempt: number | undefined, page: number, perPage: number,
  ): Promise<GitHubWorkflowJobResponse[]> {
    const run = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}`;
    return (await this.#request<{ jobs: GitHubWorkflowJobResponse[] }>(
      "GET", attempt === undefined ? `${run}/jobs` : `${run}/attempts/${attempt}/jobs`,
      { query: { page, per_page: perPage, filter: attempt === undefined ? "latest" : undefined } })).data.jobs;
  }

  /**
   * The latest updates to `branch`, newest first: pushes, force pushes, its creation, merges into
   * it. Unfiltered by kind, since any of them can make a commit its head.
   */
  async listBranchActivity(owner: string, repo: string, branch: string): Promise<GitHubActivityResponse[]> {
    return (await this.#request<GitHubActivityResponse[]>(
      "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/activity`,
      { query: { ref: `refs/heads/${branch}`, direction: "desc", per_page: 30 } })).data;
  }

  /** The rules every ruleset applies to `branch`. */
  async getBranchRules(owner: string, repo: string, branch: string): Promise<GitHubBranchRuleResponse[]> {
    return (await this.#request<GitHubBranchRuleResponse[]>(
      "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/rules/branches/${
        validateBranchName(branch).split("/").map(encodeURIComponent).join("/")}`,
      { query: { per_page: 100 } })).data;
  }

  /**
   * The required status checks of `branch`'s classic protection, or undefined when it has none or
   * GitHub does not show them to this account.
   */
  async getBranchProtectionChecks(
    owner: string, repo: string, branch: string,
  ): Promise<GitHubBranchProtectionChecksResponse | undefined> {
    return (await this.#request<{ protection?: { required_status_checks?: GitHubBranchProtectionChecksResponse } }>(
      "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${
        validateBranchName(branch).split("/").map(encodeURIComponent).join("/")}`,
    )).data.protection?.required_status_checks;
  }

  /**
   * POST a git smart-HTTP protocol v2 `upload-pack` request (the git fetch endpoint, on
   * github.com rather than api.github.com) and return the raw `Response`, whose body the caller
   * streams -- see `@gadgets/gatekeeper-kit/git-transport`. Auth is Basic with the `x-access-token` username GitHub
   * specifies for token-authenticated git operations. Throws `GitHubApiError` on a non-OK
   * status (401 marks it an auth error, like every other method here), so callers get the same
   * credential-expiry handling as REST calls.
   */
  async fetchGitUploadPack(owner: string, repo: string, requestBody: Uint8Array): Promise<Response> {
    const url = `${LOGIN_BASE_URL}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git/git-upload-pack`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-git-upload-pack-request",
        Accept: "application/x-git-upload-pack-result",
        "Git-Protocol": "version=2",
        "User-Agent": USER_AGENT,
        Authorization: `Basic ${encodeBasicAuth("x-access-token", await this.#getToken())}`,
      },
      body: requestBody,
      // GitHub serves a renamed repo over smart-HTTP without redirecting, so any redirect is
      // refused (as a non-OK status) rather than followed somewhere unbound.
      redirect: "manual",
      // Longer than REQUEST_TIMEOUT_MS: the signal also covers streaming the response body,
      // which may be a pack of tens of megabytes.
      signal: AbortSignal.timeout(GIT_UPLOAD_PACK_TIMEOUT_MS),
    });
    if (!response.ok) {
      // The error body is short prose (e.g. "Repository not found"); a truncated copy makes the
      // failure actionable without trusting its size.
      const detail = (await response.text().catch(() => "")).trim().slice(0, 200);
      throw new GitHubApiError(
        response.status,
        `git fetch failed: ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`,
      );
    }
    return response;
  }

  /**
   * POST a git smart-HTTP `receive-pack` request (the git push endpoint; classic protocol -- there
   * is no v2 for receive-pack) and return the raw `Response`, whose report-status body the caller
   * parses -- see `@gadgets/gatekeeper-kit/git-transport`. The request body streams (the pack may be large), so it is
   * sent chunked. Auth and error handling mirror `fetchGitUploadPack`.
   */
  async fetchGitReceivePack(
    owner: string, repo: string, requestBody: ReadableStream<Uint8Array>,
  ): Promise<Response> {
    const url = `${LOGIN_BASE_URL}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git/git-receive-pack`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-git-receive-pack-request",
        Accept: "application/x-git-receive-pack-result",
        "User-Agent": USER_AGENT,
        Authorization: `Basic ${encodeBasicAuth("x-access-token", await this.#getToken())}`,
      },
      body: requestBody,
      redirect: "manual",
      // Same generous budget as fetch: the signal also covers streaming the pack up.
      signal: AbortSignal.timeout(GIT_UPLOAD_PACK_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).trim().slice(0, 200);
      throw new GitHubApiError(
        response.status,
        `git push failed: ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`,
      );
    }
    return response;
  }
}

/**
 * Maps a GraphQL `errors` array to an HTTP status, giving explicit NOT_FOUND / permission denials
 * precedence over transient errors anywhere in the array.
 */
export function graphqlErrorStatus(errors: readonly GitHubGraphqlError[]): number {
  if (errors.some(error => error?.type === "NOT_FOUND")) return 404;
  if (errors.some(error => error?.type === "FORBIDDEN" && !(typeof error.message === "string" && /\bsecondary rate limit\b/i.test(error.message)))) {
    return 403;
  }
  return 502;
}

const IMF_FIXDATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE_RE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
const ASCTIME_DATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/;

/**
 * Whether a GraphQL `errors` array represents a GitHub rate limit (HTTP 200 `RATE_LIMITED`
 * or secondary rate-limit error). Callers should check `graphqlErrorStatus(errors) === 502`
 * first so explicit `NOT_FOUND` / permission denials take precedence.
 */
export function isGraphqlRateLimitError(errors: readonly GitHubGraphqlError[]): boolean {
  return errors.some(error =>
    error?.type === "RATE_LIMITED"
    || (typeof error?.message === "string" && /\b(?:api|secondary) rate limit\b/i.test(error.message)));
}

/** GitHub's primary rate-limit window is 1 hour; allow 5 minutes of clock skew before treating a reset as malformed (e.g. ms vs s). */
const MAX_PRIMARY_RESET_WINDOW_MS = 65 * 60_000;

/** Parses an RFC 9110 §10.2.3 `Retry-After` header (non-negative delta seconds or HTTP-date). */
function parseRetryAfterHeader(headers: Headers | undefined, now = Date.now()): number | undefined {
  const retryAfter = headers?.get("retry-after")?.trim();
  if (!retryAfter) return undefined;
  if (/^\d+$/.test(retryAfter)) {
    const deadline = now + Number(retryAfter) * 1000;
    return Number.isSafeInteger(deadline) ? deadline : undefined;
  }
  if (IMF_FIXDATE_RE.test(retryAfter) || RFC850_DATE_RE.test(retryAfter) || ASCTIME_DATE_RE.test(retryAfter)) {
    const dateMs = Date.parse(retryAfter);
    return Number.isFinite(dateMs) ? dateMs : undefined;
  }
  return undefined;
}

/**
 * Parses the retry deadline (epoch ms) from `Retry-After` and (when primary quota is exhausted,
 * `x-ratelimit-remaining: 0`) `x-ratelimit-reset`, returning the later applicable deadline.
 */
export function parseRetryAfterAt(headers: Headers | undefined, now = Date.now()): number | undefined {
  if (!headers) return undefined;
  let deadline = parseRetryAfterHeader(headers, now);
  if (headers.get("x-ratelimit-remaining")?.trim() === "0") {
    const reset = headers.get("x-ratelimit-reset")?.trim();
    if (reset && /^\d+$/.test(reset)) {
      const resetAt = Number(reset) * 1000;
      if (Number.isSafeInteger(resetAt) && resetAt <= now + MAX_PRIMARY_RESET_WINDOW_MS) {
        deadline = deadline === undefined ? resetAt : Math.max(deadline, resetAt);
      }
    }
  }
  return deadline;
}

/** Whether `error` is `withAccountApi`'s report of a confirmed expiry: the owner has to reconnect. */
export function isConnectionExpired(error: unknown): boolean {
  return isCredentialsExpired((error as { cause?: unknown } | undefined)?.cause);
}

export const CREDENTIALS_EXPIRED_MESSAGE =
  "GitHub credentials have expired or been revoked. Please reconnect the account.";

/**
 * Runs `fn` against GitHub as `account`, a stub to it or the account itself, addressing `repo` by
 * its id (see GitHubApi). GitHub's rejection of the token a request presented is the account's to
 * adjudicate, so a token replaced while the request was in flight fails as retryable rather than
 * marking the account expired. With `replayable`, which only calls safe to run twice may pass, such
 * a failure instead reruns `fn` once with the replacement token. With `connectionGeneration`, the
 * request is optional work for that connection: it is sent only with that connection's token, and
 * fails with `GitHubRequestSkippedError` instead after a reconnect or while a token refresh fails
 * transiently (see `UserAccount.getAccessToken`).
 */
export async function withAccountApi<T>(
  account: Pick<UserAccount, "getAccessToken" | "reportTokenRejected">,
  fn: (api: GitHubApi) => Promise<T>,
  options: { replayable?: true; repo?: PinnedRepo; connectionGeneration?: string } = {},
): Promise<T> {
  for (let replays = options.replayable ? 1 : 0; ; replays--) {
    let presented: string | undefined;
    const api = new GitHubApi(async () => {
      const token = await account.getAccessToken(options.connectionGeneration);
      if (token === null) throw new GitHubRequestSkippedError();
      return (presented = token);
    }, { repo: options.repo });
    try {
      return await fn(api);
    } catch (error) {
      if (isCredentialsExpired(error)) {
        throw new Error(CREDENTIALS_EXPIRED_MESSAGE, { cause: error });
      }
      if (!(error instanceof GitHubApiError && error.isAuthError) || presented === undefined) {
        throw error;
      }
      const verdict = await account.reportTokenRejected(presented);
      if (verdict === "expired") {
        // Shaped like the known expiry above: the marked error as its cause is how callers tell an
        // expiry from a token renewed mid-request.
        // oxlint-disable-next-line eslint/preserve-caught-error -- kept as the marked error's cause.
        throw new Error(CREDENTIALS_EXPIRED_MESSAGE,
          { cause: new CredentialsExpiredError(CREDENTIALS_EXPIRED_MESSAGE, { cause: error }) });
      }
      if (verdict !== "superseded") throw error;
      if (replays > 0) continue;
      throw new Error("GitHub credentials were renewed during this request. Please retry it.",
        { cause: error });
    }
  }
}
