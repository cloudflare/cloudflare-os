import type { Rpc } from "cloudflare:workers";

/** AlphaSense GraphQL & SuperAnalyst API binding. */
export interface AlphaSenseAccount extends Rpc.RpcTargetBranded {
  /**
   * Search AlphaSense documents (filings, transcripts, broker research, news, expert calls).
   * Does not consume AI credits.
   */
  searchDocuments(input: SearchDocumentsInput): Promise<SearchDocumentsResult>;

  /** Look up AlphaSense companies by ticker or company name. Does not consume AI credits. */
  lookupCompanies(keyword: string): Promise<AlphaSenseCompany[]>;

  /** List the authenticated user's saved AlphaSense watchlists. Does not consume AI credits. */
  listWatchlists(): Promise<AlphaSenseWatchlist[]>;

  /** Fetch AlphaSense document source/filing type taxonomy (`filingTypesV3`). Does not consume AI credits. */
  listSourceTypes(): Promise<AlphaSenseSourceType[]>;

  /** List available AlphaSense Workflow Agents (system and user-custom). Does not consume AI credits. */
  listWorkflowAgents(options?: ListWorkflowAgentsOptions): Promise<WorkflowAgentListResult>;

  /** Query organization AI credit usage records (`aiUsage`). Does not consume AI credits. */
  getAiUsage(options?: AiUsageQueryOptions): Promise<AiUsageResult>;

  /**
   * Poll or read a GenSearch conversation's latest response by ID (`progress` 0.0 to 1.0, `markdown`, `error`).
   * Does not consume AI credits.
   */
  getGenSearchConversation(conversationId: string): Promise<GenSearchConversation | null>;

  /**
   * Read all turns in a GenSearch thread by conversation/thread ID.
   * Does not consume AI credits.
   */
  getGenSearchThread(threadId: string): Promise<GenSearchThread | null>;

  /**
   * Submit a GenSearch research query (`fast` 10 credits, `auto` 10 credits, `thinkLonger` 25 credits,
   * `deepResearch` 100 credits). Returns a ticket; check completion with `getRequestResult(ticket)` to obtain
   * the `conversationId`, then poll with `getGenSearchConversation(conversationId)`.
   */
  requestGenSearch(input: GenSearchRequestInput): Promise<RequestReceipt>;

  /**
   * Submit a saved Workflow Agent execution (`AUTO` 10, `THINK_LONGER` 25, `DEEP_RESEARCH` 100 credits).
   * Returns a ticket; check completion with `getRequestResult(ticket)` to obtain the `conversationId`.
   */
  requestWorkflowAgent(input: WorkflowAgentRunInput): Promise<RequestReceipt>;

  /** List the user's SuperAnalyst (Beta) research sessions. Does not consume AI credits. */
  listSuperAnalystSessions(options?: SuperAnalystListOptions): Promise<SuperAnalystSessionList>;

  /** Retrieve one SuperAnalyst (Beta) session and its current status. Does not consume AI credits. */
  getSuperAnalystSession(sessionId: string): Promise<SuperAnalystSession>;

  /** List messages in a SuperAnalyst (Beta) session. Does not consume AI credits. */
  listSuperAnalystMessages(
    sessionId: string,
    options?: SuperAnalystListOptions,
  ): Promise<SuperAnalystMessageList>;

  /** List generated artifacts (documents, spreadsheets, slides) in a SuperAnalyst (Beta) session. */
  listSuperAnalystArtifacts(
    sessionId: string,
    options?: SuperAnalystListOptions,
  ): Promise<SuperAnalystArtifactList>;

  /** Get metadata for a single SuperAnalyst (Beta) artifact. Does not consume AI credits. */
  getSuperAnalystArtifact(artifactId: string): Promise<SuperAnalystArtifact>;

  /** Download raw bytes and content type for a SuperAnalyst (Beta) artifact. Does not consume AI credits. */
  downloadSuperAnalystArtifact(artifactId: string): Promise<SuperAnalystBinaryContent>;

  /** List uploaded files owned by the user in SuperAnalyst (Beta). Does not consume AI credits. */
  listSuperAnalystFiles(options?: SuperAnalystListOptions): Promise<SuperAnalystFileList>;

  /** Get metadata for an uploaded SuperAnalyst (Beta) file. Does not consume AI credits. */
  getSuperAnalystFile(fileId: string): Promise<SuperAnalystFile>;

  /** Download raw bytes and content type for an uploaded SuperAnalyst (Beta) file. Does not consume AI credits. */
  downloadSuperAnalystFile(fileId: string): Promise<SuperAnalystBinaryContent>;

  /**
   * Start a new SuperAnalyst (Beta) research session with an initial prompt (consumes AI credits).
   * Returns a ticket; check completion with `getRequestResult(ticket)` to get the created session ID.
   */
  requestSuperAnalystSession(input: SuperAnalystSessionInput): Promise<RequestReceipt>;

  /**
   * Send a follow-up prompt to an existing SuperAnalyst (Beta) session (consumes AI credits).
   * Returns a ticket; check completion with `getRequestResult(ticket)` to get the queued turn status.
   */
  requestSuperAnalystFollowUp(input: SuperAnalystFollowUpInput): Promise<RequestReceipt>;

  /**
   * Cancel a running SuperAnalyst (Beta) turn.
   * Returns a ticket; check completion with `getRequestResult(ticket)`.
   */
  cancelSuperAnalystTurn(input: SuperAnalystCancelInput): Promise<RequestReceipt>;

  /** Inspect the status and outcome of a previously submitted request ticket. */
  getRequestResult(ticket: string): Promise<RequestOutcome | null>;

  /** List submitted request tickets and their current statuses. */
  listRequests(): Promise<RequestSummary[]>;
}

export type GenSearchMode = "fast" | "auto" | "thinkLonger" | "deepResearch";

export type WorkflowExecutionMode = "AUTO" | "THINK_LONGER" | "DEEP_RESEARCH";

export type WorkflowType = "SYSTEM" | "USER_CUSTOM";

export type SearchSortField = "RELEVANCY" | "RELEASE_DATE";

export type SearchSortDirection = "ASC" | "DESC";

export interface SearchDateRange {
  /** ISO date string (`YYYY-MM-DD`). */
  from?: string;
  /** ISO date string (`YYYY-MM-DD`). */
  to?: string;
}

export interface SearchDocumentFilter {
  /** Keyword search expression (supports AlphaSense boolean/proximity operators). */
  keyword?: {
    query: string;
    titleOnly?: boolean;
  };
  /** Filter by AlphaSense company IDs (e.g. `["100043"]`). */
  companies?: string[];
  /** Require primary company focus. */
  primaryOnly?: boolean;
  /** Filter by watchlist IDs. */
  watchlists?: string[];
  /** Filter by document type IDs from `listSourceTypes()`. */
  types?: string[];
  /** Publication date range (`YYYY-MM-DD`). */
  date?: SearchDateRange;
  /** Filter by specific AlphaSense document IDs. */
  docIds?: string[];
}

export interface SearchDocumentsInput {
  filter: SearchDocumentFilter;
  /** Maximum results per page (1 to 100, default 20). */
  limit?: number;
  /** Sort field (`RELEVANCY` or `RELEASE_DATE`). */
  sortField?: SearchSortField;
  /** Sort direction (`ASC` or `DESC`). */
  sortDirection?: SearchSortDirection;
  /** Pagination cursor returned by a previous `searchDocuments` call. */
  cursor?: string;
  /** Include matched text snippets/statements for each document (default true). */
  includeSnippets?: boolean;
  /** Maximum snippets per document when `includeSnippets` is true (default 3). */
  snippetLimit?: number;
}

export interface SearchDocumentSnippet {
  text: string;
  page?: number;
}

export interface AlphaSenseCompany {
  id: string;
  name: string;
  ticker?: string;
}

export interface AlphaSenseDocument {
  id: string;
  title: string;
  type?: string;
  releasedAt?: string;
  companyName?: string;
  companyTicker?: string;
  companies: AlphaSenseCompany[];
  snippets: SearchDocumentSnippet[];
}

export interface SearchDocumentsResult {
  documents: AlphaSenseDocument[];
  totalCount: number | null;
  cursor: string | null;
}

export interface AlphaSenseWatchlist {
  id: string;
  name: string;
}

export interface AlphaSenseSourceType {
  id: string;
  name: string;
  category?: string;
  children?: AlphaSenseSourceType[];
}

export interface ListWorkflowAgentsOptions {
  /** Maximum agents to return (default 20). */
  limit?: number;
  /** Offset for pagination (default 0). */
  offset?: number;
  /** Filter by `SYSTEM` or `USER_CUSTOM`. */
  workflowTypes?: WorkflowType[];
}

export interface AlphaSenseWorkflowAgent {
  id: string;
  name: string;
  workflowType: string;
  executionMode: string;
  estimatedCredits: number | null;
}

export interface WorkflowAgentListResult {
  agents: AlphaSenseWorkflowAgent[];
  hasMore: boolean;
}

export interface AiUsageQueryOptions {
  /** ISO-8601 start timestamp (defaults to 30 days ago). */
  from?: string;
  /** ISO-8601 end timestamp (defaults to now). */
  to?: string;
  /** Maximum rows per page (1 to 100, default 100). */
  first?: number;
  /** Forward pagination cursor from a previous `getAiUsage` call. */
  after?: string;
}

export interface AiUsageNode {
  id: string;
  mode: string;
  credits: number;
  triggeredAt: string;
  contactEmail?: string;
  threadId?: string;
  turnId?: string;
  clientName?: string;
  isSubagent?: boolean;
}

export interface AiUsageResult {
  nodes: AiUsageNode[];
  totalCount: number;
  pageCredits: number;
  creditsByMode: Record<string, number>;
  hasNextPage: boolean;
  endCursor: string | null;
  from: string;
  to: string;
}

export interface GenSearchErrorInfo {
  code?: string;
  message?: string;
}

export interface GenSearchConversation {
  id: string;
  markdown: string | null;
  progress: number | null;
  error: GenSearchErrorInfo | null;
}

export interface GenSearchThreadMessage {
  id: string;
  prompt: string | null;
  markdown: string | null;
  progress: number | null;
  error: GenSearchErrorInfo | null;
}

export interface GenSearchThread {
  id: string;
  messages: GenSearchThreadMessage[];
}

export interface GenSearchFilters {
  /** Filter by AlphaSense company IDs. */
  companies?: string[];
  /** Filter by watchlist IDs. */
  watchlists?: string[];
  /** Filter by document type IDs from `listSourceTypes()`. */
  docTypes?: string[];
  /** Publication date range (`YYYY-MM-DD`). */
  date?: SearchDateRange;
  /** Keyword filter string. */
  keyword?: string;
}

export interface GenSearchRequestInput {
  /** Research question or analytical prompt. */
  prompt: string;
  /** Execution mode: `fast` (10 credits), `auto` (10 credits), `thinkLonger` (25 credits), or `deepResearch` (100 credits). Defaults to `auto`. */
  mode?: GenSearchMode;
  /** Existing conversation ID to continue a multi-turn thread. */
  conversationId?: string;
  /** Search scope filters. Mutually exclusive with `documents`. */
  filters?: GenSearchFilters;
  /** Specific AlphaSense document IDs for AskInDoc analysis. Mutually exclusive with `filters`. */
  documents?: string[];
  /** Include public web search alongside AlphaSense content. */
  useWebSearch?: boolean;
}

export interface WorkflowAgentRunInput {
  /** Workflow Agent ID from `listWorkflowAgents()`. */
  agentId: string;
  /** Optional display name (looked up automatically when omitted). */
  agentName?: string;
  /** Optional execution mode (`AUTO`, `THINK_LONGER`, `DEEP_RESEARCH`). Looked up automatically when omitted. */
  executionMode?: WorkflowExecutionMode;
}

export interface SuperAnalystListOptions {
  /** Page size (1 to 100, default 20). */
  limit?: number;
  /** Cursor from a previous list call's `nextCursor`. */
  cursor?: string;
}

export interface SuperAnalystError {
  code?: string;
  message?: string;
}

export interface SuperAnalystSession {
  id: string;
  status: string;
  title?: string;
  model?: string;
  createdAt?: string;
  updatedAt?: string;
  metadata?: Record<string, string>;
  error?: SuperAnalystError | null;
}

export interface SuperAnalystSessionList {
  sessions: SuperAnalystSession[];
  nextCursor: string | null;
}

export interface SuperAnalystMessagePart {
  type: string;
  text?: string;
  artifactId?: string;
  fileId?: string;
  filename?: string;
  mimeType?: string;
}

export interface SuperAnalystMessage {
  id: string;
  role: string;
  createdAt?: string;
  parts: SuperAnalystMessagePart[];
}

export interface SuperAnalystMessageList {
  messages: SuperAnalystMessage[];
  nextCursor: string | null;
}

export interface SuperAnalystArtifact {
  id: string;
  sessionId?: string;
  name?: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  createdAt?: string;
}

export interface SuperAnalystArtifactList {
  artifacts: SuperAnalystArtifact[];
  nextCursor: string | null;
}

export interface SuperAnalystFile {
  id: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  createdAt?: string;
}

export interface SuperAnalystFileList {
  files: SuperAnalystFile[];
  nextCursor: string | null;
}

export interface SuperAnalystBinaryContent {
  contentType: string;
  filename?: string;
  bytes: Uint8Array;
}

export interface SuperAnalystSessionInput {
  /** Initial analytical research prompt. */
  prompt: string;
  /** Optional SuperAnalyst model override. */
  model?: string;
  /** Optional key-value metadata attached to the session. */
  metadata?: Record<string, string>;
}

export interface SuperAnalystFollowUpInput {
  /** Existing SuperAnalyst session ID. */
  sessionId: string;
  /** Follow-up prompt text. */
  prompt: string;
}

export interface SuperAnalystCancelInput {
  /** SuperAnalyst session ID whose active turn should be cancelled. */
  sessionId: string;
}

export type AlphaSenseRequestKind =
  | "gensearch"
  | "workflow-agent"
  | "superanalyst-session"
  | "superanalyst-followup"
  | "superanalyst-cancel";

export type RequestStatus = "pending" | "completed" | "failed" | "rejected";

export interface RequestReceipt {
  ticket: string;
  kind: AlphaSenseRequestKind;
  status: "pending";
  estimatedCredits: number | null;
}

export interface RequestSummary {
  ticket: string;
  kind: AlphaSenseRequestKind;
  summary: string;
  status: RequestStatus;
  estimatedCredits: number | null;
  createdAt: string;
  completedAt?: string;
  error?: string;
}

export interface GenSearchRunResult {
  conversationId: string;
  mode: GenSearchMode;
  estimatedCredits: number;
}

export interface WorkflowAgentExecutionResult {
  conversationId: string;
  agentId: string;
  agentName?: string;
  executionMode?: string;
  estimatedCredits: number | null;
}

export interface SuperAnalystCancelResult {
  sessionId: string;
  status: string;
}

export type RequestResultData =
  | GenSearchRunResult
  | WorkflowAgentExecutionResult
  | SuperAnalystSession
  | SuperAnalystCancelResult;

export interface RequestOutcome extends RequestSummary {
  data?: RequestResultData;
}
