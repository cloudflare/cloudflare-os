/**
 * Typed HTTP client for CB Insights API v2.
 *
 * All requests go to `apiBaseUrl` (default `https://api.cbinsights.com`) using Bearer JWTs minted
 * via `POST /v2/authorize` with `{ clientId, clientSecret }`. Paid endpoints report actual credit
 * consumption in `x-cbinsights-credits-call-cost` and `x-cbinsights-credits-remaining`.
 */

import type {
  CbiBusinessRelationshipsCriteria,
  CbiChatInput,
  CbiChatResponse,
  CbiCredits,
  CbiDatasetResponse,
  CbiFirmographicsCriteria,
  CbiFirmographicsResponse,
  CbiOrgLookupCriteria,
  CbiOrgLookupPage,
  CbiOrgTransactionCriteria,
  CbiPaginationCriteria,
  CbiRagInput,
  CbiRagResponse,
  CbiScoutingReportResponse,
} from "./types";

export const DEFAULT_CBI_API_BASE_URL = "https://api.cbinsights.com";

/** Fallback token lifetime when the returned token is not a JWT with a numeric `exp` claim. */
const DEFAULT_TOKEN_LIFETIME_MS = 50 * 60 * 1000;

/** Credit metadata parsed from CB Insights response headers. */
export type CbiCreditHeaders = {
  creditsCost?: number;
  creditsRemaining?: number;
};

/** Envelope returned by CB Insights API calls with parsed credit headers. */
export type CbiCallResult<T> = {
  data: T;
  creditsCost?: number;
  creditsRemaining?: number;
};

/** Structured error thrown for non-2xx CB Insights HTTP responses. */
export class CbiApiError extends Error {
  readonly status: number;
  readonly body: string;
  readonly endpoint: string;

  constructor(status: number, endpoint: string, message: string, body = "") {
    super(message);
    this.name = "CbiApiError";
    this.status = status;
    this.endpoint = endpoint;
    this.body = body;
  }

  /** True when the account's credit balance is exhausted (HTTP 424 Failed Dependency). */
  get isCreditsExhausted(): boolean {
    return this.status === 424;
  }

  /** True when the request failed due to missing dataset/package entitlement (HTTP 403). */
  get isForbidden(): boolean {
    return this.status === 403;
  }

  /** True when the Bearer token was rejected as missing, expired, or revoked (HTTP 401). */
  get isUnauthorized(): boolean {
    return this.status === 401;
  }
}

/** Parses a non-negative integer/number header, ignoring missing or non-numeric values. */
export function parseCreditHeader(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Extracts `exp * 1000` from a JWT access token, or falls back to `now + DEFAULT_TOKEN_LIFETIME_MS`. */
export function parseJwtExpiresAt(token: string, now = Date.now()): number {
  const parts = token.split(".");
  if (parts.length !== 3) return now + DEFAULT_TOKEN_LIFETIME_MS;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const payload = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(atob(padded), c => c.charCodeAt(0))),
    ) as { exp?: unknown };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 0) {
      return payload.exp * 1000;
    }
  } catch {
    // Non-JWT opaque token or malformed payload; fall back to default lifetime.
  }
  return now + DEFAULT_TOKEN_LIFETIME_MS;
}

/** Formats a display-safe short label for a CB Insights client ID. */
export function formatClientDisplayName(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.length <= 12) return `CB Insights (${trimmed})`;
  return `CB Insights (${trimmed.slice(0, 6)}…${trimmed.slice(-4)})`;
}

/** Validates a positive integer CB Insights organization ID. */
export function requireValidOrgId(orgId: number): number {
  if (typeof orgId !== "number" || !Number.isInteger(orgId) || orgId <= 0) {
    throw new Error(`Invalid CB Insights orgId: expected a positive integer, got ${String(orgId)}.`);
  }
  return orgId;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function extractErrorMessage(status: number, bodyText: string): string {
  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText) as {
        message?: unknown;
        error?: unknown;
        detail?: unknown;
      };
      for (const candidate of [parsed.message, parsed.detail, parsed.error]) {
        if (typeof candidate === "string" && candidate.trim()) {
          return candidate.trim();
        }
      }
    } catch {
      // Plain-text error body.
    }
    const trimmed = bodyText.trim();
    if (trimmed.length > 0 && trimmed.length <= 300) return trimmed;
  }
  if (status === 424) return "CB Insights credit balance is exhausted (HTTP 424).";
  if (status === 403) return "CB Insights denied access to this endpoint or dataset (HTTP 403).";
  if (status === 401) return "CB Insights rejected the API token (HTTP 401).";
  if (status === 404) return "CB Insights organization or endpoint not found (HTTP 404).";
  if (status === 429) return "CB Insights rate limit exceeded (HTTP 429).";
  return `CB Insights API request failed with HTTP ${status}.`;
}

/**
 * Exchanges `{ clientId, clientSecret }` at `POST /v2/authorize` for a Bearer token.
 * Consumes 0 credits.
 */
export async function authorizeClient(
  clientId: string,
  clientSecret: string,
  apiBaseUrl = DEFAULT_CBI_API_BASE_URL,
): Promise<{ accessToken: string; accessTokenExpiresAt: number }> {
  const base = stripTrailingSlashes(apiBaseUrl);
  const endpoint = "/v2/authorize";
  const res = await fetch(`${base}${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ clientId, clientSecret }),
  });
  const bodyText = await res.text();
  if (!res.ok) {
    throw new CbiApiError(res.status, endpoint, extractErrorMessage(res.status, bodyText), bodyText);
  }
  let parsed: { token?: unknown };
  try {
    parsed = JSON.parse(bodyText) as { token?: unknown };
  } catch {
    throw new CbiApiError(res.status, endpoint, "CB Insights /v2/authorize returned invalid JSON.", bodyText);
  }
  if (typeof parsed.token !== "string" || parsed.token.trim() === "") {
    throw new CbiApiError(res.status, endpoint, "CB Insights /v2/authorize did not return a token.", bodyText);
  }
  return {
    accessToken: parsed.token,
    accessTokenExpiresAt: parseJwtExpiresAt(parsed.token),
  };
}

/** Typed CB Insights API v2 client bound to a Bearer token supplier. */
export class CbiApi {
  readonly #getToken: () => Promise<string>;
  readonly #baseUrl: string;

  constructor(getToken: () => Promise<string>, apiBaseUrl = DEFAULT_CBI_API_BASE_URL) {
    this.#getToken = getToken;
    this.#baseUrl = stripTrailingSlashes(apiBaseUrl);
  }

  async #request<T>(method: "GET" | "POST", endpoint: string, body?: unknown): Promise<CbiCallResult<T>> {
    const token = await this.#getToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body ?? {});
    }
    const res = await fetch(`${this.#baseUrl}${endpoint}`, init);
    const bodyText = await res.text();
    if (!res.ok) {
      throw new CbiApiError(res.status, endpoint, extractErrorMessage(res.status, bodyText), bodyText);
    }
    const creditsCost = parseCreditHeader(res.headers.get("x-cbinsights-credits-call-cost"));
    const creditsRemaining = parseCreditHeader(res.headers.get("x-cbinsights-credits-remaining"));
    let data: T;
    try {
      data = (bodyText ? JSON.parse(bodyText) : {}) as T;
    } catch {
      throw new CbiApiError(res.status, endpoint, `CB Insights ${endpoint} returned invalid JSON.`, bodyText);
    }
    return { data, creditsCost, creditsRemaining };
  }

  // -------------------------------------------------------------------------
  // Free endpoints (0 credits)
  // -------------------------------------------------------------------------

  async getCredits(): Promise<CbiCredits> {
    const { data } = await this.#request<CbiCredits>("GET", "/v2/credits");
    return data;
  }

  async lookupOrganizations(criteria: CbiOrgLookupCriteria): Promise<CbiOrgLookupPage> {
    const { data } = await this.#request<CbiOrgLookupPage>("POST", "/v2/organizations", criteria);
    return {
      ...data,
      orgs: Array.isArray(data.orgs) ? data.orgs : [],
    };
  }

  // -------------------------------------------------------------------------
  // Credit-consuming endpoints
  // -------------------------------------------------------------------------

  async getFirmographics(criteria: CbiFirmographicsCriteria): Promise<CbiCallResult<CbiFirmographicsResponse>> {
    const res = await this.#request<CbiFirmographicsResponse>("POST", "/v2/firmographics", criteria);
    return {
      ...res,
      data: {
        ...res.data,
        orgs: Array.isArray(res.data.orgs) ? res.data.orgs : [],
      },
    };
  }

  async getFundings(
    orgId: number,
    criteria: CbiOrgTransactionCriteria = {},
  ): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/financialtransactions/fundings`, criteria);
  }

  async getInvestments(
    orgId: number,
    criteria: CbiOrgTransactionCriteria = {},
  ): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>(
      "POST",
      `/v2/organizations/${id}/financialtransactions/investments`,
      criteria,
    );
  }

  async getPortfolioExits(
    orgId: number,
    criteria: CbiOrgTransactionCriteria = {},
  ): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>(
      "POST",
      `/v2/organizations/${id}/financialtransactions/portfolioexits`,
      criteria,
    );
  }

  async getBusinessRelationships(
    orgId: number,
    criteria: CbiBusinessRelationshipsCriteria = {},
  ): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/businessrelationships`, criteria);
  }

  async getManagementAndBoard(
    orgId: number,
    criteria: CbiPaginationCriteria = {},
  ): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/managementandboard`, criteria);
  }

  async getOutlook(orgId: number): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/outlook`, {});
  }

  async getMosaicHistory(orgId: number): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/mosaichistory`, {});
  }

  async getCommercialMaturityHistory(orgId: number): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/commercialmaturityhistory`, {});
  }

  async getExitProbabilityHistory(orgId: number): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/exitprobabilityhistory`, {});
  }

  async getFundingWindow(orgId: number): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/fundingwindow`, {});
  }

  async getRevenueByYear(orgId: number): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/revenuebyyear`, {});
  }

  async getStrategyMap(orgId: number): Promise<CbiCallResult<CbiDatasetResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiDatasetResponse>("POST", `/v2/organizations/${id}/strategymap`, {});
  }

  async getScoutingReport(orgId: number): Promise<CbiCallResult<CbiScoutingReportResponse>> {
    const id = requireValidOrgId(orgId);
    return this.#request<CbiScoutingReportResponse>("POST", `/v2/organizations/${id}/scoutingreport`, {});
  }

  async askChatCbi(input: CbiChatInput): Promise<CbiCallResult<CbiChatResponse>> {
    return this.#request<CbiChatResponse>("POST", "/v2/chatcbi", input);
  }

  async queryRag(input: CbiRagInput): Promise<CbiCallResult<CbiRagResponse>> {
    return this.#request<CbiRagResponse>("POST", "/v2/cbirag", input);
  }
}
