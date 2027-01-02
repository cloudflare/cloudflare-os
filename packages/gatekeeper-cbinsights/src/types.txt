// TypeScript API for the CB Insights gatekeeper.
//
// CB Insights provides private-company intelligence: organization profiles, firmographics,
// funding rounds, investor activity, portfolio exits, business relationships, leadership,
// Mosaic and maturity scores, revenue estimates, strategy maps, scouting reports, ChatCBI,
// and RAG retrieval.
//
// This binding exposes whole-account access scoped to the connected CB Insights API account
// and its contract entitlements:
//
//   * Free reads (`getCredits`, `lookupOrganizations`) return immediately and consume 0 credits.
//   * Credit-consuming dataset and AI queries (`request*`, `askChatCbi`, `queryRag`) return a
//     `CbiRequestTicket` claim check right away. Fetch the result with `getRequestResult(ticket)`.
//     If a recent result is already available for the same deterministic dataset query, `ticket.ready`
//     is `true` and `getRequestResult(ticket)` returns it immediately at 0 credit cost.
//
// Recommended workflow:
//   1. Call `getCredits()` to inspect remaining credits.
//   2. Call `lookupOrganizations({ names: ["..."] })` or `{ urls: ["..."] }` (free) to resolve
//      stable CB Insights numeric `orgId` values.
//   3. Call `requestFirmographics`, `requestFundings`, `requestScoutingReport`, `askChatCbi`, etc.
//      to obtain a `CbiRequestTicket`, then call `getRequestResult(ticket)` to read the outcome.

import type { RpcTarget } from "cloudflare:workers";

// ===========================================================================
// Session
// ===========================================================================

/**
 * Whole-account access to a connected CB Insights API v2 account.
 * Every method operates within the connected API client's contract and dataset entitlements.
 */
export interface CbiSession extends RpcTarget {
  // -------------------------------------------------------------------------
  // Free calls (0 credits)
  // -------------------------------------------------------------------------

  /**
   * Retrieve the connected account's current CB Insights credit balance across contract
   * and organization credit pools. Consumes 0 credits.
   */
  getCredits(): Promise<CbiCredits>;

  /**
   * Look up CB Insights organizations by company name, website URL, or CB Insights profile URL
   * to obtain numeric `orgId` identifiers. Consumes 0 credits.
   */
  lookupOrganizations(criteria: CbiOrgLookupCriteria): Promise<CbiOrgLookupPage>;

  // -------------------------------------------------------------------------
  // Ticket inspection (0 credits)
  // -------------------------------------------------------------------------

  /**
   * Read the status or payload for a ticket returned by `request*`, `askChatCbi`, or `queryRag`.
   * Consumes 0 credits.
   */
  getRequestResult(ticket: CbiRequestTicket | string): Promise<CbiRequestOutcome>;

  /**
   * List pending and recent completed/failed/rejected requests for this session.
   * Consumes 0 credits.
   */
  listRequests(): Promise<CbiRequestSummary[]>;

  // -------------------------------------------------------------------------
  // Credit-consuming dataset & AI requests (claim-check flow)
  // -------------------------------------------------------------------------

  /**
   * Request firmographic profiles by `orgIds` or screening criteria (`POST /v2/firmographics`).
   * Consumes credits per organization returned. Pass the returned ticket to `getRequestResult`.
   */
  requestFirmographics(
    criteria: CbiFirmographicsCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request funding rounds for an organization (`POST /v2/organizations/{orgId}/financialtransactions/fundings`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestFundings(
    orgId: number,
    criteria?: CbiOrgTransactionCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request investments made by an organization (`POST /v2/organizations/{orgId}/financialtransactions/investments`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestInvestments(
    orgId: number,
    criteria?: CbiOrgTransactionCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request portfolio exits for an investor organization (`POST /v2/organizations/{orgId}/financialtransactions/portfolioexits`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestPortfolioExits(
    orgId: number,
    criteria?: CbiOrgTransactionCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request business relationships (partnerships, customers, vendors) for an organization
   * (`POST /v2/organizations/{orgId}/businessrelationships`). Requires Expert package entitlement.
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestBusinessRelationships(
    orgId: number,
    criteria?: CbiBusinessRelationshipsCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request executive management and board members for an organization
   * (`POST /v2/organizations/{orgId}/managementandboard`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestManagementAndBoard(
    orgId: number,
    criteria?: CbiPaginationCriteria,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request the CB Insights Outlook assessment for an organization (`POST /v2/organizations/{orgId}/outlook`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestOutlook(
    orgId: number,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request historical Mosaic scores for an organization (`POST /v2/organizations/{orgId}/mosaichistory`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestMosaicHistory(
    orgId: number,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request historical Commercial Maturity scores for an organization
   * (`POST /v2/organizations/{orgId}/commercialmaturityhistory`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestCommercialMaturityHistory(
    orgId: number,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request historical Exit Probability scores for an organization
   * (`POST /v2/organizations/{orgId}/exitprobabilityhistory`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestExitProbabilityHistory(
    orgId: number,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request the predicted Funding Window for an organization (`POST /v2/organizations/{orgId}/fundingwindow`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestFundingWindow(
    orgId: number,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request annual revenue history/estimates for an organization (`POST /v2/organizations/{orgId}/revenuebyyear`).
   * Stealth organizations require the Stealth Companies dataset entitlement.
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestRevenueByYear(
    orgId: number,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request the Strategy Map for an organization (`POST /v2/organizations/{orgId}/strategymap`).
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  requestStrategyMap(
    orgId: number,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Request an AI-generated Scouting Report (JSON + Markdown) for an organization
   * (`POST /v2/organizations/{orgId}/scoutingreport`). Long-running; consumes credits.
   * Pass the returned ticket to `getRequestResult`.
   */
  requestScoutingReport(
    orgId: number,
    options?: CbiRequestOptions,
  ): Promise<CbiRequestTicket>;

  /**
   * Ask ChatCBI a research question, optionally continuing an existing `chatID` thread
   * (`POST /v2/chatcbi`). Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  askChatCbi(input: CbiChatInput): Promise<CbiRequestTicket>;

  /**
   * Query CB Insights RAG retrieval (`POST /v2/cbirag`) for grounded evidence chunks and guidance.
   * Consumes credits. Pass the returned ticket to `getRequestResult`.
   */
  queryRag(input: CbiRagInput): Promise<CbiRequestTicket>;
}

// ===========================================================================
// Credits
// ===========================================================================

/** Contract-level credit balance returned by `GET /v2/credits`. */
export type CbiContractCredits = {
  /** Whether the API contract is currently active. */
  contractActive?: boolean;
  /** Credits remaining in the current contract period. */
  creditsRemaining?: number;
  /** Start of the current contract billing period (ISO date/timestamp). */
  periodStart?: string;
  /** End of the current contract billing period (ISO date/timestamp). */
  periodEnd?: string;
  /** Total quota credits allocated for the current period. */
  quotaCredits?: number;
};

/** Organization-level credit pool balance returned by `GET /v2/credits`. */
export type CbiOrgCredits = {
  /** Credits remaining in the organization pool. */
  remaining?: number;
  /** Total credits allocated in the organization pool. */
  total?: number;
};

/** Credit balance snapshot from `GET /v2/credits`. */
export type CbiCredits = {
  /** Timestamp when the credit balance was measured. */
  asOf?: string;
  /** Contract credit pool details, when applicable. */
  contract?: CbiContractCredits;
  /** Organization credit pool details, when applicable. */
  orgCredits?: CbiOrgCredits;
  /** Optional informational message from CB Insights. */
  message?: string;
};

// ===========================================================================
// Free Organization Lookup
// ===========================================================================

/** Sort specification accepted by CB Insights list endpoints. */
export type CbiSortOrder = {
  /** Field name to sort by. */
  field: string;
  /** Sort direction. */
  order?: "asc" | "desc";
};

/** Lookup criteria for free `POST /v2/organizations`. Supply at least one identifier. */
export type CbiOrgLookupCriteria = {
  /** One or more organization names to search for. */
  names?: string[];
  /** One or more company website URLs or domains. */
  urls?: string[];
  /** A CB Insights organization profile URL. */
  profileUrl?: string;
  /** Maximum number of results to return per page (1–100). */
  limit?: number;
  /** Pagination token from a previous page's `nextPageToken`. */
  nextPageToken?: string;
  /** Optional sort specification. */
  sort?: CbiSortOrder;
};

/** Lightweight organization summary returned by `POST /v2/organizations`. */
export type CbiOrgLookupRecord = {
  /** Stable numeric CB Insights organization ID. */
  orgId: number;
  /** Organization display name. */
  name?: string;
  /** Primary website URL. */
  url?: string;
  /** CB Insights profile URL. */
  profileUrl?: string;
  /** Short company description. */
  description?: string;
  /** Country of headquarters. */
  country?: string;
  /** State or region of headquarters. */
  state?: string;
  /** City of headquarters. */
  city?: string;
  /** Company status label or code. */
  status?: string | number;
  /** Additional fields returned by CB Insights. */
  [key: string]: unknown;
};

/** Paginated response from `POST /v2/organizations`. */
export type CbiOrgLookupPage = {
  /** Matching organization records. */
  orgs: CbiOrgLookupRecord[];
  /** Token to pass to `lookupOrganizations` to fetch the next page, if any. */
  nextPageToken?: string;
  /** Total number of matching organizations. */
  totalHits?: number;
  /** Whether `totalHits` is exact (`"eq"`) or a lower bound (`"gte"`). */
  totalHitsRelation?: string;
};

// ===========================================================================
// Paid Request Options & Criteria
// ===========================================================================

/** Options common to dataset request methods. */
export type CbiRequestOptions = {
  /** When true, request fresh data from CB Insights instead of reusing a recent result. */
  bypassCache?: boolean;
};

/** Pagination fields shared by per-organization list endpoints. */
export type CbiPaginationCriteria = {
  /** Maximum number of records to return per page. */
  limit?: number;
  /** Pagination token from a previous page. */
  nextPageToken?: string;
};

/** Criteria for `POST /v2/firmographics`. Supply `orgIds` or screening filters. */
export type CbiFirmographicsCriteria = {
  /** Specific CB Insights numeric organization IDs to retrieve (recommended for targeted lookups). */
  orgIds?: number[];
  /** Filter by company names. */
  names?: string[];
  /** Filter by company website URLs. */
  urls?: string[];
  /** Filter by HQ country names. */
  countries?: string[];
  /** Filter by HQ states/provinces. */
  states?: string[];
  /** Filter by HQ cities. */
  cities?: string[];
  /** Filter by CB Insights sectors. */
  sectors?: string[];
  /** Filter by CB Insights industries. */
  industries?: string[];
  /** Filter by CB Insights sub-industries. */
  subindustries?: string[];
  /** Filter by company funding stages. */
  stages?: string[];
  /** Filter by company status values. */
  statuses?: (string | number)[];
  /** Minimum Mosaic score (0–1000). */
  mosaicMin?: number;
  /** Maximum Mosaic score (0–1000). */
  mosaicMax?: number;
  /** Minimum total funding in USD millions. */
  totalFundingMin?: number;
  /** Maximum total funding in USD millions. */
  totalFundingMax?: number;
  /** Earliest last-funding date (YYYY-MM-DD). */
  lastFundingDateMin?: string;
  /** Latest last-funding date (YYYY-MM-DD). */
  lastFundingDateMax?: string;
  /** Minimum headcount. */
  headcountMin?: number;
  /** Maximum headcount. */
  headcountMax?: number;
  /** Earliest founded year. */
  foundedYearMin?: number;
  /** Latest founded year. */
  foundedYearMax?: number;
  /** Filter to companies backed by these investor organization IDs. */
  investorOrgIds?: number[];
  /** Maximum number of organizations to return (1–100). */
  limit?: number;
  /** Pagination token from a previous firmographics page. */
  nextPageToken?: string;
  /** Optional sort specification. */
  sort?: CbiSortOrder;
  /** Additional CB Insights v2 firmographics filter fields. */
  [key: string]: unknown;
};

/** Filter and pagination criteria for funding, investment, and portfolio exit endpoints. */
export type CbiOrgTransactionCriteria = CbiPaginationCriteria & {
  /** Optional additional CB Insights transaction filter fields. */
  [key: string]: unknown;
};

/** Filter and pagination criteria for `POST /v2/organizations/{orgId}/businessrelationships`. */
export type CbiBusinessRelationshipsCriteria = CbiPaginationCriteria & {
  /** Optional relationship type filter(s). */
  relationshipTypes?: string[];
  /** Optional additional filter fields. */
  [key: string]: unknown;
};

/** Input for `POST /v2/chatcbi`. */
export type CbiChatInput = {
  /** Natural-language research question for ChatCBI. */
  message: string;
  /** Optional `chatID` from a previous `askChatCbi` response to continue the thread. */
  chatID?: string;
};

/** Input for `POST /v2/cbirag`. */
export type CbiRagInput = {
  /** Natural-language query to retrieve grounded CB Insights evidence for. */
  message: string;
};

// ===========================================================================
// Response Payloads
// ===========================================================================

/** Firmographics page returned by `POST /v2/firmographics`. */
export type CbiFirmographicsResponse = {
  orgs: Record<string, unknown>[];
  nextPageToken?: string;
  totalHits?: number;
  totalHitsRelation?: string;
  [key: string]: unknown;
};

/** Scouting report returned by `POST /v2/organizations/{orgId}/scoutingreport`. */
export type CbiScoutingReportResponse = {
  orgInfo?: Record<string, unknown>;
  reportJson?: Record<string, unknown>;
  reportMarkdown?: string;
  [key: string]: unknown;
};

/** Response returned by `POST /v2/chatcbi`. */
export type CbiChatResponse = {
  /** Conversation ID to pass back in follow-up `askChatCbi` calls. */
  chatID: string;
  /** ChatCBI assistant answer. */
  message: string;
  /** Optional conversation title assigned by ChatCBI. */
  title?: string;
  /** Follow-up prompt suggestions. */
  suggestions?: string[];
  /** Grounding source citations. */
  sources?: Record<string, unknown>[];
  /** Related CB Insights content links. */
  relatedContent?: Record<string, unknown>[];
  [key: string]: unknown;
};

/** Response returned by `POST /v2/cbirag`. */
export type CbiRagResponse = {
  /** Retrieved evidence records. */
  data?: unknown;
  /** Usage/grounding guidance returned by CB Insights. */
  guidance?: unknown;
  [key: string]: unknown;
};

/** Generic structured JSON payload for per-organization CB Insights endpoints. */
export type CbiDatasetResponse = Record<string, unknown>;

// ===========================================================================
// Request Tickets & Outcomes
// ===========================================================================

/** Discriminator naming which CB Insights endpoint a request targets. */
export type CbiRequestKind =
  | "firmographics"
  | "fundings"
  | "investments"
  | "portfolioExits"
  | "businessRelationships"
  | "managementAndBoard"
  | "outlook"
  | "mosaicHistory"
  | "commercialMaturityHistory"
  | "exitProbabilityHistory"
  | "fundingWindow"
  | "revenueByYear"
  | "strategyMap"
  | "scoutingReport"
  | "chatCbi"
  | "rag";

/** Claim-check handle returned by credit-consuming request methods. */
export type CbiRequestTicket = {
  /** Opaque request handle to pass to `getRequestResult()`. */
  id: string;
  /** Which CB Insights endpoint this request targets. */
  kind: CbiRequestKind;
  /** Short human-readable summary of the request. */
  summary: string;
  /** Estimated credit cost if executed against CB Insights (0 when already available). */
  estimatedCredits: number;
  /** True when the result is already available via `getRequestResult()` immediately. */
  ready: boolean;
};

/** Lightweight status entry returned by `listRequests()`. */
export type CbiRequestSummary = {
  id: string;
  kind: CbiRequestKind;
  summary: string;
  status: "pending" | "ready" | "rejected" | "failed";
  estimatedCredits?: number;
  creditsCost?: number;
  fetchedAt?: string;
  error?: string;
};

/** Typed ready payload union discriminated by `kind`. */
export type CbiReadyPayload =
  | { kind: "firmographics"; data: CbiFirmographicsResponse }
  | { kind: "fundings"; data: CbiDatasetResponse }
  | { kind: "investments"; data: CbiDatasetResponse }
  | { kind: "portfolioExits"; data: CbiDatasetResponse }
  | { kind: "businessRelationships"; data: CbiDatasetResponse }
  | { kind: "managementAndBoard"; data: CbiDatasetResponse }
  | { kind: "outlook"; data: CbiDatasetResponse }
  | { kind: "mosaicHistory"; data: CbiDatasetResponse }
  | { kind: "commercialMaturityHistory"; data: CbiDatasetResponse }
  | { kind: "exitProbabilityHistory"; data: CbiDatasetResponse }
  | { kind: "fundingWindow"; data: CbiDatasetResponse }
  | { kind: "revenueByYear"; data: CbiDatasetResponse }
  | { kind: "strategyMap"; data: CbiDatasetResponse }
  | { kind: "scoutingReport"; data: CbiScoutingReportResponse }
  | { kind: "chatCbi"; data: CbiChatResponse }
  | { kind: "rag"; data: CbiRagResponse };

/** Result of `getRequestResult(ticket)`. */
export type CbiRequestOutcome =
  | {
      status: "pending";
      id: string;
      kind: CbiRequestKind;
      summary: string;
      estimatedCredits: number;
    }
  | (CbiReadyPayload & {
      status: "ready";
      id: string;
      summary: string;
      /** True when served without spending new credits. */
      fromCache: boolean;
      /** ISO timestamp when CB Insights returned this payload. */
      fetchedAt: string;
      /** Credits charged by CB Insights (`x-cbinsights-credits-call-cost`), or 0 when cached. */
      creditsCost?: number;
      /** Credits remaining reported by CB Insights (`x-cbinsights-credits-remaining`). */
      creditsRemaining?: number;
    })
  | {
      status: "rejected";
      id: string;
      kind?: CbiRequestKind;
      summary?: string;
    }
  | {
      status: "failed";
      id: string;
      kind?: CbiRequestKind;
      summary?: string;
      error: string;
      httpStatus?: number;
      outcomeUnknown?: boolean;
    }
  | {
      status: "not_found";
      id: string;
    };
