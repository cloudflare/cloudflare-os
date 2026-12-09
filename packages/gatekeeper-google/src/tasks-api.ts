// Google Tasks REST v1 client and input validators.

import { type AccessTokenProvider, fetchWithAuthRetry } from "./auth-retry";
import { readGoogleJson, reportGoogleRequestFailure } from "./google-response";
import type {
  GoogleListTasksOptions, GoogleTaskAssignment, GoogleTaskInfo, GoogleTaskLink,
  GoogleTaskListInfo, GoogleTaskStatus,
} from "./task-list-types";

const TASKS_API_BASE = "https://tasks.googleapis.com/tasks/v1";

/** Maximum title length documented by Google Tasks API v1. */
export const MAX_TASK_TITLE_LENGTH = 1024;
/** Maximum notes length documented by Google Tasks API v1. */
export const MAX_TASK_NOTES_LENGTH = 8192;
/** Maximum tasks per page documented by Google Tasks API v1. */
export const MAX_TASKS_PAGE_SIZE = 100;
/** Maximum task lists per page documented by Google Tasks API v1. */
export const MAX_TASK_LISTS_PAGE_SIZE = 1000;
/** Default page size requested from `tasklists.list` (keeps worst-case JSON well under the cap). */
export const DEFAULT_TASK_LISTS_PAGE_SIZE = 100;
/** Default page size requested from `tasks.list`. */
export const DEFAULT_TASKS_PAGE_SIZE = 100;

/**
 * Maximum JSON response bytes read from Google Tasks API. Sized for a full 100-task page at
 * Google's documented maximums (8,192-char notes + 1,024-char title in multi-byte UTF-8).
 */
const MAX_TASKS_RESPONSE_BYTES = 8 * 1024 * 1024;
const TASKS_REQUEST_TIMEOUT_MS = 30_000;

const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const RESOURCE_ID_RE = /^[^\s/?#]{1,256}$/;
// Google's reasons for a 403 that limited a request rather than refused it: the user's rate, or
// the project's daily quota.
const RATE_LIMIT_REASONS: ReadonlySet<string> = new Set([
  "rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded",
  "RATE_LIMIT_EXCEEDED", "USER_RATE_LIMIT_EXCEEDED", "QUOTA_EXCEEDED", "DAILY_LIMIT_EXCEEDED",
]);
/**
 * Provider error carrying only HTTP status, operation name, canonical google.rpc status, and
 * ErrorInfo reason codes — never raw provider prose that could echo task titles or notes.
 */
export class TasksApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly operation: string,
    public readonly rpcCode?: string,
    public readonly reasons: readonly string[] = [],
    public readonly providerErrorRead = false,
  ) {
    super(
      `Google Tasks API ${operation} failed ` +
      `[http=${[status, rpcCode, ...reasons].filter(Boolean).join(" ")}]`,
    );
  }
  get isNotFound(): boolean {
    return this.status === 404 || this.rpcCode === "NOT_FOUND";
  }

  /**
   * A stale `If-Match`, which Google answers with HTTP 412 whatever it reports alongside
   * (`FAILED_PRECONDITION` from `tasks.patch`, `conditionNotMet` from `tasks.move`). A
   * `FAILED_PRECONDITION` over another status is an ordinary refusal.
   */
  get isPreconditionFailed(): boolean {
    return this.status === 412;
  }

  get isApiDisabled(): boolean {
    return this.status === 403 && this.reasons.some(
      reason => reason === "SERVICE_DISABLED" || reason === "ACCESS_NOT_CONFIGURED",
    );
  }

  /**
   * Whether this is a 403 Google gave for a rate or quota limit rather than a refusal: like any
   * 403, it never applied, but it may succeed later. (A 429 stays ambiguous for a write; see
   * `auth-retry.ts`.)
   */
  get isRateLimited(): boolean {
    return this.status === 403 && this.reasons.some(reason => RATE_LIMIT_REASONS.has(reason));
  }
}

/**
 * Wraps a failure thrown while acquiring or refreshing an access token before any Google Tasks
 * write could take effect (initial token fetch, or refresh/reload after a 401/403 rejection).
 */
export class TasksTokenAcquisitionError extends Error {
  override readonly cause: unknown;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "TasksTokenAcquisitionError";
    this.cause = cause;
  }
}
async function tasksApiFailure(operation: string, response: Response): Promise<never> {
  const diagnostics = await reportGoogleRequestFailure(response, "Google Tasks API", operation);
  throw new TasksApiError(
    response.status,
    operation,
    diagnostics.providerStatus,
    diagnostics.providerReasons ?? [],
    diagnostics.providerErrorRead === true,
  );
}

// ── Input validation ────────────────────────────────────────────────

/** Validates a concrete Google Tasks list ID (rejects `@default`, `.`, `..`, slashes, whitespace, control chars). */
export function validateTaskListId(id: string): string {
  if (typeof id !== "string" || id === "." || id === ".." || !RESOURCE_ID_RE.test(id) || hasControlChars(id)) {
    throw new Error("Task list ID must be a non-empty identifier without spaces, slashes, or control characters.");
  }
  if (id === "@default") {
    throw new Error('Task list ID must be a concrete list identifier, not "@default".');
  }
  return id;
}

/** Validates a Google Tasks task ID (concrete or provisional; rejects `.`, `..`, slashes, whitespace, control chars). */
export function validateTaskId(id: string): string {
  if (typeof id !== "string" || id === "." || id === ".." || !RESOURCE_ID_RE.test(id) || hasControlChars(id)) {
    throw new Error("Task ID must be a non-empty identifier without spaces, slashes, or control characters.");
  }
  return id;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates a task or task list title without silently trimming legitimate characters. */
export function validateTitle(title: string, label = "Title"): string {
  if (typeof title !== "string" || title.trim().length === 0) {
    throw new Error(`${label} must not be empty or whitespace-only.`);
  }
  if (title.length > MAX_TASK_TITLE_LENGTH) {
    throw new Error(`${label} must be at most ${MAX_TASK_TITLE_LENGTH} characters.`);
  }
  return title;
}

/** Validates optional task notes. */
export function validateNotes(notes: string): string {
  if (typeof notes !== "string") {
    throw new Error("Notes must be a string.");
  }
  if (notes.length > MAX_TASK_NOTES_LENGTH) {
    throw new Error(`Notes must be at most ${MAX_TASK_NOTES_LENGTH} characters.`);
  }
  return notes;
}

/** Validates an ISO `YYYY-MM-DD` calendar date and rejects non-existent calendar dates like `2026-02-30`. */
export function validateCalendarDate(value: string, fieldName: string): string {
  const match = CALENDAR_DATE_RE.exec(value);
  if (!match) {
    throw new Error(`${fieldName} must be a YYYY-MM-DD calendar date.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`${fieldName} is not a valid calendar date.`);
  }
  return value;
}

/** Returns the next UTC calendar date in `YYYY-MM-DD` format for a validated date string. */
export function nextCalendarDate(date: string): string {
  validateCalendarDate(date, "date");
  const [year, month, day] = date.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const y = String(next.getUTCFullYear()).padStart(4, "0");
  const m = String(next.getUTCMonth() + 1).padStart(2, "0");
  const d = String(next.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Formats a validated `YYYY-MM-DD` date as the UTC midnight RFC 3339 timestamp Google Tasks expects. */
export function calendarDateToRfc3339(date: string): string {
  return `${validateCalendarDate(date, "due")}T00:00:00.000Z`;
}

function validateFiniteDate(value: Date, fieldName: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.valueOf())) {
    throw new Error(`${fieldName} must be a valid Date.`);
  }
  return value;
}

export type NormalizedListTasksOptions = {
  includeCompleted: boolean;
  includeAssigned: boolean;
  dueMin?: string;
  dueMax?: string;
  completedMin?: Date;
  completedMax?: Date;
  updatedMin?: Date;
  maxResults: number;
};

/** Validates and normalizes `GoogleListTasksOptions`. */
export function normalizeListTasksOptions(
  options?: GoogleListTasksOptions,
): NormalizedListTasksOptions {
  const hasCompletedBounds = options?.completedMin !== undefined || options?.completedMax !== undefined;
  if (options?.includeCompleted === false && hasCompletedBounds) {
    throw new Error("Cannot combine includeCompleted: false with completedMin or completedMax.");
  }
  const includeCompleted = options?.includeCompleted ?? hasCompletedBounds;
  const includeAssigned = options?.includeAssigned ?? true;

  const dueMin = options?.dueMin !== undefined
    ? validateCalendarDate(options.dueMin, "dueMin") : undefined;
  const dueMax = options?.dueMax !== undefined
    ? validateCalendarDate(options.dueMax, "dueMax") : undefined;
  if (dueMin !== undefined && dueMax !== undefined && dueMin > dueMax) {
    throw new Error("dueMin must not be after dueMax.");
  }

  const completedMin = options?.completedMin !== undefined
    ? validateFiniteDate(options.completedMin, "completedMin") : undefined;
  const completedMax = options?.completedMax !== undefined
    ? validateFiniteDate(options.completedMax, "completedMax") : undefined;
  if (completedMin !== undefined && completedMax !== undefined && completedMin > completedMax) {
    throw new Error("completedMin must not be after completedMax.");
  }

  const updatedMin = options?.updatedMin !== undefined
    ? validateFiniteDate(options.updatedMin, "updatedMin") : undefined;

  let maxResults = DEFAULT_TASKS_PAGE_SIZE;
  if (options?.maxResults !== undefined) {
    if (
      typeof options.maxResults !== "number" ||
      !Number.isInteger(options.maxResults) ||
      options.maxResults < 1 ||
      options.maxResults > MAX_TASKS_PAGE_SIZE
    ) {
      throw new Error(`maxResults must be an integer between 1 and ${MAX_TASKS_PAGE_SIZE}.`);
    }
    maxResults = options.maxResults;
  }

  return {
    includeCompleted,
    includeAssigned,
    ...(dueMin !== undefined ? { dueMin } : {}),
    ...(dueMax !== undefined ? { dueMax } : {}),
    ...(completedMin !== undefined ? { completedMin } : {}),
    ...(completedMax !== undefined ? { completedMax } : {}),
    ...(updatedMin !== undefined ? { updatedMin } : {}),
    maxResults,
  };
}

/**
 * Evaluates a normalized task against the advertised filter semantics (inclusive `dueMin`/`dueMax`
 * excluding undated rows, half-open `[completedMin, completedMax)`, inclusive `updatedMin`).
 */
export function taskMatchesListOptions(
  info: GoogleTaskInfo,
  opts: NormalizedListTasksOptions,
): boolean {
  if (!opts.includeCompleted && (info.status === "completed" || info.hidden)) return false;
  if (!opts.includeAssigned && info.assignment !== undefined) return false;
  if (opts.dueMin !== undefined || opts.dueMax !== undefined) {
    if (info.due === undefined) return false;
    if (opts.dueMin !== undefined && info.due < opts.dueMin) return false;
    if (opts.dueMax !== undefined && info.due > opts.dueMax) return false;
  }
  if (opts.completedMin !== undefined || opts.completedMax !== undefined) {
    if (info.completedAt === undefined) return false;
    const ms = info.completedAt.valueOf();
    if (opts.completedMin !== undefined && ms < opts.completedMin.valueOf()) return false;
    if (opts.completedMax !== undefined && ms >= opts.completedMax.valueOf()) return false;
  }
  if (opts.updatedMin !== undefined && info.updated.valueOf() < opts.updatedMin.valueOf()) {
    return false;
  }
  return true;
}

// ── Raw API response parsing ────────────────────────────────────────

export type RawTaskList = {
  id?: unknown;
  etag?: unknown;
  title?: unknown;
  updated?: unknown;
};

type RawTaskLink = {
  type?: unknown;
  description?: unknown;
  link?: unknown;
};

type RawAssignmentInfo = {
  linkToTask?: unknown;
  surfaceType?: unknown;
  driveResourceInfo?: { driveFileId?: unknown } | null;
  spaceInfo?: { space?: unknown } | null;
};

export type RawTask = {
  id?: unknown;
  etag?: unknown;
  title?: unknown;
  updated?: unknown;
  parent?: unknown;
  position?: unknown;
  notes?: unknown;
  status?: unknown;
  due?: unknown;
  completed?: unknown;
  deleted?: unknown;
  hidden?: unknown;
  links?: unknown;
  webViewLink?: unknown;
  assignmentInfo?: RawAssignmentInfo | null;
};

/** A live task list returned by Google Tasks, together with its ETag. */
export type LiveGoogleTaskList = {
  info: GoogleTaskListInfo;
  etag?: string;
};

/** A live task returned by Google Tasks, together with its ETag and tombstone flag. */
export type LiveGoogleTask = {
  info: GoogleTaskInfo;
  etag?: string;
  deleted: boolean;
};

function parseTimestamp(value: unknown, fallback = new Date(0)): Date {
  if (typeof value !== "string") return fallback;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed) : fallback;
}

function parseDueDate(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length < 10) return undefined;
  const datePart = value.slice(0, 10);
  try {
    return validateCalendarDate(datePart, "due");
  } catch {
    return undefined;
  }
}

function parseAssignment(raw: RawAssignmentInfo | null | undefined): GoogleTaskAssignment | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  let surface: GoogleTaskAssignment["surface"] = "unknown";
  if (raw.surfaceType === "DOCUMENT") surface = "document";
  else if (raw.surfaceType === "SPACE") surface = "space";
  const linkToTask = typeof raw.linkToTask === "string" && raw.linkToTask ? raw.linkToTask : undefined;
  const driveFileId = typeof raw.driveResourceInfo?.driveFileId === "string" && raw.driveResourceInfo.driveFileId
    ? raw.driveResourceInfo.driveFileId : undefined;
  const chatSpace = typeof raw.spaceInfo?.space === "string" && raw.spaceInfo.space
    ? raw.spaceInfo.space : undefined;
  return {
    surface,
    ...(linkToTask !== undefined ? { linkToTask } : {}),
    ...(driveFileId !== undefined ? { driveFileId } : {}),
    ...(chatSpace !== undefined ? { chatSpace } : {}),
  };
}

function parseLinks(raw: unknown): GoogleTaskLink[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const links: GoogleTaskLink[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as RawTaskLink;
    if (typeof entry.link !== "string" || !entry.link) continue;
    const type = typeof entry.type === "string" && entry.type ? entry.type : "generic";
    const description = typeof entry.description === "string" && entry.description
      ? entry.description : undefined;
    links.push({ type, ...(description !== undefined ? { description } : {}), url: entry.link });
  }
  return links.length > 0 ? links : undefined;
}

/** Parses a Google Tasks `TaskList` response into `LiveGoogleTaskList`. */
export function parseRawTaskList(raw: RawTaskList): LiveGoogleTaskList {
  if (typeof raw.id !== "string" || !raw.id) {
    throw new Error("Google Tasks API returned a task list without an ID.");
  }
  return {
    info: {
      id: raw.id,
      title: typeof raw.title === "string" ? raw.title : "",
      updated: parseTimestamp(raw.updated),
    },
    ...(typeof raw.etag === "string" && raw.etag ? { etag: raw.etag } : {}),
  };
}

/** Parses a Google Tasks `Task` response into `LiveGoogleTask`. */
export function parseRawTask(listId: string, raw: RawTask): LiveGoogleTask {
  if (typeof raw.id !== "string" || !raw.id) {
    throw new Error("Google Tasks API returned a task without an ID.");
  }
  const status: GoogleTaskStatus = raw.status === "completed" ? "completed" : "needsAction";
  const notes = typeof raw.notes === "string" && raw.notes.length > 0 ? raw.notes : undefined;
  const due = parseDueDate(raw.due);
  const completedAt = status === "completed" && typeof raw.completed === "string"
    ? parseTimestamp(raw.completed) : undefined;
  const parentId = typeof raw.parent === "string" && raw.parent ? raw.parent : undefined;
  const position = typeof raw.position === "string" && raw.position ? raw.position : undefined;
  const hidden = raw.hidden === true ? true : undefined;
  const links = parseLinks(raw.links);
  const webViewLink = typeof raw.webViewLink === "string" && raw.webViewLink
    ? raw.webViewLink : undefined;
  const assignment = parseAssignment(raw.assignmentInfo);

  return {
    info: {
      id: raw.id,
      listId,
      title: typeof raw.title === "string" ? raw.title : "",
      ...(notes !== undefined ? { notes } : {}),
      status,
      ...(due !== undefined ? { due } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
      updated: parseTimestamp(raw.updated),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(position !== undefined ? { position } : {}),
      ...(hidden ? { hidden } : {}),
      ...(links !== undefined ? { links } : {}),
      ...(webViewLink !== undefined ? { webViewLink } : {}),
      ...(assignment !== undefined ? { assignment } : {}),
    },
    ...(typeof raw.etag === "string" && raw.etag ? { etag: raw.etag } : {}),
    deleted: raw.deleted === true,
  };
}

// ── REST Client ─────────────────────────────────────────────────────

/** Thin REST client for Google Tasks API v1. */
export class GoogleTasksApi {
  #getToken: AccessTokenProvider;

  constructor(getToken: AccessTokenProvider) {
    this.#getToken = getToken;
  }

  async #request(
    operation: string,
    method: string,
    path: string,
    options?: {
      query?: Record<string, string | undefined>;
      body?: unknown;
      ifMatch?: string;
    },
  ): Promise<Response> {
    const url = new URL(`${TASKS_API_BASE}${path}`);
    if (options?.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) url.searchParams.set(key, value);
      }
    }
    const headers: Record<string, string> = {};
    if (options?.body !== undefined) headers["Content-Type"] = "application/json";
    if (options?.ifMatch !== undefined) headers["If-Match"] = options.ifMatch;
    const tokenProvider: AccessTokenProvider = async req => {
      try {
        return await this.#getToken(req);
      } catch (error) {
        throw new TasksTokenAcquisitionError(error);
      }
    };
    const response = await fetchWithAuthRetry(
      url.toString(),
      {
        method,
        headers,
        ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      },
      tokenProvider,
      { operation, timeoutMs: TASKS_REQUEST_TIMEOUT_MS },
    );
    if (!response.ok) await tasksApiFailure(operation, response);
    return response;
  }

  async #readJson<T>(response: Response, operation: string): Promise<T> {
    return readGoogleJson<T>(response, {
      provider: "Google Tasks API",
      operation,
      maxBytes: MAX_TASKS_RESPONSE_BYTES,
    });
  }

  async listTaskLists(options?: {
    maxResults?: number;
    pageToken?: string;
  }): Promise<{ items: LiveGoogleTaskList[]; nextPageToken?: string }> {
    const response = await this.#request("tasklists.list", "GET", "/users/@me/lists", {
      query: {
        maxResults: String(options?.maxResults ?? DEFAULT_TASK_LISTS_PAGE_SIZE),
        pageToken: options?.pageToken,
      },
    });
    const data = await this.#readJson<{ items?: RawTaskList[]; nextPageToken?: string }>(
      response, "tasklists.list",
    );
    return {
      items: (data.items ?? []).map(parseRawTaskList),
      ...(data.nextPageToken ? { nextPageToken: data.nextPageToken } : {}),
    };
  }

  async getDefaultTaskList(): Promise<LiveGoogleTaskList> {
    const response = await this.#request("tasklists.get", "GET", "/users/@me/lists/@default");
    const data = await this.#readJson<RawTaskList>(response, "tasklists.get");
    return parseRawTaskList(data);
  }

  async getTaskList(listId: string): Promise<LiveGoogleTaskList> {
    const safeId = validateTaskListId(listId);
    const response = await this.#request(
      "tasklists.get", "GET", `/users/@me/lists/${encodeURIComponent(safeId)}`,
    );
    const data = await this.#readJson<RawTaskList>(response, "tasklists.get");
    return parseRawTaskList(data);
  }

  async createTaskList(title: string): Promise<LiveGoogleTaskList> {
    const response = await this.#request("tasklists.insert", "POST", "/users/@me/lists", {
      body: { title: validateTitle(title, "Task list title") },
    });
    const data = await this.#readJson<RawTaskList>(response, "tasklists.insert");
    return parseRawTaskList(data);
  }

  async renameTaskList(listId: string, title: string, ifMatch?: string): Promise<LiveGoogleTaskList> {
    const safeId = validateTaskListId(listId);
    const response = await this.#request(
      "tasklists.patch", "PATCH", `/users/@me/lists/${encodeURIComponent(safeId)}`,
      { body: { title: validateTitle(title, "Task list title") }, ifMatch },
    );
    const data = await this.#readJson<RawTaskList>(response, "tasklists.patch");
    return parseRawTaskList(data);
  }

  async deleteTaskList(listId: string): Promise<void> {
    const safeId = validateTaskListId(listId);
    await this.#request(
      "tasklists.delete", "DELETE", `/users/@me/lists/${encodeURIComponent(safeId)}`,
    );
  }

  async listTasks(
    listId: string,
    opts: NormalizedListTasksOptions & { pageToken?: string },
  ): Promise<{ items: LiveGoogleTask[]; nextPageToken?: string }> {
    const safeListId = validateTaskListId(listId);
    const response = await this.#request(
      "tasks.list", "GET", `/lists/${encodeURIComponent(safeListId)}/tasks`,
      {
        query: {
          maxResults: String(opts.maxResults),
          pageToken: opts.pageToken,
          showCompleted: opts.includeCompleted ? "true" : "false",
          // Tasks completed in Google's web/mobile UI are marked `hidden: true`, so showHidden must
          // accompany showCompleted for includeCompleted: true to return them.
          showHidden: opts.includeCompleted ? "true" : "false",
          showDeleted: "false",
          showAssigned: opts.includeAssigned ? "true" : "false",
          dueMin: opts.dueMin !== undefined ? calendarDateToRfc3339(opts.dueMin) : undefined,
          // Google Tasks truncates dueMax to UTC day and treats it as strictly exclusive, so
          // inclusive `dueMax` requires sending the next calendar day's UTC midnight.
          dueMax: opts.dueMax !== undefined ? calendarDateToRfc3339(nextCalendarDate(opts.dueMax)) : undefined,
          completedMin: opts.completedMin?.toISOString(),
          completedMax: opts.completedMax?.toISOString(),
          updatedMin: opts.updatedMin?.toISOString(),
        },
      },
    );
    const data = await this.#readJson<{ items?: RawTask[]; nextPageToken?: string }>(
      response, "tasks.list",
    );
    return {
      items: (data.items ?? []).map(item => parseRawTask(safeListId, item)),
      ...(data.nextPageToken ? { nextPageToken: data.nextPageToken } : {}),
    };
  }

  async getTask(listId: string, taskId: string): Promise<LiveGoogleTask> {
    const safeListId = validateTaskListId(listId);
    const safeTaskId = validateTaskId(taskId);
    const response = await this.#request(
      "tasks.get", "GET",
      `/lists/${encodeURIComponent(safeListId)}/tasks/${encodeURIComponent(safeTaskId)}`,
    );
    const data = await this.#readJson<RawTask>(response, "tasks.get");
    return parseRawTask(safeListId, data);
  }

  async createTask(
    listId: string,
    input: {
      title: string;
      notes?: string;
      due?: string;
      parentId?: string;
      afterTaskId?: string;
    },
  ): Promise<LiveGoogleTask> {
    const safeListId = validateTaskListId(listId);
    const body: Record<string, unknown> = {
      title: validateTitle(input.title, "Task title"),
    };
    if (input.notes !== undefined) body.notes = validateNotes(input.notes);
    if (input.due !== undefined) body.due = calendarDateToRfc3339(input.due);

    const response = await this.#request(
      "tasks.insert", "POST", `/lists/${encodeURIComponent(safeListId)}/tasks`,
      {
        query: {
          parent: input.parentId !== undefined ? validateTaskId(input.parentId) : undefined,
          previous: input.afterTaskId !== undefined ? validateTaskId(input.afterTaskId) : undefined,
        },
        body,
      },
    );
    const data = await this.#readJson<RawTask>(response, "tasks.insert");
    return parseRawTask(safeListId, data);
  }

  async patchTask(
    listId: string,
    taskId: string,
    patch: {
      title?: string;
      notes?: string | null;
      due?: string | null;
      status?: GoogleTaskStatus;
      completed?: null;
    },
    ifMatch?: string,
  ): Promise<LiveGoogleTask> {
    const safeListId = validateTaskListId(listId);
    const safeTaskId = validateTaskId(taskId);
    const body: Record<string, unknown> = {};
    if (patch.title !== undefined) body.title = validateTitle(patch.title, "Task title");
    if (patch.notes !== undefined) body.notes = patch.notes === null ? null : validateNotes(patch.notes);
    if (patch.due !== undefined) body.due = patch.due === null ? null : calendarDateToRfc3339(patch.due);
    if (patch.status !== undefined) body.status = patch.status;
    if (patch.completed === null) body.completed = null;

    const response = await this.#request(
      "tasks.patch", "PATCH",
      `/lists/${encodeURIComponent(safeListId)}/tasks/${encodeURIComponent(safeTaskId)}`,
      { body, ifMatch },
    );
    const data = await this.#readJson<RawTask>(response, "tasks.patch");
    return parseRawTask(safeListId, data);
  }

  async moveTask(
    listId: string,
    taskId: string,
    opts: {
      parentId?: string | null;
      afterTaskId?: string | null;
      destinationListId?: string;
    },
    ifMatch?: string,
  ): Promise<LiveGoogleTask> {
    const safeListId = validateTaskListId(listId);
    const safeTaskId = validateTaskId(taskId);
    const destId = opts.destinationListId !== undefined
      ? validateTaskListId(opts.destinationListId) : safeListId;
    const response = await this.#request(
      "tasks.move", "POST",
      `/lists/${encodeURIComponent(safeListId)}/tasks/${encodeURIComponent(safeTaskId)}/move`,
      {
        query: {
          parent: typeof opts.parentId === "string" ? validateTaskId(opts.parentId) : undefined,
          previous: typeof opts.afterTaskId === "string" ? validateTaskId(opts.afterTaskId) : undefined,
          destinationTasklist: opts.destinationListId !== undefined ? destId : undefined,
        },
        ifMatch,
      },
    );
    const data = await this.#readJson<RawTask>(response, "tasks.move");
    return parseRawTask(destId, data);
  }

  async deleteTask(listId: string, taskId: string, ifMatch?: string): Promise<void> {
    const safeListId = validateTaskListId(listId);
    const safeTaskId = validateTaskId(taskId);
    await this.#request(
      "tasks.delete", "DELETE",
      `/lists/${encodeURIComponent(safeListId)}/tasks/${encodeURIComponent(safeTaskId)}`,
      { ifMatch },
    );
  }

  async clearCompleted(listId: string): Promise<void> {
    const safeListId = validateTaskListId(listId);
    await this.#request(
      "tasks.clear", "POST", `/lists/${encodeURIComponent(safeListId)}/clear`,
    );
  }
}
