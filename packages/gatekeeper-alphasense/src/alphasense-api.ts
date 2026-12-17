import type {
  AiUsageNode,
  AiUsageQueryOptions,
  AiUsageResult,
  AlphaSenseCompany,
  AlphaSenseDocument,
  AlphaSenseSourceType,
  AlphaSenseWatchlist,
  AlphaSenseWorkflowAgent,
  GenSearchConversation,
  GenSearchMode,
  GenSearchRequestInput,
  GenSearchThread,
  ListWorkflowAgentsOptions,
  SearchDocumentsInput,
  SearchDocumentsResult,
  SuperAnalystArtifact,
  SuperAnalystArtifactList,
  SuperAnalystBinaryContent,
  SuperAnalystCancelResult,
  SuperAnalystFile,
  SuperAnalystFileList,
  SuperAnalystFollowUpInput,
  SuperAnalystListOptions,
  SuperAnalystMessage,
  SuperAnalystMessageList,
  SuperAnalystSession,
  SuperAnalystSessionInput,
  SuperAnalystSessionList,
  WorkflowAgentListResult,
} from "./types.d.ts";

export const DEFAULT_ALPHASENSE_AUTH_BASE_URL = "https://auth.research.alpha-sense.com";
export const DEFAULT_ALPHASENSE_API_BASE_URL = "https://api.alpha-sense.com";
export const DEFAULT_ALPHASENSE_SUPERANALYST_BASE_URL =
  "https://api.research.alpha-sense.com/superanalyst/v1";

export const GENSEARCH_MODE_CREDITS: Record<GenSearchMode, number> = {
  fast: 10,
  auto: 10,
  thinkLonger: 25,
  deepResearch: 100,
};

export const GENSEARCH_MODE_ETA: Record<GenSearchMode, string> = {
  fast: "~30 seconds",
  auto: "~30-90 seconds",
  thinkLonger: "~60-90 seconds",
  deepResearch: "~12-15 minutes",
};

export const WORKFLOW_MODE_CREDITS: Record<string, number> = {
  AUTO: 10,
  THINK_LONGER: 25,
  DEEP_RESEARCH: 100,
};

export interface AlphaSenseEndpoints {
  authBaseUrl: string;
  apiBaseUrl: string;
  superAnalystBaseUrl: string;
}

export interface AlphaSenseLiveCredentials {
  accessToken: string;
  clientId: string;
  apiKey?: string;
}

export interface TokenExchangeResult {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

export interface DecodedJwtIdentity {
  userId?: string;
  email?: string;
}

export interface OrgCreditSpendSnapshot {
  available: boolean;
  summaryText: string;
  totalCredits?: number;
  runCount?: number;
  windowDays: number;
  truncated?: boolean;
}

export class AlphaSenseAuthError extends Error {
  readonly status: number;
  readonly terminal: boolean;
  readonly code?: string;

  constructor(message: string, opts: { status: number; terminal: boolean; code?: string }) {
    super(message);
    this.name = "AlphaSenseAuthError";
    this.status = opts.status;
    this.terminal = opts.terminal;
    this.code = opts.code;
  }
}

export class AlphaSenseApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryable: boolean;
  readonly outcomeUncertain: boolean;
  readonly retryAfterSeconds?: number;
  readonly creditsRequested?: number;
  readonly creditLimitPerMinute?: number;

  constructor(
    message: string,
    opts: {
      status: number;
      code?: string;
      retryable?: boolean;
      outcomeUncertain?: boolean;
      retryAfterSeconds?: number;
      creditsRequested?: number;
      creditLimitPerMinute?: number;
    },
  ) {
    super(message);
    this.name = "AlphaSenseApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable ?? false;
    this.outcomeUncertain = opts.outcomeUncertain ?? false;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.creditsRequested = opts.creditsRequested;
    this.creditLimitPerMinute = opts.creditLimitPerMinute;
  }
}

export function resolveEndpoints(env: {
  ALPHASENSE_AUTH_BASE_URL?: string;
  ALPHASENSE_API_BASE_URL?: string;
  ALPHASENSE_SUPERANALYST_BASE_URL?: string;
}): AlphaSenseEndpoints {
  return {
    authBaseUrl: trimTrailingSlash(env.ALPHASENSE_AUTH_BASE_URL || DEFAULT_ALPHASENSE_AUTH_BASE_URL),
    apiBaseUrl: trimTrailingSlash(env.ALPHASENSE_API_BASE_URL || DEFAULT_ALPHASENSE_API_BASE_URL),
    superAnalystBaseUrl: trimTrailingSlash(
      env.ALPHASENSE_SUPERANALYST_BASE_URL || DEFAULT_ALPHASENSE_SUPERANALYST_BASE_URL,
    ),
  };
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function decodeJwtIdentity(accessToken: string): DecodedJwtIdentity {
  const parts = accessToken.split(".");
  if (parts.length < 2) return {};
  try {
    const base64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const json = atob(padded);
    const payload = JSON.parse(json) as Record<string, unknown>;
    const rawUserId =
      firstNonEmptyString(payload.userId, payload.user_id, payload.sub) ?? undefined;
    const rawEmail =
      firstNonEmptyString(
        payload.email,
        payload["https://alpha-sense.com/email"],
        payload.preferred_username,
      ) ?? undefined;
    return {
      userId: rawUserId,
      email: rawEmail,
    };
  } catch {
    return {};
  }
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

export function parseAuthResponse(
  status: number,
  bodyText: string,
  fallbackRefreshToken?: string,
): TokenExchangeResult {
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object") {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON response body (e.g. gateway error page).
  }

  const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (!accessToken) {
    const errorCode =
      typeof data.error === "string"
        ? data.error
        : typeof data.code === "string"
          ? data.code
          : undefined;
    const errorDesc =
      typeof data.error_description === "string"
        ? data.error_description
        : typeof data.message === "string"
          ? data.message
          : bodyText.slice(0, 200);
    const terminalErrorCodes = new Set([
      "Forbidden",
      "invalid_grant",
      "invalid_client",
      "unauthorized_client",
      "access_denied",
    ]);
    const terminal =
      status === 400 ||
      status === 401 ||
      status === 403 ||
      (errorCode !== undefined && terminalErrorCodes.has(errorCode));
    throw new AlphaSenseAuthError(
      `AlphaSense authentication failed (HTTP ${status}${errorCode ? ` ${errorCode}` : ""})${errorDesc ? `: ${errorDesc}` : ""}`,
      { status, terminal, code: errorCode },
    );
  }

  const expiresInSec =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in
      : 1800;
  // Refresh 60s before actual expiry (capped at half lifetime for short test tokens).
  const safetyBufferMs = Math.min(60_000, Math.floor((expiresInSec * 1000) / 2));
  const expiresAt = Date.now() + expiresInSec * 1000 - safetyBufferMs;
  const returnedRefresh =
    typeof data.refresh_token === "string" && data.refresh_token.trim().length > 0
      ? data.refresh_token.trim()
      : fallbackRefreshToken;

  return {
    accessToken,
    refreshToken: returnedRefresh,
    expiresAt,
  };
}

export async function exchangeSsoRefreshToken(
  endpoints: AlphaSenseEndpoints,
  input: { clientId: string; clientSecret: string; refreshToken: string },
): Promise<TokenExchangeResult> {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: input.refreshToken,
  });

  let resp: Response;
  try {
    resp = await fetch(`${endpoints.authBaseUrl}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });
  } catch (err) {
    throw new AlphaSenseAuthError(
      `Failed to reach AlphaSense OAuth endpoint: ${err instanceof Error ? err.message : String(err)}`,
      { status: 0, terminal: false },
    );
  }

  const bodyText = await resp.text();
  return parseAuthResponse(resp.status, bodyText, input.refreshToken);
}

export async function exchangeLegacyPasswordGrant(
  endpoints: AlphaSenseEndpoints,
  input: {
    apiKey: string;
    clientId: string;
    clientSecret: string;
    username: string;
    password: string;
  },
): Promise<TokenExchangeResult> {
  const params = new URLSearchParams({
    grant_type: "password",
    username: input.username,
    password: input.password,
    client_id: input.clientId,
    client_secret: input.clientSecret,
  });

  let resp: Response;
  try {
    resp = await fetch(`${endpoints.apiBaseUrl}/auth`, {
      method: "POST",
      headers: {
        "x-api-key": input.apiKey,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });
  } catch (err) {
    throw new AlphaSenseAuthError(
      `Failed to reach AlphaSense /auth endpoint: ${err instanceof Error ? err.message : String(err)}`,
      { status: 0, terminal: false },
    );
  }

  const bodyText = await resp.text();
  const result = parseAuthResponse(resp.status, bodyText);
  if (!result.refreshToken) {
    throw new AlphaSenseAuthError(
      "AlphaSense /auth response did not include a refresh_token; cannot establish a persistent session without storing your password.",
      { status: resp.status, terminal: true, code: "missing_refresh_token" },
    );
  }
  return result;
}

export async function exchangeLegacyRefreshToken(
  endpoints: AlphaSenseEndpoints,
  input: {
    apiKey: string;
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  },
): Promise<TokenExchangeResult> {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: input.refreshToken,
  });

  let resp: Response;
  try {
    resp = await fetch(`${endpoints.apiBaseUrl}/auth`, {
      method: "POST",
      headers: {
        "x-api-key": input.apiKey,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });
  } catch (err) {
    throw new AlphaSenseAuthError(
      `Failed to reach AlphaSense /auth refresh endpoint: ${err instanceof Error ? err.message : String(err)}`,
      { status: 0, terminal: false },
    );
  }

  const bodyText = await resp.text();
  return parseAuthResponse(resp.status, bodyText, input.refreshToken);
}

interface GraphQlErrorEntry {
  message?: string;
  extensions?: {
    code?: string;
    httpStatus?: number;
    retryAfterSeconds?: number;
    creditsRequested?: number;
    creditLimitPerMinute?: number;
  };
}

interface GraphQlEnvelope<T> {
  data?: T;
  errors?: GraphQlErrorEntry[];
}

export async function callGraphQl<T>(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  query: string,
  variables?: Record<string, unknown>,
  opts?: { isNonIdempotentStart?: boolean },
): Promise<T> {
  if (!creds.apiKey) {
    throw new AlphaSenseApiError(
      "This AlphaSense connection does not have a GraphQL API key configured. Reconnect with your API key to use GraphQL endpoints.",
      { status: 400, code: "MISSING_API_KEY", retryable: false },
    );
  }

  let resp: Response;
  try {
    resp = await fetch(`${endpoints.apiBaseUrl}/gql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": creds.apiKey,
        clientid: creds.clientId,
        Authorization: `Bearer ${creds.accessToken}`,
      },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    });
  } catch (err) {
    throw new AlphaSenseApiError(
      `AlphaSense GraphQL network error: ${err instanceof Error ? err.message : String(err)}`,
      {
        status: 0,
        code: "NETWORK_ERROR",
        retryable: !opts?.isNonIdempotentStart,
        outcomeUncertain: Boolean(opts?.isNonIdempotentStart),
      },
    );
  }

  const bodyText = await resp.text();

  if (resp.status === 401) {
    throw new AlphaSenseApiError(`AlphaSense unauthorized (HTTP 401)`, {
      status: 401,
      code: "UNAUTHENTICATED",
      retryable: false,
    });
  }

  if (resp.status === 429) {
    throw new AlphaSenseApiError(
      "AlphaSense API Gateway rate limit exceeded (HTTP 429 Too Many Requests).",
      { status: 429, code: "RATE_LIMITED", retryable: true, outcomeUncertain: false },
    );
  }

  if (resp.status >= 500) {
    throw new AlphaSenseApiError(
      `AlphaSense GraphQL server error (HTTP ${resp.status}): ${bodyText.slice(0, 200)}`,
      {
        status: resp.status,
        code: "SERVER_ERROR",
        retryable: !opts?.isNonIdempotentStart,
        outcomeUncertain: Boolean(opts?.isNonIdempotentStart),
      },
    );
  }

  if (!resp.ok) {
    throw new AlphaSenseApiError(
      `AlphaSense GraphQL request failed (HTTP ${resp.status}): ${bodyText.slice(0, 200)}`,
      { status: resp.status, retryable: false },
    );
  }

  let envelope: GraphQlEnvelope<T>;
  try {
    envelope = JSON.parse(bodyText) as GraphQlEnvelope<T>;
  } catch {
    throw new AlphaSenseApiError("AlphaSense GraphQL returned invalid JSON.", {
      status: resp.status,
      code: "INVALID_JSON",
      retryable: false,
      outcomeUncertain: Boolean(opts?.isNonIdempotentStart),
    });
  }

  if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
    const creditErr = envelope.errors.find(
      (e) => e.extensions?.code === "CREDIT_LIMIT_EXHAUSTED",
    );
    if (creditErr) {
      const ext = creditErr.extensions ?? {};
      throw new AlphaSenseApiError(
        creditErr.message || "AlphaSense per-minute AI credit limit exceeded.",
        {
          status: 429,
          code: "CREDIT_LIMIT_EXHAUSTED",
          retryable: false,
          outcomeUncertain: false,
          retryAfterSeconds: ext.retryAfterSeconds,
          creditsRequested: ext.creditsRequested,
          creditLimitPerMinute: ext.creditLimitPerMinute,
        },
      );
    }

    const unauthErr = envelope.errors.find(
      (e) => e.extensions?.code === "UNAUTHENTICATED" || e.extensions?.httpStatus === 401,
    );
    if (unauthErr) {
      throw new AlphaSenseApiError(unauthErr.message || "AlphaSense authentication failed.", {
        status: 401,
        code: "UNAUTHENTICATED",
        retryable: false,
      });
    }

    const first = envelope.errors[0]!;
    const extStatus = first.extensions?.httpStatus ?? 400;
    const isServerErr = extStatus >= 500;
    throw new AlphaSenseApiError(
      first.message || "AlphaSense GraphQL error.",
      {
        status: extStatus,
        code: first.extensions?.code,
        retryable: isServerErr && !opts?.isNonIdempotentStart,
        outcomeUncertain: isServerErr && Boolean(opts?.isNonIdempotentStart),
      },
    );
  }

  if (envelope.data === undefined || envelope.data === null) {
    throw new AlphaSenseApiError("AlphaSense GraphQL response contained no data.", {
      status: resp.status,
      code: "EMPTY_DATA",
      retryable: false,
      outcomeUncertain: Boolean(opts?.isNonIdempotentStart),
    });
  }

  return envelope.data;
}

export async function callSuperAnalystJson<T>(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  path: string,
  opts?: {
    method?: "GET" | "POST";
    body?: unknown;
    isNonIdempotentStart?: boolean;
  },
): Promise<T> {
  const method = opts?.method ?? "GET";
  const headers: Record<string, string> = {
    Authorization: `Bearer ${creds.accessToken}`,
    Accept: "application/json",
  };
  let body: string | undefined;
  if (opts?.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }

  let resp: Response;
  try {
    resp = await fetch(`${endpoints.superAnalystBaseUrl}${path}`, {
      method,
      headers,
      body,
    });
  } catch (err) {
    throw new AlphaSenseApiError(
      `AlphaSense SuperAnalyst network error: ${err instanceof Error ? err.message : String(err)}`,
      {
        status: 0,
        code: "NETWORK_ERROR",
        retryable: !opts?.isNonIdempotentStart,
        outcomeUncertain: Boolean(opts?.isNonIdempotentStart),
      },
    );
  }

  const bodyText = await resp.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    const json = JSON.parse(bodyText);
    if (json && typeof json === "object") {
      parsed = json as Record<string, unknown>;
    }
  } catch {
    // non-JSON response
  }

  if (!resp.ok) {
    const errObj =
      parsed?.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    const code = typeof errObj?.code === "string" ? errObj.code : undefined;
    const message =
      typeof errObj?.message === "string"
        ? errObj.message
        : bodyText.slice(0, 200) || `HTTP ${resp.status}`;

    if (resp.status === 401) {
      throw new AlphaSenseApiError(`SuperAnalyst unauthorized (HTTP 401): ${message}`, {
        status: 401,
        code: code ?? "UNAUTHENTICATED",
        retryable: false,
      });
    }

    const isServerErr = resp.status >= 500;
    throw new AlphaSenseApiError(
      `AlphaSense SuperAnalyst error (HTTP ${resp.status}${code ? ` ${code}` : ""}): ${message}`,
      {
        status: resp.status,
        code,
        retryable:
          (isServerErr && !opts?.isNonIdempotentStart) ||
          resp.status === 429,
        outcomeUncertain: isServerErr && Boolean(opts?.isNonIdempotentStart),
      },
    );
  }

  if (bodyText.trim().length === 0) {
    return {} as T;
  }
  if (parsed === null) {
    throw new AlphaSenseApiError("AlphaSense SuperAnalyst returned invalid JSON.", {
      status: resp.status,
      code: "INVALID_JSON",
      retryable: false,
      outcomeUncertain: Boolean(opts?.isNonIdempotentStart),
    });
  }
  return parsed as T;
}

export async function callSuperAnalystBinary(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  path: string,
): Promise<SuperAnalystBinaryContent> {
  let resp: Response;
  try {
    resp = await fetch(`${endpoints.superAnalystBaseUrl}${path}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
      },
    });
  } catch (err) {
    throw new AlphaSenseApiError(
      `AlphaSense SuperAnalyst download failed: ${err instanceof Error ? err.message : String(err)}`,
      { status: 0, code: "NETWORK_ERROR", retryable: true },
    );
  }

  if (!resp.ok) {
    const bodyText = await resp.text();
    throw new AlphaSenseApiError(
      `AlphaSense SuperAnalyst download error (HTTP ${resp.status}): ${bodyText.slice(0, 200)}`,
      {
        status: resp.status,
        code: resp.status === 401 ? "UNAUTHENTICATED" : undefined,
        retryable: resp.status >= 500 || resp.status === 429,
      },
    );
  }

  const buf = await resp.arrayBuffer();
  const contentType = resp.headers.get("content-type") || "application/octet-stream";
  const disposition = resp.headers.get("content-disposition") || "";
  const filenameMatch = /filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i.exec(disposition);
  return {
    contentType,
    filename: filenameMatch?.[1] ? decodeURIComponent(filenameMatch[1]) : undefined,
    bytes: new Uint8Array(buf),
  };
}

export async function verifyLiveAccountAccess(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
): Promise<void> {
  if (creds.apiKey) {
    await callGraphQl<{ user?: { watchlists?: Array<{ id: string }> } }>(
      endpoints,
      creds,
      "query VerifyAlphaSenseAccess { user { watchlists { id } } }",
    );
  } else {
    await callSuperAnalystJson<Record<string, unknown>>(
      endpoints,
      creds,
      "/superanalysts/default/sessions?limit=1",
    );
  }
}

export async function searchDocumentsApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  input: SearchDocumentsInput,
): Promise<SearchDocumentsResult> {
  const limit = clampInt(input.limit ?? 20, 1, 100);
  const includeSnippets = input.includeSnippets !== false;
  const snippetLimit = clampInt(input.snippetLimit ?? 3, 1, 10);

  const filter: Record<string, unknown> = {};
  if (input.filter.keyword?.query) {
    filter.keyword = {
      q: input.filter.keyword.query,
      ...(input.filter.keyword.titleOnly !== undefined
        ? { titleOnly: input.filter.keyword.titleOnly }
        : {}),
    };
  }
  if (input.filter.companies?.length) {
    filter.companies = input.filter.companies;
  }
  if (input.filter.primaryOnly !== undefined) {
    filter.primaryOnly = input.filter.primaryOnly;
  }
  if (input.filter.watchlists?.length) {
    filter.watchlists = input.filter.watchlists;
  }
  if (input.filter.types?.length) {
    filter.types = input.filter.types;
  }
  if (input.filter.date && (input.filter.date.from || input.filter.date.to)) {
    filter.date = {
      ...(input.filter.date.from ? { from: input.filter.date.from } : {}),
      ...(input.filter.date.to ? { to: input.filter.date.to } : {}),
    };
  }
  if (input.filter.docIds?.length) {
    filter.docIds = input.filter.docIds;
  }

  const sorting =
    input.sortField || input.sortDirection
      ? {
          field: input.sortField ?? "RELEVANCY",
          direction: input.sortDirection ?? "DESC",
        }
      : undefined;

  const snippetSelection = includeSnippets
    ? `snippet { statements(limit: ${snippetLimit}) { content page } }`
    : "";

  const query = `
    query SearchDocuments($filter: SearchFilter, $limit: Int, $sorting: Sorting, $cursor: String) {
      search(filter: $filter, limit: $limit, sorting: $sorting, cursor: $cursor) {
        totalCount
        cursor
        documents {
          id
          title
          type
          releasedAt
          companies {
            id
            name
            ticker
          }
          ${snippetSelection}
        }
      }
    }
  `;

  interface RawSearchResp {
    search?: {
      totalCount?: number | null;
      cursor?: string | null;
      documents?: Array<{
        id: string;
        title?: string | null;
        type?: string | null;
        releasedAt?: string | null;
        companies?: Array<{ id: string; name?: string | null; ticker?: string | null }> | null;
        snippet?: {
          statements?: Array<{ content?: string | null; page?: number | null }> | null;
        } | null;
      }> | null;
    } | null;
  }

  const data = await callGraphQl<RawSearchResp>(endpoints, creds, query, {
    filter,
    limit,
    ...(sorting ? { sorting } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
  });

  const rawDocs = data.search?.documents ?? [];
  const documents: AlphaSenseDocument[] = rawDocs.map((doc) => {
    const companies: AlphaSenseCompany[] = (doc.companies ?? []).map((c) => ({
      id: String(c.id),
      name: c.name ?? "",
      ...(c.ticker ? { ticker: c.ticker } : {}),
    }));
    const primary = companies[0];
    const snippets = (doc.snippet?.statements ?? [])
      .filter((s) => typeof s.content === "string" && s.content.length > 0)
      .map((s) => ({
        text: s.content!,
        ...(typeof s.page === "number" ? { page: s.page } : {}),
      }));
    return {
      id: String(doc.id),
      title: doc.title ?? "",
      ...(doc.type ? { type: doc.type } : {}),
      ...(doc.releasedAt ? { releasedAt: doc.releasedAt } : {}),
      ...(primary?.name ? { companyName: primary.name } : {}),
      ...(primary?.ticker ? { companyTicker: primary.ticker } : {}),
      companies,
      snippets,
    };
  });

  return {
    documents,
    totalCount: typeof data.search?.totalCount === "number" ? data.search.totalCount : null,
    cursor: typeof data.search?.cursor === "string" ? data.search.cursor : null,
  };
}

export async function lookupCompaniesApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  keyword: string,
): Promise<AlphaSenseCompany[]> {
  const trimmed = keyword.trim();
  if (!trimmed) {
    throw new AlphaSenseApiError("keyword must be a non-empty string.", {
      status: 400,
      code: "BAD_USER_INPUT",
      retryable: false,
    });
  }
  const query = `
    query LookupCompanies($filter: CompanyFilter) {
      companies(filter: $filter) {
        id
        name
        ticker
      }
    }
  `;
  const data = await callGraphQl<{
    companies?: Array<{ id: string; name?: string | null; ticker?: string | null }> | null;
  }>(endpoints, creds, query, { filter: { keyword: trimmed } });

  return (data.companies ?? []).map((c) => ({
    id: String(c.id),
    name: c.name ?? "",
    ...(c.ticker ? { ticker: c.ticker } : {}),
  }));
}

export async function listWatchlistsApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
): Promise<AlphaSenseWatchlist[]> {
  const query = `
    query ListWatchlists {
      user {
        watchlists {
          id
          name
        }
      }
    }
  `;
  const data = await callGraphQl<{
    user?: { watchlists?: Array<{ id: string; name?: string | null }> | null } | null;
  }>(endpoints, creds, query);

  return (data.user?.watchlists ?? []).map((w) => ({
    id: String(w.id),
    name: w.name ?? "",
  }));
}

export async function listSourceTypesApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
): Promise<AlphaSenseSourceType[]> {
  const query = `query ListSourceTypes { filingTypesV3 }`;
  const data = await callGraphQl<{ filingTypesV3?: string | unknown[] | null }>(
    endpoints,
    creds,
    query,
  );
  const raw = data.filingTypesV3;
  if (!raw) return [];
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.map(normalizeSourceType).filter((x): x is AlphaSenseSourceType => x !== null);
}

function normalizeSourceType(item: unknown): AlphaSenseSourceType | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const id = firstNonEmptyString(rec.id, rec.code, rec.value);
  const name = firstNonEmptyString(rec.name, rec.label, rec.title, id);
  if (!id || !name) return null;
  const children = Array.isArray(rec.children)
    ? rec.children.map(normalizeSourceType).filter((x): x is AlphaSenseSourceType => x !== null)
    : undefined;
  return {
    id,
    name,
    ...(typeof rec.category === "string" ? { category: rec.category } : {}),
    ...(children && children.length > 0 ? { children } : {}),
  };
}

export async function listWorkflowAgentsApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  options?: ListWorkflowAgentsOptions,
): Promise<WorkflowAgentListResult> {
  const limit = clampInt(options?.limit ?? 20, 1, 100);
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));
  const filter =
    options?.workflowTypes && options.workflowTypes.length > 0
      ? { workflowTypes: options.workflowTypes }
      : undefined;

  const query = `
    query ListWorkflowAgents($limit: Int, $offset: Int, $filter: WorkflowsFilterInput) {
      aiWorkflows {
        workflows(limit: $limit, offset: $offset, filter: $filter) {
          data {
            id
            name
            workflowType
            executionMode
          }
          hasMore
        }
      }
    }
  `;

  const data = await callGraphQl<{
    aiWorkflows?: {
      workflows?: {
        data?: Array<{
          id: string;
          name?: string | null;
          workflowType?: string | null;
          executionMode?: string | null;
        }> | null;
        hasMore?: boolean | null;
      } | null;
    } | null;
  }>(endpoints, creds, query, {
    limit,
    offset,
    ...(filter ? { filter } : {}),
  });

  const rows = data.aiWorkflows?.workflows?.data ?? [];
  const agents: AlphaSenseWorkflowAgent[] = rows.map((row) => {
    const mode = row.executionMode ?? "";
    const credits = mode in WORKFLOW_MODE_CREDITS ? WORKFLOW_MODE_CREDITS[mode]! : null;
    return {
      id: String(row.id),
      name: row.name ?? "",
      workflowType: row.workflowType ?? "",
      executionMode: mode,
      estimatedCredits: credits,
    };
  });

  return {
    agents,
    hasMore: Boolean(data.aiWorkflows?.workflows?.hasMore),
  };
}

export async function getAiUsageApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  options?: AiUsageQueryOptions,
): Promise<AiUsageResult> {
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const from = options?.from || thirtyDaysAgo.toISOString();
  const to = options?.to || now.toISOString();
  const first = clampInt(options?.first ?? 100, 1, 100);

  const query = `
    query GetAiUsage($input: AiUsageInput!) {
      aiUsage(input: $input) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          mode
          credits
          triggeredAt
          contactEmail
          threadId
          turnId
          clientName
          isSubagent
        }
      }
    }
  `;

  interface RawUsageResp {
    aiUsage?: {
      totalCount?: number | null;
      pageInfo?: { hasNextPage?: boolean | null; endCursor?: string | null } | null;
      nodes?: Array<{
        id: string;
        mode?: string | null;
        credits?: number | null;
        triggeredAt?: string | null;
        contactEmail?: string | null;
        threadId?: string | null;
        turnId?: string | null;
        clientName?: string | null;
        isSubagent?: boolean | null;
      }> | null;
    } | null;
  }

  const data = await callGraphQl<RawUsageResp>(endpoints, creds, query, {
    input: {
      from,
      to,
      first,
      ...(options?.after ? { after: options.after } : {}),
    },
  });

  const rawNodes = data.aiUsage?.nodes ?? [];
  const creditsByMode: Record<string, number> = {};
  let pageCredits = 0;

  const nodes: AiUsageNode[] = rawNodes.map((n) => {
    const mode = n.mode ?? "UNKNOWN";
    const credits = typeof n.credits === "number" && Number.isFinite(n.credits) ? n.credits : 0;
    pageCredits += credits;
    creditsByMode[mode] = (creditsByMode[mode] ?? 0) + credits;
    return {
      id: String(n.id),
      mode,
      credits,
      triggeredAt: n.triggeredAt ?? "",
      ...(n.contactEmail ? { contactEmail: n.contactEmail } : {}),
      ...(n.threadId ? { threadId: n.threadId } : {}),
      ...(n.turnId ? { turnId: n.turnId } : {}),
      ...(n.clientName ? { clientName: n.clientName } : {}),
      ...(typeof n.isSubagent === "boolean" ? { isSubagent: n.isSubagent } : {}),
    };
  });

  return {
    nodes,
    totalCount: typeof data.aiUsage?.totalCount === "number" ? data.aiUsage.totalCount : nodes.length,
    pageCredits,
    creditsByMode,
    hasNextPage: Boolean(data.aiUsage?.pageInfo?.hasNextPage),
    endCursor: data.aiUsage?.pageInfo?.endCursor ?? null,
    from,
    to,
  };
}

/**
 * Best-effort 30-day org credit usage snapshot for approval cards & configurator.
 * Never throws on missing beta entitlement (`aiUsage` is beta / admin-enabled).
 */
export async function getRecentOrgCreditSummary(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
): Promise<OrgCreditSpendSnapshot> {
  if (!creds.apiKey) {
    return {
      available: false,
      windowDays: 30,
      summaryText:
        "Unavailable (no GraphQL API key configured; check the AlphaSense Admin Credit Usage Dashboard for contract balance)",
    };
  }
  try {
    let totalCredits = 0;
    let totalCount = 0;
    let cursor: string | undefined;
    let pages = 0;
    let hasMore = false;
    const now = new Date();
    const from = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const to = now.toISOString();

    while (pages < 3) {
      const page = await getAiUsageApi(endpoints, creds, {
        from,
        to,
        first: 100,
        after: cursor,
      });
      totalCredits += page.pageCredits;
      totalCount = page.totalCount;
      hasMore = page.hasNextPage;
      pages += 1;
      if (!page.hasNextPage || !page.endCursor) break;
      cursor = page.endCursor;
    }

    const plus = hasMore ? "+" : "";
    const summaryText =
      `${totalCredits}${plus} credits spent across ${totalCount} org AI run(s) in the last 30 days ` +
      "(remaining contract credit balance is not exposed by the AlphaSense API — view in AlphaSense Admin Credit Usage Dashboard)";
    return {
      available: true,
      windowDays: 30,
      totalCredits,
      runCount: totalCount,
      truncated: hasMore,
      summaryText,
    };
  } catch (err) {
    if (err instanceof AlphaSenseApiError && err.status === 401) {
      throw err;
    }
    return {
      available: false,
      windowDays: 30,
      summaryText:
        "Unavailable (aiUsage Credit Usage API beta not enabled on this account — check AlphaSense Admin Credit Usage Dashboard for spend & remaining balance)",
    };
  }
}

export async function getGenSearchConversationApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  conversationId: string,
): Promise<GenSearchConversation | null> {
  const id = conversationId.trim();
  if (!id) {
    throw new AlphaSenseApiError("conversationId is required.", {
      status: 400,
      code: "BAD_USER_INPUT",
      retryable: false,
    });
  }
  const query = `
    query GetGenSearchConversation($id: String!) {
      genSearch {
        conversation(id: $id) {
          id
          markdown
          progress
          error {
            code
          }
        }
      }
    }
  `;
  const data = await callGraphQl<{
    genSearch?: {
      conversation?: {
        id: string;
        markdown?: string | null;
        progress?: number | null;
        error?: { code?: string | null; message?: string | null } | null;
      } | null;
    } | null;
  }>(endpoints, creds, query, { id });

  const conv = data.genSearch?.conversation;
  if (!conv) return null;
  return {
    id: String(conv.id),
    markdown: conv.markdown ?? null,
    progress: typeof conv.progress === "number" ? conv.progress : null,
    error: conv.error
      ? {
          ...(conv.error.code ? { code: conv.error.code } : {}),
          ...(conv.error.message ? { message: conv.error.message } : {}),
        }
      : null,
  };
}

export async function getGenSearchThreadApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  threadId: string,
): Promise<GenSearchThread | null> {
  const id = threadId.trim();
  if (!id) {
    throw new AlphaSenseApiError("threadId is required.", {
      status: 400,
      code: "BAD_USER_INPUT",
      retryable: false,
    });
  }
  const query = `
    query GetGenSearchThread($id: String!) {
      genSearch {
        thread(id: $id) {
          id
          messages {
            id
            request {
              prompt
            }
            response {
              markdown
              progress
              error {
                code
              }
            }
          }
        }
      }
    }
  `;
  const data = await callGraphQl<{
    genSearch?: {
      thread?: {
        id: string;
        messages?: Array<{
          id: string;
          request?: { prompt?: string | null } | null;
          response?: {
            markdown?: string | null;
            progress?: number | null;
            error?: { code?: string | null; message?: string | null } | null;
          } | null;
        }> | null;
      } | null;
    } | null;
  }>(endpoints, creds, query, { id });

  const thread = data.genSearch?.thread;
  if (!thread) return null;
  return {
    id: String(thread.id),
    messages: (thread.messages ?? []).map((m) => ({
      id: String(m.id),
      prompt: m.request?.prompt ?? null,
      markdown: m.response?.markdown ?? null,
      progress: typeof m.response?.progress === "number" ? m.response.progress : null,
      error: m.response?.error
        ? {
            ...(m.response.error.code ? { code: m.response.error.code } : {}),
            ...(m.response.error.message ? { message: m.response.error.message } : {}),
          }
        : null,
    })),
  };
}

export async function startGenSearchApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  input: GenSearchRequestInput,
): Promise<{ conversationId: string; mode: GenSearchMode; estimatedCredits: number }> {
  const mode: GenSearchMode = input.mode ?? "auto";
  if (!(mode in GENSEARCH_MODE_CREDITS)) {
    throw new AlphaSenseApiError(`Unsupported GenSearch mode: ${String(mode)}`, {
      status: 400,
      code: "BAD_USER_INPUT",
      retryable: false,
    });
  }
  const prompt = input.prompt.trim();
  if (!prompt) {
    throw new AlphaSenseApiError("GenSearch prompt must be non-empty.", {
      status: 400,
      code: "BAD_USER_INPUT",
      retryable: false,
    });
  }
  if (input.filters && input.documents && input.documents.length > 0) {
    throw new AlphaSenseApiError(
      "GenSearch `filters` and `documents` (AskInDoc) are mutually exclusive.",
      { status: 400, code: "BAD_USER_INPUT", retryable: false },
    );
  }

  const gqlInput: Record<string, unknown> = { prompt };
  if (input.conversationId) {
    gqlInput.conversationId = input.conversationId;
  }
  if (input.filters) {
    gqlInput.filters = input.filters;
  }
  if (input.documents?.length) {
    gqlInput.documents = input.documents;
  }
  if (input.useWebSearch !== undefined) {
    gqlInput.useWebSearch = input.useWebSearch;
  }

  // `mode` is strictly validated against GENSEARCH_MODE_CREDITS above.
  const mutation = `
    mutation StartGenSearch($input: GenSearchInput!) {
      genSearch {
        ${mode}(input: $input) {
          id
        }
      }
    }
  `;

  const data = await callGraphQl<{
    genSearch?: Record<string, { id?: string | null } | null> | null;
  }>(endpoints, creds, mutation, { input: gqlInput }, { isNonIdempotentStart: true });

  const conversationId = data.genSearch?.[mode]?.id;
  if (!conversationId) {
    throw new AlphaSenseApiError(
      `AlphaSense GenSearch (${mode}) did not return a conversation ID.`,
      { status: 500, code: "MISSING_CONVERSATION_ID", outcomeUncertain: true },
    );
  }
  return {
    conversationId: String(conversationId),
    mode,
    estimatedCredits: GENSEARCH_MODE_CREDITS[mode],
  };
}

export async function startWorkflowAgentApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  agentId: string,
): Promise<{ conversationId: string }> {
  const id = agentId.trim();
  if (!id) {
    throw new AlphaSenseApiError("agentId must be non-empty.", {
      status: 400,
      code: "BAD_USER_INPUT",
      retryable: false,
    });
  }
  const mutation = `
    mutation StartWorkflowAgent($input: AgentExecutionInput!) {
      genSearch {
        agentExecution(input: $input) {
          id
        }
      }
    }
  `;
  const data = await callGraphQl<{
    genSearch?: { agentExecution?: { id?: string | null } | null } | null;
  }>(endpoints, creds, mutation, { input: { id } }, { isNonIdempotentStart: true });

  const conversationId = data.genSearch?.agentExecution?.id;
  if (!conversationId) {
    throw new AlphaSenseApiError("AlphaSense Workflow Agent execution did not return an ID.", {
      status: 500,
      code: "MISSING_CONVERSATION_ID",
      outcomeUncertain: true,
    });
  }
  return { conversationId: String(conversationId) };
}

function buildListQuery(options?: SuperAnalystListOptions): string {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) {
    params.set("limit", String(clampInt(options.limit, 1, 100)));
  }
  if (options?.cursor) {
    params.set("cursor", options.cursor);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function normalizeSuperAnalystSession(raw: Record<string, unknown>): SuperAnalystSession {
  const errObj =
    raw.error && typeof raw.error === "object"
      ? (raw.error as Record<string, unknown>)
      : null;
  return {
    id: String(raw.id ?? ""),
    status: String(raw.status ?? "unknown"),
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
    ...(typeof raw.created_at === "string"
      ? { createdAt: raw.created_at }
      : typeof raw.createdAt === "string"
        ? { createdAt: raw.createdAt }
        : {}),
    ...(typeof raw.updated_at === "string"
      ? { updatedAt: raw.updated_at }
      : typeof raw.updatedAt === "string"
        ? { updatedAt: raw.updatedAt }
        : {}),
    ...(raw.metadata && typeof raw.metadata === "object"
      ? { metadata: raw.metadata as Record<string, string> }
      : {}),
    error: errObj
      ? {
          ...(typeof errObj.code === "string" ? { code: errObj.code } : {}),
          ...(typeof errObj.message === "string" ? { message: errObj.message } : {}),
        }
      : null,
  };
}

export async function listSuperAnalystSessionsApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  options?: SuperAnalystListOptions,
): Promise<SuperAnalystSessionList> {
  const raw = await callSuperAnalystJson<{
    sessions?: Array<Record<string, unknown>>;
    items?: Array<Record<string, unknown>>;
    next_cursor?: string | null;
    nextCursor?: string | null;
  }>(endpoints, creds, `/superanalysts/default/sessions${buildListQuery(options)}`);

  const items = raw.sessions ?? raw.items ?? [];
  return {
    sessions: items.map(normalizeSuperAnalystSession),
    nextCursor: raw.next_cursor ?? raw.nextCursor ?? null,
  };
}

export async function getSuperAnalystSessionApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  sessionId: string,
): Promise<SuperAnalystSession> {
  const id = requireNonEmptyId(sessionId, "sessionId");
  const raw = await callSuperAnalystJson<Record<string, unknown>>(
    endpoints,
    creds,
    `/superanalysts/default/sessions/${encodeURIComponent(id)}`,
  );
  return normalizeSuperAnalystSession(raw);
}

export async function listSuperAnalystMessagesApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  sessionId: string,
  options?: SuperAnalystListOptions,
): Promise<SuperAnalystMessageList> {
  const id = requireNonEmptyId(sessionId, "sessionId");
  const raw = await callSuperAnalystJson<{
    messages?: Array<Record<string, unknown>>;
    items?: Array<Record<string, unknown>>;
    next_cursor?: string | null;
    nextCursor?: string | null;
  }>(
    endpoints,
    creds,
    `/superanalysts/default/sessions/${encodeURIComponent(id)}/messages${buildListQuery(options)}`,
  );

  const items = raw.messages ?? raw.items ?? [];
  const messages: SuperAnalystMessage[] = items.map((m) => {
    const rawParts = Array.isArray(m.parts) ? (m.parts as Array<Record<string, unknown>>) : [];
    return {
      id: String(m.id ?? ""),
      role: String(m.role ?? ""),
      ...(typeof m.created_at === "string"
        ? { createdAt: m.created_at }
        : typeof m.createdAt === "string"
          ? { createdAt: m.createdAt }
          : {}),
      parts: rawParts.map((p) => ({
        type: String(p.type ?? "text"),
        ...(typeof p.text === "string" ? { text: p.text } : {}),
        ...(typeof p.artifact_id === "string"
          ? { artifactId: p.artifact_id }
          : typeof p.artifactId === "string"
            ? { artifactId: p.artifactId }
            : {}),
        ...(typeof p.file_id === "string"
          ? { fileId: p.file_id }
          : typeof p.fileId === "string"
            ? { fileId: p.fileId }
            : {}),
        ...(typeof p.filename === "string" ? { filename: p.filename } : {}),
        ...(typeof p.mime_type === "string"
          ? { mimeType: p.mime_type }
          : typeof p.mimeType === "string"
            ? { mimeType: p.mimeType }
            : {}),
      })),
    };
  });

  return {
    messages,
    nextCursor: raw.next_cursor ?? raw.nextCursor ?? null,
  };
}

function normalizeSuperAnalystArtifact(a: Record<string, unknown>): SuperAnalystArtifact {
  return {
    id: String(a.id ?? ""),
    ...(typeof a.session_id === "string"
      ? { sessionId: a.session_id }
      : typeof a.sessionId === "string"
        ? { sessionId: a.sessionId }
        : {}),
    ...(typeof a.name === "string" ? { name: a.name } : {}),
    ...(typeof a.filename === "string" ? { filename: a.filename } : {}),
    ...(typeof a.mime_type === "string"
      ? { mimeType: a.mime_type }
      : typeof a.mimeType === "string"
        ? { mimeType: a.mimeType }
        : {}),
    ...(typeof a.size_bytes === "number"
      ? { sizeBytes: a.size_bytes }
      : typeof a.sizeBytes === "number"
        ? { sizeBytes: a.sizeBytes }
        : {}),
    ...(typeof a.created_at === "string"
      ? { createdAt: a.created_at }
      : typeof a.createdAt === "string"
        ? { createdAt: a.createdAt }
        : {}),
  };
}

export async function listSuperAnalystArtifactsApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  sessionId: string,
  options?: SuperAnalystListOptions,
): Promise<SuperAnalystArtifactList> {
  const id = requireNonEmptyId(sessionId, "sessionId");
  const raw = await callSuperAnalystJson<{
    artifacts?: Array<Record<string, unknown>>;
    items?: Array<Record<string, unknown>>;
    next_cursor?: string | null;
    nextCursor?: string | null;
  }>(
    endpoints,
    creds,
    `/superanalysts/default/sessions/${encodeURIComponent(id)}/artifacts${buildListQuery(options)}`,
  );

  const items = raw.artifacts ?? raw.items ?? [];
  return {
    artifacts: items.map(normalizeSuperAnalystArtifact),
    nextCursor: raw.next_cursor ?? raw.nextCursor ?? null,
  };
}

export async function getSuperAnalystArtifactApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  artifactId: string,
): Promise<SuperAnalystArtifact> {
  const id = requireNonEmptyId(artifactId, "artifactId");
  const raw = await callSuperAnalystJson<Record<string, unknown>>(
    endpoints,
    creds,
    `/superanalysts/default/artifacts/${encodeURIComponent(id)}`,
  );
  return normalizeSuperAnalystArtifact(raw);
}

export async function downloadSuperAnalystArtifactApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  artifactId: string,
): Promise<SuperAnalystBinaryContent> {
  const id = requireNonEmptyId(artifactId, "artifactId");
  return callSuperAnalystBinary(
    endpoints,
    creds,
    `/superanalysts/default/artifacts/${encodeURIComponent(id)}/content`,
  );
}

function normalizeSuperAnalystFile(f: Record<string, unknown>): SuperAnalystFile {
  return {
    id: String(f.id ?? ""),
    ...(typeof f.filename === "string" ? { filename: f.filename } : {}),
    ...(typeof f.mime_type === "string"
      ? { mimeType: f.mime_type }
      : typeof f.mimeType === "string"
        ? { mimeType: f.mimeType }
        : {}),
    ...(typeof f.size_bytes === "number"
      ? { sizeBytes: f.size_bytes }
      : typeof f.sizeBytes === "number"
        ? { sizeBytes: f.sizeBytes }
        : {}),
    ...(typeof f.created_at === "string"
      ? { createdAt: f.created_at }
      : typeof f.createdAt === "string"
        ? { createdAt: f.createdAt }
        : {}),
  };
}

export async function listSuperAnalystFilesApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  options?: SuperAnalystListOptions,
): Promise<SuperAnalystFileList> {
  const raw = await callSuperAnalystJson<{
    files?: Array<Record<string, unknown>>;
    items?: Array<Record<string, unknown>>;
    next_cursor?: string | null;
    nextCursor?: string | null;
  }>(endpoints, creds, `/superanalysts/default/files${buildListQuery(options)}`);

  const items = raw.files ?? raw.items ?? [];
  return {
    files: items.map(normalizeSuperAnalystFile),
    nextCursor: raw.next_cursor ?? raw.nextCursor ?? null,
  };
}

export async function getSuperAnalystFileApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  fileId: string,
): Promise<SuperAnalystFile> {
  const id = requireNonEmptyId(fileId, "fileId");
  const raw = await callSuperAnalystJson<Record<string, unknown>>(
    endpoints,
    creds,
    `/superanalysts/default/files/${encodeURIComponent(id)}`,
  );
  return normalizeSuperAnalystFile(raw);
}

export async function downloadSuperAnalystFileApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  fileId: string,
): Promise<SuperAnalystBinaryContent> {
  const id = requireNonEmptyId(fileId, "fileId");
  return callSuperAnalystBinary(
    endpoints,
    creds,
    `/superanalysts/default/files/${encodeURIComponent(id)}/content`,
  );
}

export async function createSuperAnalystSessionApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  input: SuperAnalystSessionInput,
): Promise<SuperAnalystSession> {
  const text = input.prompt.trim();
  if (!text) {
    throw new AlphaSenseApiError("SuperAnalyst prompt must be non-empty.", {
      status: 400,
      code: "BAD_USER_INPUT",
      retryable: false,
    });
  }
  const payload: Record<string, unknown> = {
    input: { text },
  };
  if (input.model) payload.model = input.model;
  if (input.metadata) payload.metadata = input.metadata;

  const raw = await callSuperAnalystJson<Record<string, unknown>>(
    endpoints,
    creds,
    "/superanalysts/default/sessions",
    { method: "POST", body: payload, isNonIdempotentStart: true },
  );
  return normalizeSuperAnalystSession(raw);
}

export async function sendSuperAnalystFollowUpApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  input: SuperAnalystFollowUpInput,
): Promise<SuperAnalystSession> {
  const id = requireNonEmptyId(input.sessionId, "sessionId");
  const text = input.prompt.trim();
  if (!text) {
    throw new AlphaSenseApiError("SuperAnalyst follow-up prompt must be non-empty.", {
      status: 400,
      code: "BAD_USER_INPUT",
      retryable: false,
    });
  }

  const raw = await callSuperAnalystJson<Record<string, unknown>>(
    endpoints,
    creds,
    `/superanalysts/default/sessions/${encodeURIComponent(id)}/messages`,
    { method: "POST", body: { input: { text } }, isNonIdempotentStart: true },
  );
  return normalizeSuperAnalystSession(raw);
}

export async function cancelSuperAnalystTurnApi(
  endpoints: AlphaSenseEndpoints,
  creds: AlphaSenseLiveCredentials,
  sessionId: string,
): Promise<SuperAnalystCancelResult> {
  const id = requireNonEmptyId(sessionId, "sessionId");
  const raw = await callSuperAnalystJson<Record<string, unknown>>(
    endpoints,
    creds,
    `/superanalysts/default/sessions/${encodeURIComponent(id)}/cancel`,
    { method: "POST", isNonIdempotentStart: false },
  );
  return {
    sessionId: String(raw.id ?? id),
    status: String(raw.status ?? "cancelled"),
  };
}

function requireNonEmptyId(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AlphaSenseApiError(`${fieldName} is required.`, {
      status: 400,
      code: "BAD_USER_INPUT",
      retryable: false,
    });
  }
  return trimmed;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
