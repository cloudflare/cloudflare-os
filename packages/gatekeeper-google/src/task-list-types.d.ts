import type { RpcTarget } from "cloudflare:workers";

/**
 * A pagination cursor.
 *
 * Call `next()` repeatedly on the same RPC object and dispose it when finished. Drain it until
 * `next()` returns `null`; an empty array (`[]`) does not mean the cursor is exhausted.
 */
export interface Cursor<T> extends RpcTarget {
  /** The next batch of items, `[]` when more work remains, or `null` once exhausted. */
  next(): Promise<T[] | null>;
}

/** Metadata for a Google Tasks list. */
export type GoogleTaskListInfo = {
  /** Task list identifier. */
  id: string;
  /** Title of the task list. */
  title: string;
  /** Last modification time. */
  updated: Date;
};

/** Completion status of a task. */
export type GoogleTaskStatus = "needsAction" | "completed";

/** A read-only link attached to a task (for example, an originating Gmail message or Keep note). */
export type GoogleTaskLink = {
  /** Link category, such as `"email"`, `"chat_message"`, `"keep_note"`, or `"generic"`. */
  type: string;
  /** Link label, if any. */
  description?: string;
  /** Target URL. */
  url: string;
};

/**
 * Origin details for a task assigned to the connected user from Google Docs or Google Chat Spaces.
 * Read-only. (Tasks created from Gmail appear in `links`, not `assignment`.)
 */
export type GoogleTaskAssignment = {
  /** Surface the task was assigned from. */
  surface: "document" | "space" | "unknown";
  /** Link to the original task in the surface it was assigned from, if available. */
  linkToTask?: string;
  /** Google Drive file ID when assigned from a Google Doc. */
  driveFileId?: string;
  /** Google Chat space resource name (`spaces/{id}`) when assigned from a Chat space. */
  chatSpace?: string;
};

/** A task in a Google Tasks list. */
export type GoogleTaskInfo = {
  /** Task identifier. */
  id: string;
  /** Identifier of the task list containing this task. */
  listId: string;
  /** Task title. */
  title: string;
  /** Plain-text notes, if any. */
  notes?: string;
  /** Current completion status. */
  status: GoogleTaskStatus;
  /**
   * Scheduled date in `YYYY-MM-DD` format, if set.
   *
   * Google Tasks records only the calendar date (not a time of day).
   */
  due?: string;
  /** Timestamp when the task was completed; present only when `status` is `"completed"`. */
  completedAt?: Date;
  /** Last modification time. */
  updated: Date;
  /** Parent task ID if this is a subtask; omitted for top-level tasks. */
  parentId?: string;
  /**
   * Lexicographical sort key among sibling tasks sharing the same `parentId` (or at the top
   * level). Compare only among siblings in the same listing; smaller strings appear earlier.
   * Omitted when sibling position cannot yet be determined.
   */
  position?: string;
  /**
   * True when the task is hidden from the active list (after `clearCompleted()` or completion in
   * Google's web or mobile apps). Hidden tasks cannot be used as `parentId` or `afterTaskId`
   * targets; reopening a hidden task clears this flag.
   */
  hidden?: true;
  /** Read-only links attached to the task, if any. */
  links?: GoogleTaskLink[];
  /** URL to open the task in Google Tasks, once saved. */
  webViewLink?: string;
  /** Present when the task was assigned from Google Docs or Google Chat Spaces. */
  assignment?: GoogleTaskAssignment;
};

/**
 * Options for listing tasks in a task list.
 *
 * Pages are flat and not globally ordered across the list; group by `parentId` and compare
 * `position` only among siblings. A filtered listing may omit a subtask's parent or return it on
 * another page. Google Tasks has no server-side text search; filter title/notes client-side.
 */
export type GoogleListTasksOptions = {
  /**
   * Include completed tasks, including tasks completed in Google's web or mobile apps.
   * Defaults to `false` (open tasks only). Setting `completedMin` or `completedMax` with
   * `includeCompleted: false` throws; omitting `includeCompleted` with either bound implies `true`.
   */
  includeCompleted?: boolean;
  /**
   * Include tasks assigned to the user from Google Docs and Google Chat Spaces.
   * Defaults to `true`.
   */
  includeAssigned?: boolean;
  /** Include only tasks scheduled on or after this `YYYY-MM-DD` date (inclusive). Undated tasks are omitted. */
  dueMin?: string;
  /** Include only tasks scheduled on or before this `YYYY-MM-DD` date (inclusive). Undated tasks are omitted. */
  dueMax?: string;
  /** Include only tasks completed at or after this time (inclusive). */
  completedMin?: Date;
  /** Include only tasks completed strictly before this time (exclusive). */
  completedMax?: Date;
  /** Include only tasks modified at or after this time (inclusive). */
  updatedMin?: Date;
  /** Maximum number of tasks per `cursor.next()` batch (integer 1-100; defaults to 100). */
  maxResults?: number;
};

/** Fields accepted when creating a new open task. */
export type GoogleTaskDraft = {
  /** Task title (1-1024 characters; must not be empty or whitespace-only). */
  title: string;
  /** Optional plain-text notes (up to 8192 characters). */
  notes?: string;
  /**
   * Optional scheduled date in `YYYY-MM-DD` format. Only the calendar date is recorded; Google
   * Tasks does not support scheduling a time of day.
   */
  due?: string;
  /**
   * Optional sibling task ID under the same parent to place the new task immediately after (must
   * exist in this list and not be hidden). Omit to insert first among siblings.
   */
  afterTaskId?: string;
};

/**
 * Fields to update on an existing task. Omitted fields are left unchanged; pass `null` to clear
 * `notes` or `due`.
 */
export type GoogleTaskPatch = {
  /** Replacement title (1-1024 characters; must not be empty or whitespace-only). */
  title?: string;
  /**
   * Replacement plain-text notes (up to 8192 characters), or `null` to clear notes.
   * Tasks assigned from Google Docs cannot have notes.
   */
  notes?: string | null;
  /** Replacement scheduled date in `YYYY-MM-DD` format, or `null` to clear the due date. */
  due?: string | null;
  /** Replacement completion status. */
  status?: GoogleTaskStatus;
};

/**
 * Target position when moving or reordering a task.
 *
 * Assigned and repeating tasks cannot have subtasks or become subtasks. Hidden completed tasks
 * cannot be nested or placed after a sibling.
 */
export type GoogleTaskPosition = {
  /**
   * Target parent task ID, or `null` to move to the top level.
   *
   * On {@link GoogleTask.move}, omitting `parentId` keeps the task's current parent.
   * On {@link GoogleTasksSession.moveTask} (moving across lists), omitting `parentId` places the
   * task at the top level of the destination list.
   */
  parentId?: string | null;
  /**
   * Sibling task ID under the target parent to place the task immediately after, or `null` (or
   * omitted) to place it first among its siblings.
   */
  afterTaskId?: string | null;
};

/**
 * Session bound to a single Google Tasks list.
 *
 * Dispose returned {@link GoogleTask} capabilities and {@link Cursor} instances when finished.
 */
export interface GoogleTaskList extends RpcTarget {
  /** Return metadata for this task list. */
  getMetadata(): Promise<GoogleTaskListInfo>;

  /** Rename this task list (1-1024 characters; must not be empty or whitespace-only). */
  rename(title: string): Promise<void>;

  /**
   * List tasks in this list. Returns open tasks by default; set `includeCompleted: true` to also
   * include completed tasks.
   */
  listTasks(options?: GoogleListTasksOptions): Promise<Cursor<GoogleTaskInfo>>;

  /** Open a task in this list by its ID. */
  getTask(taskId: string): Promise<GoogleTask>;

  /** Create a new top-level open task in this list and return a capability for it. */
  createTask(draft: GoogleTaskDraft): Promise<GoogleTask>;

  /**
   * Clear all completed tasks from this list. Affected tasks are marked hidden and omitted from
   * active views (they remain readable with `listTasks({ includeCompleted: true })` and can be
   * restored with `reopen()`).
   */
  clearCompleted(): Promise<void>;
}

/**
 * Capability for one task inside a Google Tasks list.
 */
export interface GoogleTask extends RpcTarget {
  /** Return the current details of this task. */
  getMetadata(): Promise<GoogleTaskInfo>;

  /** Update selected fields of this task. Omitted fields remain unchanged. */
  update(patch: GoogleTaskPatch): Promise<void>;

  /** Mark this task as completed. */
  complete(): Promise<void>;

  /** Mark a completed (or cleared/hidden) task as needing action again. */
  reopen(): Promise<void>;

  /**
   * Reorder or reparent this task within its current task list. Pass at least one of `parentId`
   * or `afterTaskId`. Subtasks remain attached to this task.
   */
  move(position: GoogleTaskPosition): Promise<void>;

  /**
   * Create a new open subtask under this task in the same list and return a capability for it.
   * Throws if this task is assigned from Docs/Chat or hidden. (Google's web and mobile UIs
   * display one level of nesting.)
   */
  createSubtask(draft: GoogleTaskDraft): Promise<GoogleTask>;

  /**
   * Delete this task and any of its subtasks.
   *
   * If the task was assigned from Google Docs or Google Chat Spaces, this also deletes the
   * original task in that surface.
   */
  delete(): Promise<void>;
}
