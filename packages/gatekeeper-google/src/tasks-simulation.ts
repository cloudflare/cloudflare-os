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
  /**
   * Tasks the view queued to move to another list before deleting this one. Google deletes a
   * list's tasks with it, so the delete refuses to apply while any of them is still in it: the
   * move that was to take it out failed, or was rejected.
   */
  movedOutTaskIds?: string[];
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
  /** `undefined` = preserve current parent (in-list move only); `null` = move to top level. */
  parentId?: string | null;
  /** `null` = first among siblings; `undefined` = omit `previous` parameter. */
  afterTaskId?: string | null;
  submittedAt?: string;
  /**
   * Cross-list moves only: subtasks the view queued to move out from under this task before
   * moving it. Google moves a task's subtasks with it, so the move refuses to apply while any of
   * them is still there: the move that was to take it out failed, or was rejected.
   */
  movedOutTaskIds?: string[];
};

export type DeleteTaskPayload = {
  listId: string;
  taskId: string;
  /**
   * Tasks the view queued to move out from under this task before deleting it. Google deletes a
   * task's subtasks with it, so the delete refuses to apply while any of them is still there: the
   * move that was to take it out failed, or was rejected.
   */
  movedOutTaskIds?: string[];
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
  }, { keepOrder: true });
}

/** Pending `createList` provisional IDs that have not yet bound to a concrete Google list ID. */
export function pendingCreatedListIds(
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { action } of pending) {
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
 * `clearCompleted`, `deleteList`) into each task's record stream in replay order so cross-list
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
  }, { keepOrder: true });
  const isBroadcast = (record: PendingTasksRecord) =>
    record.action.kind === "deleteTask" ||
    record.action.kind === "clearCompleted" ||
    record.action.kind === "deleteList";
  const broadcasts = direct.all().filter(isBroadcast);
  if (broadcasts.length === 0) return direct;
  return Object.freeze({
    all: direct.all,
    // Keeps the view's replay order, which is not ID order once staged actions precede a branch's.
    forTarget: (target: string) => {
      const own = new Set(direct.forTarget(target).map(record => record.id));
      return direct.all().filter(record => own.has(record.id) || isBroadcast(record));
    },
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
  for (const { action } of pending) {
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

/**
 * The tasks `pending` (replay order) moves out of `listId`, or with `parentId` out from under that
 * task there (to another parent or the top level too): what a delete of either queued after them
 * expects to no longer hold. A task's last move decides, so one moved back is left out; out of a
 * list, a task last put under one that leaves counts too, since it leaves with it. A move of a
 * task that was never under `parentId` costs that delete one read at apply.
 */
export function tasksMovedOutFrom(
  listId: string,
  parentId: string | undefined,
  pending: readonly PendingTasksRecord[],
  ids: TasksIdResolver,
  defaultListId?: DefaultListIdSource,
): string[] {
  const list = canonicalListId(listId, ids, defaultListId);
  const parent = parentId === undefined ? undefined : ids.resolve(parentId);
  const movedOut = new Map<string, boolean>();
  // Out of a list: the parent each task was last put under in it, null at the top level.
  const parentAfter = new Map<string, string | null>();
  for (const { action } of pending) {
    if (
      action.kind !== "moveTask" && action.kind !== "moveTaskManual" &&
      action.kind !== "moveTaskCrossList" && action.kind !== "moveTaskCrossListManual"
    ) {
      continue;
    }
    const p = action.payload;
    const task = ids.resolve(p.taskId);
    const from = canonicalListId(p.sourceListId, ids, defaultListId);
    const to = canonicalListId(p.destinationListId, ids, defaultListId);
    if (parent === undefined && to === list) {
      if (p.parentId !== undefined) parentAfter.set(task, p.parentId === null ? null : ids.resolve(p.parentId));
      else if (from !== list) parentAfter.set(task, null);
    }
    // A move in from elsewhere matters only to undo an earlier move out.
    if (task === parent || (from !== list && !movedOut.has(task))) continue;
    // Within the list an omitted `parentId` keeps the task's parent; from another list it lands
    // at the top level.
    if (parent !== undefined && p.parentId === undefined && from === list && to === list) continue;
    const inside = to === list &&
      (parent === undefined || (typeof p.parentId === "string" && ids.resolve(p.parentId) === parent));
    movedOut.set(task, !inside);
  }
  for (const task of parentAfter.keys()) {
    const seen = new Set<string>();
    for (let up = parentAfter.get(task); up && !seen.has(up); up = parentAfter.get(up)) {
      seen.add(up);
      if (movedOut.get(up)) {
        movedOut.set(task, true);
        break;
      }
    }
  }
  return [...movedOut].filter(([, out]) => out).map(([taskId]) => taskId);
}
