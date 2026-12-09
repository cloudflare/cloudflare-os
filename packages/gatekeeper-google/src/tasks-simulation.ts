// Pure pending-action simulation for Google Tasks lists and tasks.
//
// Folds pending and claimed journal records over live Google Tasks rows (or nothing, for
// provisional creates) using `@gadgets/gatekeeper-kit/simulation-store`. No I/O or storage lives
// here so every transition can be exhaustively unit-tested and reused across `listLists()`,
// `listTasks()`, `getMetadata()`, `getList()`, `getTask()`, and pre-submit verdict checks.

import type { JournalEntry, TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import { createSimulationView, type SimulationView } from "@gadgets/gatekeeper-kit/simulation";
import { createSimulationStore, type SimulationStore } from "@gadgets/gatekeeper-kit/simulation-store";
import type { GoogleTaskInfo, GoogleTaskListInfo, GoogleTaskStatus } from "./task-list-types";

// -- Shared action payload types --------------------------------------------

export type CreateListPayload = {
  provisionalListId: string;
  title: string;
  /** ISO timestamp recorded at submit time for deterministic simulated `updated`. */
  submittedAt?: string;
};

export type RenameListPayload = {
  listId: string;
  title: string;
  submittedAt?: string;
};

export type DeleteListPayload = {
  listId: string;
};

export type CreateTaskPayload = {
  listId: string;
  provisionalTaskId: string;
  title: string;
  notes?: string;
  due?: string;
  parentId?: string;
  afterTaskId?: string;
  submittedAt?: string;
};

export type UpdateTaskPayload = {
  listId: string;
  taskId: string;
  /**
   * Candidate parent task IDs in `listId` when this update was staged: a defined array (`[]` for a
   * known root task, or parent IDs for a subtask) narrows cross-list transfer blocking to those
   * parents; `undefined` means ancestry was not read at staging time (e.g., note-clearing update),
   * so same-source cross-list transfers wait conservatively.
   */
  fromParentIds?: string[];
  title?: string;
  notes?: string | null;
  due?: string | null;
  status?: GoogleTaskStatus;
  reopen?: true;
  submittedAt?: string;
};

export type MoveTaskPayload = {
  sourceListId: string;
  destinationListId: string;
  taskId: string;
  /**
   * Every parent task ID the moved task could still be under in `sourceListId` when this move
   * applies (live parent plus any earlier pending create/move parent), so deleting any of those
   * parents waits for a rescuing move even if an intermediate move is rejected.
   */
  fromParentIds?: string[];
  /** `undefined` = preserve current parent (in-list move only); `null` = move to top level. */
  parentId?: string | null;
  /** `null` = first among siblings; `undefined` = omit `previous` parameter. */
  afterTaskId?: string | null;
  submittedAt?: string;
};

export type DeleteTaskPayload = {
  listId: string;
  taskId: string;
  /**
   * Known candidate parent task IDs when deleting a provisional task (`[]` for a provisional root),
   * or `undefined` when deleting a concrete task without a live read (conservatively blocks
   * same-source cross-list parent transfers).
   */
  fromParentIds?: string[];
};

export type ClearCompletedPayload = {
  listId: string;
  submittedAt?: string;
};

export type TasksActionPayloads = {
  createList: CreateListPayload;
  renameList: RenameListPayload;
  deleteList: DeleteListPayload;
  createTask: CreateTaskPayload;
  updateTask: UpdateTaskPayload;
  updateTaskManual: UpdateTaskPayload;
  moveTask: MoveTaskPayload;
  moveTaskManual: MoveTaskPayload;
  moveTaskCrossList: MoveTaskPayload;
  moveTaskCrossListManual: MoveTaskPayload;
  deleteTask: DeleteTaskPayload;
  clearCompleted: ClearCompletedPayload;
};

export type PendingTasksRecord = JournalEntry<TaggedAction<TasksActionPayloads>>;

/** Minimal provisional-ID resolver surface needed by pure simulation helpers. */
export type TasksIdResolver = {
  resolve(id: string): string;
  isResolved(id: string): boolean;
};

/** Concrete default list ID or dynamic getter used during a live cursor walk. */
export type DefaultListIdSource = string | (() => string | undefined) | undefined;

function resolveDefaultListId(source: DefaultListIdSource): string | undefined {
  return typeof source === "function" ? source() : source;
}

// -- Helpers ----------------------------------------------------------------

/**
 * Resolves a list reference to its canonical simulation identity: `"@default"` maps to
 * `defaultListId` when known, and provisional list IDs resolve through `ids.resolve()`.
 */
export function canonicalListId(
  listId: string,
  ids: TasksIdResolver,
  defaultListId?: DefaultListIdSource,
): string {
  if (listId === "@default") return resolveDefaultListId(defaultListId) ?? "@default";
  return ids.resolve(listId);
}

/** True when any pending action references `"@default"` as a source, destination, or target list. */
export function pendingReferencesDefaultList(pending: readonly PendingTasksRecord[]): boolean {
  for (const { action } of pending) {
    switch (action.kind) {
      case "renameList":
      case "deleteList":
      case "createTask":
      case "updateTask":
      case "updateTaskManual":
      case "deleteTask":
      case "clearCompleted":
        if (action.payload.listId === "@default") return true;
        break;
      case "moveTask":
      case "moveTaskManual":
      case "moveTaskCrossList":
      case "moveTaskCrossListManual":
        if (action.payload.sourceListId === "@default" || action.payload.destinationListId === "@default") {
          return true;
        }
        break;
      default:
        break;
    }
  }
  return false;
}

function parseSubmittedAt(iso: string | undefined, fallback: Date): Date {
  if (iso !== undefined) {
    const parsed = new Date(iso);
    if (!Number.isNaN(parsed.valueOf())) return parsed;
  }
  return fallback;
}

function laterDate(existing: Date | undefined, next: Date): Date {
  return existing !== undefined && existing.getTime() > next.getTime() ? existing : next;
}

function cloneTaskInfo(info: GoogleTaskInfo): GoogleTaskInfo {
  return {
    ...info,
    ...(info.links !== undefined ? { links: info.links.map(link => ({ ...link })) } : {}),
    ...(info.assignment !== undefined ? { assignment: { ...info.assignment } } : {}),
  };
}

function mergeSortedRecords(
  a: readonly PendingTasksRecord[],
  b: readonly PendingTasksRecord[],
): readonly PendingTasksRecord[] {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out: PendingTasksRecord[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ra = a[i];
    const rb = b[j];
    if (ra.id < rb.id) {
      out.push(ra);
      i++;
    } else if (rb.id < ra.id) {
      out.push(rb);
      j++;
    } else {
      out.push(ra);
      i++;
      j++;
    }
  }
  while (i < a.length) out.push(a[i++]);
  while (j < b.length) out.push(b[j++]);
  return out;
}

// -- Task list simulation ---------------------------------------------------

/** Indexes pending list-level actions by canonical list ID. */
export function createListSimulationView(
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  defaultListId?: string,
): SimulationView<PendingTasksRecord, string> {
  return createSimulationView(pending, action => {
    switch (action.kind) {
      case "createList":
        return ids.isResolved(action.payload.provisionalListId) ? [] : [action.payload.provisionalListId];
      case "renameList":
      case "deleteList":
        return [canonicalListId(action.payload.listId, ids, defaultListId)];
      default:
        return [];
    }
  });
}

/** Pending `createList` provisional IDs that have not yet bound to a concrete Google list ID. */
export function pendingCreatedListIds(
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const sorted = pending.toSorted((a, b) => a.id - b.id);
  for (const { action } of sorted) {
    if (action.kind !== "createList") continue;
    const id = action.payload.provisionalListId;
    if (!ids.isResolved(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Simulation store folding `createList`, `renameList`, and `deleteList` over one list row. */
export function createListSimulationStore(
  ids: TasksIdResolver,
  defaultListId: DefaultListIdSource,
  fallbackNow: Date,
): SimulationStore<string, GoogleTaskListInfo, GoogleTaskListInfo, PendingTasksRecord> {
  return createSimulationStore<string, GoogleTaskListInfo, GoogleTaskListInfo, PendingTasksRecord>({
    initial: row => ({ ...row }),
    reduce: (entity, record) => {
      const { action } = record;
      switch (action.kind) {
        case "createList": {
          if (entity !== undefined) return { kind: "known-no-effect" };
          return {
            kind: "applied",
            value: {
              id: ids.resolve(action.payload.provisionalListId),
              title: action.payload.title,
              updated: parseSubmittedAt(action.payload.submittedAt, fallbackNow),
            },
          };
        }
        case "renameList": {
          if (entity === undefined) return { kind: "known-no-effect" };
          if (canonicalListId(action.payload.listId, ids, defaultListId) !== entity.id) {
            return { kind: "known-no-effect" };
          }
          return {
            kind: "applied",
            value: {
              ...entity,
              title: action.payload.title,
              updated: laterDate(entity.updated, parseSubmittedAt(action.payload.submittedAt, fallbackNow)),
            },
          };
        }
        case "deleteList": {
          if (entity === undefined) return { kind: "known-no-effect" };
          if (canonicalListId(action.payload.listId, ids, defaultListId) !== entity.id) {
            return { kind: "known-no-effect" };
          }
          return { kind: "deleted" };
        }
        default:
          return { kind: "known-no-effect" };
      }
    },
  });
}

/** True when a pending `deleteList` targets `listId`. */
export function isListPendingDeleted(
  listId: string,
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  defaultListId?: string,
): boolean {
  const target = canonicalListId(listId, ids, defaultListId);
  for (const { action } of pending) {
    if (
      action.kind === "deleteList" &&
      canonicalListId(action.payload.listId, ids, defaultListId) === target
    ) {
      return true;
    }
  }
  return false;
}

/** Folds pending list actions onto `base` (or `undefined` for an unresolved provisional list). */
export function foldTaskList(
  listId: string,
  base: GoogleTaskListInfo | undefined,
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  defaultListId: string | undefined,
  fallbackNow: Date,
): GoogleTaskListInfo | undefined {
  const target = canonicalListId(listId, ids, defaultListId);
  const store = createListSimulationStore(ids, defaultListId, fallbackNow);
  const view = createListSimulationView(pending, ids, defaultListId);
  return store.fold(target, base, view.forTarget(target)).entity;
}

// -- Task simulation --------------------------------------------------------

/**
 * Indexes pending task actions by task ID, merging cascading actions (`moveTask`, `deleteTask`,
 * `clearCompleted`, `deleteList`) into each task's record stream in action ID order so cross-list
 * moves, subtask cascades, list clears, and list deletes fold accurately.
 */
export function createTaskSimulationView(
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
): SimulationView<PendingTasksRecord, string> {
  const direct = createSimulationView(pending, action => {
    switch (action.kind) {
      case "createTask":
        return ids.isResolved(action.payload.provisionalTaskId) ? [] : [action.payload.provisionalTaskId];
      case "updateTask":
      case "updateTaskManual":
      case "moveTask":
      case "moveTaskManual":
        return [ids.resolve(action.payload.taskId)];
      default:
        return [];
    }
  });
  const broadcasts = direct.all().filter(record =>
    record.action.kind === "deleteTask" ||
    record.action.kind === "clearCompleted" ||
    record.action.kind === "deleteList",
  );
  if (broadcasts.length === 0) return direct;
  return Object.freeze({
    all: direct.all,
    forTarget: (target: string) => mergeSortedRecords(direct.forTarget(target), broadcasts),
  });
}

/** Pending `createTask` provisional IDs that have not yet bound to a concrete Google task ID. */
export function pendingCreatedTaskIds(
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  listId?: string,
  defaultListId?: string,
): string[] {
  const target = listId !== undefined ? canonicalListId(listId, ids, defaultListId) : undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  const sorted = pending.toSorted((a, b) => a.id - b.id);
  for (const { action } of sorted) {
    if (action.kind !== "createTask") continue;
    if (target !== undefined && canonicalListId(action.payload.listId, ids, defaultListId) !== target) {
      continue;
    }
    const id = action.payload.provisionalTaskId;
    if (!ids.isResolved(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Simulation store folding all task and list-wide actions over one `GoogleTaskInfo` row. */
export function createTaskSimulationStore(
  ids: TasksIdResolver,
  defaultListId: DefaultListIdSource,
  fallbackNow: Date,
): SimulationStore<string, GoogleTaskInfo, GoogleTaskInfo, PendingTasksRecord> {
  return createSimulationStore<string, GoogleTaskInfo, GoogleTaskInfo, PendingTasksRecord>({
    initial: cloneTaskInfo,
    reduce: (entity, record, ctx) => {
      const { action } = record;
      switch (action.kind) {
        case "createTask": {
          if (entity !== undefined) return { kind: "known-no-effect" };
          const createdId = ids.resolve(action.payload.provisionalTaskId);
          if (createdId !== ctx.id) return { kind: "known-no-effect" };
          const ts = parseSubmittedAt(action.payload.submittedAt, fallbackNow);
          const parentId = action.payload.parentId !== undefined
            ? ids.resolve(action.payload.parentId)
            : undefined;
          const created: GoogleTaskInfo = {
            id: createdId,
            listId: canonicalListId(action.payload.listId, ids, defaultListId),
            title: action.payload.title,
            ...(action.payload.notes !== undefined && action.payload.notes.length > 0
              ? { notes: action.payload.notes }
              : {}),
            status: "needsAction",
            ...(action.payload.due !== undefined ? { due: action.payload.due } : {}),
            updated: ts,
            ...(parentId !== undefined ? { parentId } : {}),
          };
          return { kind: "applied", value: created };
        }
        case "updateTask":
        case "updateTaskManual": {
          if (entity === undefined) return { kind: "known-no-effect" };
          if (ids.resolve(action.payload.taskId) !== entity.id) {
            return { kind: "known-no-effect" };
          }
          if (canonicalListId(action.payload.listId, ids, defaultListId) !== entity.listId) {
            return { kind: "known-no-effect" };
          }
          const ts = parseSubmittedAt(action.payload.submittedAt, fallbackNow);
          const next = cloneTaskInfo(entity);
          next.updated = laterDate(entity.updated, ts);
          if (action.payload.title !== undefined) next.title = action.payload.title;
          if (action.payload.notes === null || action.payload.notes === "") {
            delete next.notes;
          } else if (action.payload.notes !== undefined) {
            next.notes = action.payload.notes;
          }
          if (action.payload.due === null) {
            delete next.due;
          } else if (action.payload.due !== undefined) {
            next.due = action.payload.due;
          }
          if (action.payload.status === "completed") {
            next.status = "completed";
            next.completedAt = laterDate(entity.completedAt, ts);
          } else if (action.payload.status === "needsAction") {
            next.status = "needsAction";
            delete next.completedAt;
            delete next.hidden;
          }
          return { kind: "applied", value: next };
        }
        case "moveTask":
        case "moveTaskManual": {
          if (entity === undefined) return { kind: "known-no-effect" };
          const targetTaskId = ids.resolve(action.payload.taskId);
          if (entity.id !== targetTaskId) return { kind: "known-no-effect" };
          const sourceList = canonicalListId(action.payload.sourceListId, ids, defaultListId);
          const destList = canonicalListId(action.payload.destinationListId, ids, defaultListId);
          if (sourceList !== entity.listId || destList !== entity.listId) {
            return { kind: "known-no-effect" };
          }
          const ts = parseSubmittedAt(action.payload.submittedAt, fallbackNow);
          const next = cloneTaskInfo(entity);
          next.updated = laterDate(entity.updated, ts);
          if (action.payload.parentId === null) {
            delete next.parentId;
          } else if (typeof action.payload.parentId === "string") {
            next.parentId = ids.resolve(action.payload.parentId);
          }
          // Exact server-side sibling position is only known after Google assigns `position`.
          delete next.position;
          return { kind: "applied", value: next };
        }
        case "clearCompleted": {
          if (entity === undefined) return { kind: "known-no-effect" };
          const targetList = canonicalListId(action.payload.listId, ids, defaultListId);
          if (entity.listId !== targetList || entity.status !== "completed") {
            return { kind: "known-no-effect" };
          }
          const next = cloneTaskInfo(entity);
          next.hidden = true;
          next.updated = laterDate(entity.updated, parseSubmittedAt(action.payload.submittedAt, fallbackNow));
          return { kind: "applied", value: next };
        }
        case "deleteTask": {
          if (entity === undefined) return { kind: "known-no-effect" };
          if (canonicalListId(action.payload.listId, ids, defaultListId) !== entity.listId) {
            return { kind: "known-no-effect" };
          }
          const targetTaskId = ids.resolve(action.payload.taskId);
          if (entity.id === targetTaskId || entity.parentId === targetTaskId) {
            return { kind: "deleted" };
          }
          return { kind: "known-no-effect" };
        }
        case "deleteList": {
          if (entity === undefined) return { kind: "known-no-effect" };
          const targetList = canonicalListId(action.payload.listId, ids, defaultListId);
          if (entity.listId === targetList) {
            return { kind: "deleted" };
          }
          return { kind: "known-no-effect" };
        }
        default:
          return { kind: "known-no-effect" };
      }
    },
  });
}

/** Folds pending actions onto one task (with `base = undefined` for an unresolved provisional task). */
export function foldTask(
  taskId: string,
  base: GoogleTaskInfo | undefined,
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  defaultListId: string | undefined,
  fallbackNow: Date,
): GoogleTaskInfo | undefined {
  const target = ids.resolve(taskId);
  const store = createTaskSimulationStore(ids, defaultListId, fallbackNow);
  const view = createTaskSimulationView(pending, ids);
  return store.fold(target, base, view.forTarget(target)).entity;
}

/**
 * Filter fields from `NormalizedListTasksOptions` that determine whether a pending in-list edit
 * could bring an otherwise provider-excluded concrete task into a `listTasks()` result.
 */
export type TasksRereadFilter = {
  readonly includeCompleted: boolean;
  readonly dueMin?: string;
  readonly dueMax?: string;
  readonly completedMin?: Date;
  readonly completedMax?: Date;
  readonly updatedMin?: Date;
};

/**
 * Identifies concrete Google tasks in `targetListId` whose pending in-list edits could change
 * whether they match `filter` (so `listTasks()` only re-reads tasks Google might omit, avoiding
 * unnecessary `tasks.get` calls for non-membership edits like title/notes updates).
 */
export function collectInListEditedConcreteTasks(
  targetListId: string,
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  defaultListId: string | undefined,
  filter: TasksRereadFilter,
): string[] {
  const needsOpenReopen = !filter.includeCompleted;
  const needsDue = filter.dueMin !== undefined || filter.dueMax !== undefined;
  const needsCompleted = filter.completedMin !== undefined || filter.completedMax !== undefined;
  const needsUpdated = filter.updatedMin !== undefined;
  if (!needsOpenReopen && !needsDue && !needsCompleted && !needsUpdated) return [];

  const canonicalTarget = canonicalListId(targetListId, ids, defaultListId);
  if (!ids.isResolved(canonicalTarget)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { action } of pending) {
    if (action.kind === "updateTask" || action.kind === "updateTaskManual") {
      if (!ids.isResolved(action.payload.taskId)) continue;
      if (canonicalListId(action.payload.listId, ids, defaultListId) !== canonicalTarget) continue;
      const couldMatch =
        needsUpdated ||
        (needsOpenReopen && action.payload.status === "needsAction") ||
        (needsDue && typeof action.payload.due === "string") ||
        (needsCompleted && action.payload.status === "completed");
      if (!couldMatch) continue;
      const taskId = ids.resolve(action.payload.taskId);
      if (!seen.has(taskId)) {
        seen.add(taskId);
        out.push(taskId);
      }
    } else if (needsUpdated && (action.kind === "moveTask" || action.kind === "moveTaskManual")) {
      if (!ids.isResolved(action.payload.taskId)) continue;
      const source = canonicalListId(action.payload.sourceListId, ids, defaultListId);
      const dest = canonicalListId(action.payload.destinationListId, ids, defaultListId);
      if (source !== canonicalTarget || dest !== canonicalTarget) continue;
      const taskId = ids.resolve(action.payload.taskId);
      if (!seen.has(taskId)) {
        seen.add(taskId);
        out.push(taskId);
      }
    }
  }
  return out;
}

/**
 * True when `targetListId` has a pending `clearCompleted` action. Used by `listTasks()` to avoid
 * sending a provider-side `updatedMin` filter that would exclude completed tasks whose simulated
 * `clearCompleted` advances `updated` past the cutoff.
 */
export function hasPendingClearCompleted(
  targetListId: string,
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  defaultListId?: DefaultListIdSource,
): boolean {
  const canonicalTarget = canonicalListId(targetListId, ids, defaultListId);
  for (const { action } of pending) {
    if (
      action.kind === "clearCompleted" &&
      canonicalListId(action.payload.listId, ids, defaultListId) === canonicalTarget
    ) {
      return true;
    }
  }
  return false;
}

function touchedListIds(
  action: TaggedAction<TasksActionPayloads>,
  ids: TasksIdResolver,
  defaultListId: string | undefined,
): string[] {
  switch (action.kind) {
    case "createList":
      return [ids.resolve(action.payload.provisionalListId)];
    case "renameList":
    case "deleteList":
    case "createTask":
    case "updateTask":
    case "updateTaskManual":
    case "deleteTask":
    case "clearCompleted":
      return [canonicalListId(action.payload.listId, ids, defaultListId)];
    case "moveTask":
    case "moveTaskManual":
    case "moveTaskCrossList":
    case "moveTaskCrossListManual": {
      const src = canonicalListId(action.payload.sourceListId, ids, defaultListId);
      const dst = canonicalListId(action.payload.destinationListId, ids, defaultListId);
      return src === dst ? [src] : [src, dst];
    }
  }
}

function primaryTaskId(
  action: TaggedAction<TasksActionPayloads>,
  ids: TasksIdResolver,
): string | undefined {
  switch (action.kind) {
    case "createTask":
      return ids.resolve(action.payload.provisionalTaskId);
    case "updateTask":
    case "updateTaskManual":
    case "moveTask":
    case "moveTaskManual":
    case "moveTaskCrossList":
    case "moveTaskCrossListManual":
    case "deleteTask":
      return ids.resolve(action.payload.taskId);
    default:
      return undefined;
  }
}

function referencedTaskIds(
  action: TaggedAction<TasksActionPayloads>,
  ids: TasksIdResolver,
): string[] {
  const out: string[] = [];
  const primary = primaryTaskId(action, ids);
  if (primary !== undefined) out.push(primary);
  if (
    action.kind === "createTask" ||
    action.kind === "moveTask" ||
    action.kind === "moveTaskManual" ||
    action.kind === "moveTaskCrossList" ||
    action.kind === "moveTaskCrossListManual"
  ) {
    if (typeof action.payload.parentId === "string") out.push(ids.resolve(action.payload.parentId));
    if (typeof action.payload.afterTaskId === "string") out.push(ids.resolve(action.payload.afterTaskId));
  }
  return out;
}

function sharesAny(a: readonly string[], b: readonly string[]): boolean {
  return a.some(x => b.includes(x));
}

function conflictsWithClearCompleted(action: TaggedAction<TasksActionPayloads>): boolean {
  switch (action.kind) {
    case "clearCompleted":
    case "deleteList":
    case "deleteTask":
    case "moveTask":
    case "moveTaskManual":
    case "moveTaskCrossList":
    case "moveTaskCrossListManual":
      return true;
    case "updateTask":
    case "updateTaskManual":
      return action.payload.status !== undefined;
    default:
      return false;
  }
}

type MoveTasksAction = Extract<
  TaggedAction<TasksActionPayloads>,
  { kind: "moveTask" | "moveTaskManual" | "moveTaskCrossList" | "moveTaskCrossListManual" }
>;

type PositionedTasksAction =
  | MoveTasksAction
  | Extract<TaggedAction<TasksActionPayloads>, { kind: "createTask" }>;

function isMoveAction(action: TaggedAction<TasksActionPayloads>): action is MoveTasksAction {
  return (
    action.kind === "moveTask" ||
    action.kind === "moveTaskManual" ||
    action.kind === "moveTaskCrossList" ||
    action.kind === "moveTaskCrossListManual"
  );
}

function isPositionedAction(action: TaggedAction<TasksActionPayloads>): action is PositionedTasksAction {
  return action.kind === "createTask" || isMoveAction(action);
}

function destinationListOf(
  action: PositionedTasksAction,
  ids: TasksIdResolver,
  defaultListId: string | undefined,
): string {
  const listId = action.kind === "createTask" ? action.payload.listId : action.payload.destinationListId;
  return canonicalListId(listId, ids, defaultListId);
}

function effectiveDestinationParentOf(
  action: PositionedTasksAction,
  ids: TasksIdResolver,
): string | null | undefined {
  if (typeof action.payload.parentId === "string") return ids.resolve(action.payload.parentId);
  if (
    action.kind === "createTask" ||
    action.kind === "moveTaskManual" ||
    action.kind === "moveTaskCrossListManual"
  ) {
    // Unparented creates and assigned-task moves always land at the top level (`null`), never
    // inside a subtask group.
    return null;
  }
  return action.payload.parentId;
}

function positionsOverlap(
  prev: PositionedTasksAction,
  current: PositionedTasksAction,
  ids: TasksIdResolver,
  defaultListId: string | undefined,
): boolean {
  if (destinationListOf(prev, ids, defaultListId) !== destinationListOf(current, ids, defaultListId)) {
    return false;
  }
  const prevAfter = typeof prev.payload.afterTaskId === "string" ? ids.resolve(prev.payload.afterTaskId) : null;
  const currAfter = typeof current.payload.afterTaskId === "string" ? ids.resolve(current.payload.afterTaskId) : null;
  if (prevAfter !== currAfter) return false;
  if (prevAfter !== null) return true;
  const prevParent = effectiveDestinationParentOf(prev, ids);
  const currParent = effectiveDestinationParentOf(current, ids);
  if (prevParent === currParent) return true;
  const prevPrimary = primaryTaskId(prev, ids);
  const currPrimary = primaryTaskId(current, ids);
  // An omitted `parentId` keeps the moved task's existing parent, which can never be the task itself.
  if (prevParent === undefined && currParent !== prevPrimary) return true;
  if (currParent === undefined && prevParent !== currPrimary) return true;
  return false;
}

/**
 * Collects every parent task ID `taskId` could still be under in `sourceListId` when a newly
 * staged move applies: its live provider parent plus any parent assigned by an earlier pending
 * create or move into `sourceListId`.
 */
export function collectPossibleSourceParents(
  taskId: string,
  sourceListId: string,
  liveParentId: string | undefined,
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  defaultListId?: string,
  extraParentIds?: readonly string[],
): string[] {
  const resolvedTask = ids.resolve(taskId);
  const canonSource = canonicalListId(sourceListId, ids, defaultListId);
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (parentId: string | undefined) => {
    if (parentId === undefined) return;
    const resolved = ids.resolve(parentId);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    out.push(parentId);
  };
  add(liveParentId);
  if (extraParentIds) {
    for (const parentId of extraParentIds) add(parentId);
  }
  for (const entry of pending) {
    const a = entry.action;
    if (
      a.kind === "createTask" &&
      ids.resolve(a.payload.provisionalTaskId) === resolvedTask &&
      canonicalListId(a.payload.listId, ids, defaultListId) === canonSource
    ) {
      add(a.payload.parentId);
    } else if (
      isMoveAction(a) &&
      ids.resolve(a.payload.taskId) === resolvedTask &&
      canonicalListId(a.payload.destinationListId, ids, defaultListId) === canonSource &&
      typeof a.payload.parentId === "string"
    ) {
      add(a.payload.parentId);
    }
  }
  return out;
}
/**
 * Returns the ID of the earliest pending action (`id < actionId`) whose provider effect conflicts
 * with applying `current` out of order, or `undefined` when `current` can safely apply first.
 */
export function findEarlierConflictingAction(
  actionId: number,
  current: TaggedAction<TasksActionPayloads>,
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  defaultListId: string | undefined,
): number | undefined {
  const currentLists = touchedListIds(current, ids, defaultListId);
  const currentPrimaryTask = primaryTaskId(current, ids);
  const currentRefTasks = referencedTaskIds(current, ids);
  // When an in-list move omits `parentId`, `applyMoveTask` sends the child's preserved parent to
  // Google, so it must also wait for an earlier `reopen()` of that hidden parent.
  const currentPreservedParents =
    isMoveAction(current) && current.payload.parentId === undefined
      ? (current.payload.fromParentIds ?? []).map(pid => ids.resolve(pid))
      : [];
  const sorted = pending.toSorted((a, b) => a.id - b.id);
  for (const earlier of sorted) {
    if (earlier.id >= actionId) break;
    const prev = earlier.action;
    const prevLists = touchedListIds(prev, ids, defaultListId);
    const sameList = sharesAny(prevLists, currentLists);

    // 1. Deleting a list conflicts with every other action touching that list.
    if ((prev.kind === "deleteList" || current.kind === "deleteList") && sameList) {
      return earlier.id;
    }

    // 2. Concurrent renames on the same list must preserve submission order.
    if (prev.kind === "renameList" && current.kind === "renameList" && sameList) {
      return earlier.id;
    }

    // 3. clearCompleted depends on which tasks are completed/present in that list when it runs.
    //    One-way for createTask: an earlier subtask/positioned create must run before a later
    //    clearCompleted can hide its parent/sibling, while a later createTask (always open, and
    //    createSubtask already validates against pending clears) can safely auto-approve first.
    if (
      sameList &&
      ((prev.kind === "clearCompleted" && conflictsWithClearCompleted(current)) ||
        (current.kind === "clearCompleted" &&
          (conflictsWithClearCompleted(prev) ||
            (prev.kind === "createTask" &&
              (prev.payload.parentId !== undefined || prev.payload.afterTaskId !== undefined)))))
    ) {
      return earlier.id;
    }

    // 4. Two actions mutating the same task, deleting/reopening/moving a task referenced by a
    //    later action, or deleting/moving a task referenced by an earlier action in the same list,
    //    or two moves targeting the same sibling position in one list.
    const prevPrimaryTask = primaryTaskId(prev, ids);
    if (prevPrimaryTask !== undefined && currentPrimaryTask === prevPrimaryTask) {
      return earlier.id;
    }
    const prevRefTasks = referencedTaskIds(prev, ids);
    const prevMoveChangesParentOrList =
      isMoveAction(prev) &&
      (prev.payload.parentId !== undefined ||
        canonicalListId(prev.payload.sourceListId, ids, defaultListId) !==
          canonicalListId(prev.payload.destinationListId, ids, defaultListId));
    const prevTargetList =
      prev.kind === "createTask"
        ? canonicalListId(prev.payload.listId, ids, defaultListId)
        : isMoveAction(prev)
          ? canonicalListId(prev.payload.destinationListId, ids, defaultListId)
          : undefined;
    const currentSourceList =
      current.kind === "deleteTask"
        ? canonicalListId(current.payload.listId, ids, defaultListId)
        : isMoveAction(current)
          ? canonicalListId(current.payload.sourceListId, ids, defaultListId)
          : undefined;
    const currentRemovesOrNestsFromSource =
      isMoveAction(current) &&
      (typeof current.payload.parentId === "string" ||
        canonicalListId(current.payload.sourceListId, ids, defaultListId) !==
          canonicalListId(current.payload.destinationListId, ids, defaultListId));
    const currentAfterTask =
      (current.kind === "createTask" || isMoveAction(current)) && typeof current.payload.afterTaskId === "string"
        ? ids.resolve(current.payload.afterTaskId)
        : undefined;
    const prevAfterTask =
      (prev.kind === "createTask" || isMoveAction(prev)) && typeof prev.payload.afterTaskId === "string"
        ? ids.resolve(prev.payload.afterTaskId)
        : undefined;
    if (
      prevPrimaryTask !== undefined &&
      ((prev.kind === "deleteTask" && currentRefTasks.includes(prevPrimaryTask)) ||
        ((prev.kind === "updateTask" || prev.kind === "updateTaskManual") &&
          prev.payload.status === "needsAction" &&
          (currentRefTasks.includes(prevPrimaryTask) ||
            currentPreservedParents.includes(prevPrimaryTask))) ||
        (isMoveAction(prev) &&
          (currentAfterTask === prevPrimaryTask ||
            (prevMoveChangesParentOrList && currentRefTasks.includes(prevPrimaryTask)))))
    ) {
      return earlier.id;
    }
    if (
      currentPrimaryTask !== undefined &&
      prevTargetList !== undefined &&
      currentSourceList === prevTargetList &&
      ((current.kind === "deleteTask" && prevRefTasks.includes(currentPrimaryTask)) ||
        (isMoveAction(current) &&
          (prevAfterTask === currentPrimaryTask ||
            (currentRemovesOrNestsFromSource && prevRefTasks.includes(currentPrimaryTask)))))
    ) {
      return earlier.id;
    }
    // A parent delete cascades to subtasks on Google: apply any earlier reparenting or cross-list
    // move that could rescue a child out of that parent first.
    if (
      current.kind === "deleteTask" &&
      currentPrimaryTask !== undefined &&
      prevMoveChangesParentOrList &&
      prev.payload.fromParentIds?.some(pid => ids.resolve(pid) === currentPrimaryTask) &&
      canonicalListId(prev.payload.sourceListId, ids, defaultListId) === currentSourceList
    ) {
      return earlier.id;
    }
    // A cross-list parent transfer carries its subtasks into the destination list: wait for
    // earlier moves, edits, or deletes targeting a subtask of the moved parent in `currentSourceList`
    // (and conservatively wait for concrete deletes / note-clearing updates whose ancestry was not
    // inspected at staging time) without blocking transfers on known-unrelated tasks.
    if (
      (current.kind === "moveTaskCrossList" || current.kind === "moveTaskCrossListManual") &&
      currentPrimaryTask !== undefined &&
      currentSourceList !== undefined &&
      (((prev.kind === "updateTask" || prev.kind === "updateTaskManual" || prev.kind === "deleteTask") &&
        (prev.payload.fromParentIds === undefined ||
          prev.payload.fromParentIds.some(pid => ids.resolve(pid) === currentPrimaryTask)) &&
        canonicalListId(prev.payload.listId, ids, defaultListId) === currentSourceList) ||
        (isMoveAction(prev) &&
          prev.payload.fromParentIds?.some(pid => ids.resolve(pid) === currentPrimaryTask) &&
          canonicalListId(prev.payload.sourceListId, ids, defaultListId) === currentSourceList))
    ) {
      return earlier.id;
    }
    // Preserve submission order when two moves (or a create followed by a move, or an explicit
    // `afterTaskId` create after a move/create) target the same sibling slot; default unpositioned
    // creates remain independent so users can approve/reject new tasks in any order.
    if (
      isPositionedAction(prev) &&
      (isMoveAction(current) ||
        (current.kind === "createTask" && current.payload.afterTaskId !== undefined)) &&
      positionsOverlap(prev, current, ids, defaultListId)
    ) {
      return earlier.id;
    }
  }
  return undefined;
}
