// Google Tasks gatekeeper Durable Object, session capabilities, observer model, and approval-gated actions.

import { DurableObject, RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type {
  ActionKind, ApprovalQueue, Gatekeeper, GatekeeperUserVerifier, GitCache,
  ObservationDescription, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  ActionApplyError, ActionJournal, ActionOutcomeUnknownError, defineActions,
  type ActionFence, type BoundActionSet, type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import { buildDescription, codeSpan } from "@gadgets/gatekeeper-kit/action-description";
import { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type { AccessTokenRequest } from "./auth-retry";
import { CursorPager } from "./cursor";
import { getGoogleAccountProfile, type GoogleAccessToken } from "./google-api";
import { verifyGoogleSubresourceAccess } from "./google-verifier-types";
import { GOOGLE_TASK_LIST_RESOURCE, GOOGLE_TASKS_RESOURCE } from "./resources";
import { ApprovalQueueRpcTarget, RpcCursor, SharedApprovalQueue } from "./shared-approval-queue";
import {
  GoogleTasksApi, TasksApiError, normalizeListTasksOptions, taskMatchesListOptions,
  validateCalendarDate, validateNotes, validateTaskId, validateTaskListId, validateTitle,
  type LiveGoogleTask,
} from "./tasks-api";
import type {
  Cursor, GoogleListTasksOptions, GoogleTask, GoogleTaskDraft, GoogleTaskInfo, GoogleTaskList,
  GoogleTaskListInfo, GoogleTaskPatch, GoogleTaskPosition, GoogleTaskStatus,
} from "./task-list-types";
import type { GoogleTasksSession } from "./tasks-types";
import { stripTypeModulePrefix, TASKS_TYPES_MODULE_PREFIX } from "./type-bundle";
import TASK_LIST_TYPES_CODE from "./task-list-types.txt";
import TASKS_TYPES_CODE from "./tasks-types.txt";

type Env = Cloudflare.Env;

// -- Agent type bundles -----------------------------------------------------

let tasksAgentTypesCode: string | undefined;

/** Self-contained agent declaration for a single-list binding (`GoogleTaskList`). */
export function getGoogleTaskListTypesCode(): string {
  return TASK_LIST_TYPES_CODE;
}

/** Combined self-contained agent declaration for an account-wide binding (`GoogleTasksSession`). */
export function getGoogleTasksTypesCode(): string {
  return tasksAgentTypesCode ??=
    `${TASK_LIST_TYPES_CODE}\n${stripTypeModulePrefix(TASKS_TYPES_CODE, TASKS_TYPES_MODULE_PREFIX)}`;
}

// -- Subresources (Strategy A: private to the connected Google account) -----

/** Subresource namespace for Google Tasks reads. */
export const TASKS_SUBRESOURCE_NAMESPACE = "tasks";
const TASKS_USER_FRAGMENT = "user";

/** Parsed Google Tasks subresource identity. */
export type TasksSubresource = { kind: "tasksUser"; subject: string };

/** Canonical subresource ID for Google Tasks reads owned by Google OIDC `subject`. */
export function tasksUserSubresource(subject: string): string {
  return formatSubresourceId({
    namespace: TASKS_SUBRESOURCE_NAMESPACE,
    fragments: [{ name: TASKS_USER_FRAGMENT, id: subject }],
  });
}

/** Parses a Google Tasks subresource ID; throws on any unknown namespace, kind, or shape. */
export function parseTasksSubresource(subresource: string): TasksSubresource {
  const parsed = parseSubresourceId(subresource);
  if (parsed.namespace !== TASKS_SUBRESOURCE_NAMESPACE) {
    throw new Error("Not a Google Tasks subresource.");
  }
  const [fragment] = parsed.fragments;
  if (parsed.fragments.length !== 1 || fragment?.name !== TASKS_USER_FRAGMENT || !fragment.id) {
    throw new Error("Unsupported Google Tasks subresource.");
  }
  return { kind: "tasksUser", subject: fragment.id };
}

/** Typed observation description requiring explicit `subresources` on every read. */
type TasksReadObservation = ObservationDescription & { subresources: string[] };

// -- Action kinds & definitions ---------------------------------------------

export const CREATE_TASK_LISTS_ACTION: ActionKind = {
  tag: "createTaskLists",
  label: "Create task lists",
};

export const RENAME_TASK_LISTS_ACTION: ActionKind = {
  tag: "renameTaskLists",
  label: "Rename task lists",
};

export const MANAGE_TASKS_ACTION: ActionKind = {
  tag: "manageTasks",
  label: "Create, edit, and organize tasks",
};

const CLEAR_COMPLETED_ACTION: ActionKind = {
  tag: "clearCompletedTasks",
  label: "Clear completed tasks",
};

const DELETE_TASKS_ACTION: ActionKind = {
  tag: "deleteTasks",
  label: "Delete tasks",
};

const DELETE_TASK_LISTS_ACTION: ActionKind = {
  tag: "deleteTaskLists",
  label: "Delete task lists",
};

const ACCOUNT_AUTO_APPROVABLE_ACTIONS: ActionKind[] = [
  CREATE_TASK_LISTS_ACTION,
  RENAME_TASK_LISTS_ACTION,
  MANAGE_TASKS_ACTION,
];

const LIST_AUTO_APPROVABLE_ACTIONS: ActionKind[] = [
  RENAME_TASK_LISTS_ACTION,
  MANAGE_TASKS_ACTION,
];

const PROVISIONAL_PREFIX = "pending:";

function isProvisionalId(id: string): boolean {
  return id.startsWith(PROVISIONAL_PREFIX);
}

function displayListRef(listId: string): string {
  return listId === "@default" ? "the default list" : `list ${codeSpan(listId)}`;
}

type CreateListPayload = {
  provisionalListId: string;
  title: string;
};

type RenameListPayload = {
  listId: string;
  title: string;
};

type DeleteListPayload = {
  listId: string;
};

type CreateTaskPayload = {
  listId: string;
  provisionalTaskId: string;
  title: string;
  notes?: string;
  due?: string;
  parentId?: string;
  afterTaskId?: string;
};

type UpdateTaskPayload = {
  listId: string;
  taskId: string;
  title?: string;
  notes?: string | null;
  due?: string | null;
  status?: GoogleTaskStatus;
  reopen?: true;
};

type MoveTaskPayload = {
  sourceListId: string;
  destinationListId: string;
  taskId: string;
  /** `undefined` = preserve current parent (in-list move only); `null` = move to top level. */
  parentId?: string | null;
  /** `null` = first among siblings; `undefined` = omit `previous` parameter. */
  afterTaskId?: string | null;
};

type DeleteTaskPayload = {
  listId: string;
  taskId: string;
};

type ClearCompletedPayload = {
  listId: string;
};

type TasksActionPayloads = {
  createList: CreateListPayload;
  renameList: RenameListPayload;
  deleteList: DeleteListPayload;
  createTask: CreateTaskPayload;
  updateTask: UpdateTaskPayload;
  updateTaskManual: UpdateTaskPayload;
  moveTask: MoveTaskPayload;
  moveTaskManual: MoveTaskPayload;
  deleteTask: DeleteTaskPayload;
  clearCompleted: ClearCompletedPayload;
};

type FencedTasksApi = {
  readonly api: GoogleTasksApi;
  readonly credentialsId: string;
  assertCurrent(): Promise<void>;
};

type TasksActionHost = {
  openApplyApi(fence?: ActionFence): Promise<FencedTasksApi>;
  readonly provisionalIds: ProvisionalIds<string>;
  resolveConcreteListId(api: GoogleTasksApi, id: string): Promise<string>;
};

function depsOf(...ids: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id === "string" && isProvisionalId(id) && !out.includes(id)) {
      out.push(id);
    }
  }
  return out;
}

/**
 * Classifies errors from non-idempotent or irreversible provider calls (`insert`, `clear`, `move`)
 * that have no client idempotency key: definite 4xx refusals never applied (`ActionApplyError`);
 * ambiguous 5xx / timeout / network errors after dispatch may have committed on Google's side
 * (`ActionOutcomeUnknownError`) so the journal will not blindly replay them.
 */
function classifyIrreversibleError(error: unknown, operation: string): never {
  if (error instanceof ActionApplyError || error instanceof ActionOutcomeUnknownError) {
    throw error;
  }
  if (error instanceof TasksApiError) {
    if (error.isPreconditionFailed) {
      throw new ActionApplyError(
        `Google Tasks ${operation} was aborted because the task changed before this action could apply. ` +
        "Read the task again and resubmit if the change is still wanted.",
        { cause: error },
      );
    }
    if (error.isNotFound) {
      throw new ActionApplyError("The target task or list no longer exists in Google Tasks.", { cause: error });
    }
    if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
      throw new ActionApplyError(`Google Tasks rejected ${operation} [http=${error.status}].`, { cause: error });
    }
  }
  throw new ActionOutcomeUnknownError(
    `Google Tasks ${operation} failed with an uncertain outcome; check the list before retrying.`,
    { cause: error },
  );
}

/** Classifies errors from idempotent mutations or pre-dispatch reads. */
function classifyMutationError(error: unknown, operation: string): never {
  if (error instanceof ActionApplyError || error instanceof ActionOutcomeUnknownError) {
    throw error;
  }
  if (error instanceof TasksApiError) {
    if (error.isPreconditionFailed) {
      throw new ActionApplyError(
        `Google Tasks ${operation} was aborted because the task changed before this action could apply. ` +
        "Read the task again and resubmit if the change is still wanted.",
        { cause: error },
      );
    }
    if (error.isNotFound) {
      throw new ActionApplyError("The target task or list no longer exists in Google Tasks.", { cause: error });
    }
    if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
      throw new ActionApplyError(`Google Tasks rejected ${operation} [http=${error.status}].`, { cause: error });
    }
  }
  throw error;
}

function describeUpdateTask(payload: UpdateTaskPayload) {
  // Neutral preview using caller-supplied inputs only (never provider-fetched facts).
  const builder = buildDescription();
  const listRef = displayListRef(payload.listId);
  if (payload.reopen) {
    builder.prose(`Reopen task ${codeSpan(payload.taskId)} in ${listRef}.`);
  } else if (
    payload.status === "completed" &&
    payload.title === undefined &&
    payload.notes === undefined &&
    payload.due === undefined
  ) {
    builder.prose(`Complete task ${codeSpan(payload.taskId)} in ${listRef}.`);
  } else {
    builder.prose(`Update task ${codeSpan(payload.taskId)} in ${listRef}.`);
  }
  if (payload.title !== undefined) builder.inline("Title", payload.title);
  if (payload.notes === null || payload.notes === "") builder.inline("Notes", "(clear notes)");
  else if (payload.notes !== undefined) builder.verbatim("Notes", payload.notes);
  if (payload.due === null) builder.inline("Due date", "(clear due date)");
  else if (payload.due !== undefined) builder.inline("Due date", payload.due);
  if (payload.status !== undefined) builder.inline("Status", payload.status);

  const title = payload.reopen
    ? "Reopen Google task"
    : payload.status === "completed" && payload.title === undefined && payload.notes === undefined && payload.due === undefined
      ? "Complete Google task"
      : "Update Google task";
  return { title, implementsRevert: false, ...builder.finish() };
}

function describeMoveTask(payload: MoveTaskPayload) {
  // Neutral preview using caller-supplied inputs only (never provider-fetched facts).
  const crossList = payload.sourceListId !== payload.destinationListId;
  const builder = buildDescription();
  if (crossList) {
    builder.prose(
      `Move task ${codeSpan(payload.taskId)} (and any subtasks) from ` +
      `${displayListRef(payload.sourceListId)} to ${displayListRef(payload.destinationListId)}.`,
    );
  } else {
    builder.prose(`Reorder or reparent task ${codeSpan(payload.taskId)} in ${displayListRef(payload.sourceListId)}.`);
  }
  if (payload.parentId === null) builder.inline("Parent", "(top level)");
  else if (typeof payload.parentId === "string") builder.inline("Parent task", payload.parentId);
  if (payload.afterTaskId === null) builder.inline("Position", "(first among siblings)");
  else if (typeof payload.afterTaskId === "string") builder.inline("After task", payload.afterTaskId);
  return {
    title: crossList ? "Move Google task to another list" : "Reorder Google task",
    implementsRevert: false,
    ...builder.finish(),
  };
}

async function applyUpdateTask(
  payload: UpdateTaskPayload,
  host: TasksActionHost,
  fence: ActionFence | undefined,
  enforcePersonalAndPreserveNotes: boolean,
): Promise<void> {
  const { api } = await host.openApplyApi(fence);
  const listId = await host.resolveConcreteListId(api, payload.listId);
  const taskId = host.provisionalIds.requireResolved(payload.taskId, { expectedKind: "task" });

  let ifMatch: string | undefined;
  if (enforcePersonalAndPreserveNotes) {
    let live: LiveGoogleTask;
    try {
      live = await api.getTask(listId, taskId);
    } catch (error) {
      classifyMutationError(error, "tasks.get");
    }
    if (live.deleted) {
      throw new ActionApplyError("The target task has already been deleted.");
    }
    if (live.info.assignment !== undefined) {
      throw new ActionApplyError(
        "This task is assigned from a shared Google Docs or Chat surface and requires explicit approval to edit.",
      );
    }
    if ((payload.notes === null || payload.notes === "") && live.info.notes !== undefined && live.info.notes.length > 0) {
      throw new ActionApplyError(
        "This task has notes; removing existing notes requires explicit approval.",
      );
    }
    if (!live.etag) {
      throw new ActionApplyError(
        "Google Tasks did not return an ETag for conditional update verification; resubmit with explicit approval.",
      );
    }
    ifMatch = live.etag;
  }

  try {
    await api.patchTask(
      listId,
      taskId,
      {
        ...(payload.title !== undefined ? { title: payload.title } : {}),
        ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
        ...(payload.due !== undefined ? { due: payload.due } : {}),
        ...(payload.status !== undefined ? { status: payload.status } : {}),
      },
      ifMatch,
    );
  } catch (error) {
    classifyIrreversibleError(error, "tasks.patch");
  }
}

async function applyMoveTask(
  payload: MoveTaskPayload,
  host: TasksActionHost,
  fence: ActionFence | undefined,
  enforcePersonal: boolean,
  requireDifferentLists: boolean,
): Promise<void> {
  const { api } = await host.openApplyApi(fence);
  const sourceListId = await host.resolveConcreteListId(api, payload.sourceListId);
  const destinationListId = await host.resolveConcreteListId(api, payload.destinationListId);
  if (requireDifferentLists && sourceListId === destinationListId) {
    throw new ActionApplyError(
      "moveTask() moves a task between different lists; use GoogleTask.move() to reorder or reparent within the same list.",
    );
  }
  const taskId = host.provisionalIds.requireResolved(payload.taskId, { expectedKind: "task" });
  const explicitParentId = typeof payload.parentId === "string"
    ? host.provisionalIds.requireResolved(payload.parentId, { expectedKind: "task" })
    : payload.parentId;
  const afterTaskId = typeof payload.afterTaskId === "string"
    ? host.provisionalIds.requireResolved(payload.afterTaskId, { expectedKind: "task" })
    : payload.afterTaskId;

  const needsLiveFetch = enforcePersonal || explicitParentId === undefined;
  let live: LiveGoogleTask | undefined;
  if (needsLiveFetch) {
    try {
      live = await api.getTask(sourceListId, taskId);
    } catch (error) {
      classifyMutationError(error, "tasks.get");
    }
    if (live.deleted) {
      throw new ActionApplyError("The target task has already been deleted.");
    }
    if (enforcePersonal) {
      if (live.info.assignment !== undefined) {
        throw new ActionApplyError(
          "This task is assigned from a shared Google Docs or Chat surface and requires explicit approval to move.",
        );
      }
      if (!live.etag) {
        throw new ActionApplyError(
          "Google Tasks did not return an ETag for conditional move verification; resubmit with explicit approval.",
        );
      }
    }
  }

  const effectiveParentId = explicitParentId === undefined
    ? live?.info.parentId
    : explicitParentId ?? undefined;

  try {
    await api.moveTask(
      sourceListId,
      taskId,
      {
        ...(destinationListId !== sourceListId ? { destinationListId } : {}),
        ...(effectiveParentId !== undefined ? { parentId: effectiveParentId } : {}),
        ...(afterTaskId !== undefined && afterTaskId !== null ? { afterTaskId } : {}),
      },
      enforcePersonal ? live?.etag : undefined,
    );
  } catch (error) {
    classifyIrreversibleError(error, "tasks.move");
  }
}

const TASKS_ACTIONS = defineActions<TasksActionHost, TasksActionPayloads>({
  createList: {
    kind: CREATE_TASK_LISTS_ACTION,
    autoApprovable: true,
    delivery: "await-decision",
    claimBeforeApply: true,
    provides: p => [p.provisionalListId],
    describe: p => ({
      title: "Create Google task list",
      implementsRevert: false,
      ...buildDescription()
        .prose("Create a new Google Tasks list.")
        .inline("Title", p.title)
        .finish(),
    }),
    apply: async (p, host, ctx) => {
      const { api } = await host.openApplyApi(ctx.fence);
      try {
        const created = await api.createTaskList(p.title);
        host.provisionalIds.bind(p.provisionalListId, created.info.id);
      } catch (error) {
        classifyIrreversibleError(error, "tasklists.insert");
      }
    },
  },

  renameList: {
    kind: RENAME_TASK_LISTS_ACTION,
    autoApprovable: true,
    delivery: "await-decision",
    dependsOn: p => depsOf(p.listId),
    describe: p => ({
      title: "Rename Google task list",
      implementsRevert: false,
      ...buildDescription()
        .prose(`Rename ${displayListRef(p.listId)}.`)
        .inline("New title", p.title)
        .finish(),
    }),
    apply: async (p, host, ctx) => {
      const { api } = await host.openApplyApi(ctx.fence);
      const listId = await host.resolveConcreteListId(api, p.listId);
      try {
        await api.renameTaskList(listId, p.title);
      } catch (error) {
        classifyMutationError(error, "tasklists.patch");
      }
    },
  },

  deleteList: {
    kind: DELETE_TASK_LISTS_ACTION,
    // Rule 1: permanently deletes the list and all its tasks (and original Docs/Chat tasks if assigned).
    autoApprovable: false,
    delivery: "await-decision",
    dependsOn: p => depsOf(p.listId),
    describe: p => ({
      title: "Delete Google task list",
      implementsRevert: false,
      ...buildDescription()
        .prose(
          `Delete ${displayListRef(p.listId)} and all of its tasks. ` +
          "If the list contains tasks assigned from Google Docs or Google Chat Spaces, the original " +
          "tasks in those surfaces will be deleted too.",
        )
        .finish(),
    }),
    apply: async (p, host, ctx) => {
      const { api } = await host.openApplyApi(ctx.fence);
      const listId = await host.resolveConcreteListId(api, p.listId);
      let defaultId: string;
      try {
        defaultId = (await api.getDefaultTaskList()).info.id;
      } catch (error) {
        classifyMutationError(error, "tasklists.get");
      }
      if (listId === defaultId) {
        throw new ActionApplyError("The account's default Google Tasks list cannot be deleted.");
      }
      try {
        await api.deleteTaskList(listId);
      } catch (error) {
        classifyMutationError(error, "tasklists.delete");
      }
    },
  },

  createTask: {
    kind: MANAGE_TASKS_ACTION,
    autoApprovable: true,
    delivery: "await-decision",
    claimBeforeApply: true,
    provides: p => [p.provisionalTaskId],
    dependsOn: p => depsOf(p.listId, p.parentId, p.afterTaskId),
    describe: p => {
      const b = buildDescription().prose(
        p.parentId !== undefined
          ? `Create a subtask under ${codeSpan(p.parentId)} in ${displayListRef(p.listId)}.`
          : `Create a task in ${displayListRef(p.listId)}.`,
      );
      b.inline("Title", p.title);
      if (p.notes !== undefined) b.verbatim("Notes", p.notes);
      if (p.due !== undefined) b.inline("Due date", p.due);
      if (p.afterTaskId !== undefined) b.inline("After task", p.afterTaskId);
      return {
        title: p.parentId !== undefined ? "Create Google subtask" : "Create Google task",
        implementsRevert: false,
        ...b.finish(),
      };
    },
    apply: async (p, host, ctx) => {
      const { api } = await host.openApplyApi(ctx.fence);
      const listId = await host.resolveConcreteListId(api, p.listId);
      const parentId = p.parentId !== undefined
        ? host.provisionalIds.requireResolved(p.parentId, { expectedKind: "task" }) : undefined;
      const afterTaskId = p.afterTaskId !== undefined
        ? host.provisionalIds.requireResolved(p.afterTaskId, { expectedKind: "task" }) : undefined;
      try {
        const created = await api.createTask(listId, {
          title: p.title,
          ...(p.notes !== undefined ? { notes: p.notes } : {}),
          ...(p.due !== undefined ? { due: p.due } : {}),
          ...(parentId !== undefined ? { parentId } : {}),
          ...(afterTaskId !== undefined ? { afterTaskId } : {}),
        });
        host.provisionalIds.bind(p.provisionalTaskId, created.info.id);
      } catch (error) {
        classifyIrreversibleError(error, "tasks.insert");
      }
    },
  },

  updateTask: {
    kind: MANAGE_TASKS_ACTION,
    autoApprovable: true,
    delivery: "await-decision",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.listId, p.taskId),
    describe: describeUpdateTask,
    apply: (p, host, ctx) => applyUpdateTask(p, host, ctx.fence, true),
  },

  updateTaskManual: {
    kind: MANAGE_TASKS_ACTION,
    // Rule 1 (clears notes) or Rule 2 (edits a task assigned from Docs/Chat).
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.listId, p.taskId),
    describe: describeUpdateTask,
    apply: (p, host, ctx) => applyUpdateTask(p, host, ctx.fence, false),
  },
  moveTask: {
    kind: MANAGE_TASKS_ACTION,
    autoApprovable: true,
    delivery: "await-decision",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.sourceListId, p.destinationListId, p.taskId, p.parentId, p.afterTaskId),
    describe: describeMoveTask,
    apply: (p, host, ctx) =>
      applyMoveTask(p, host, ctx.fence, true, p.sourceListId !== p.destinationListId),
  },

  moveTaskManual: {
    kind: MANAGE_TASKS_ACTION,
    // Rule 2: moves a task assigned from Docs/Chat whose external side effects are unverified.
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.sourceListId, p.destinationListId, p.taskId, p.parentId, p.afterTaskId),
    describe: describeMoveTask,
    apply: (p, host, ctx) =>
      applyMoveTask(p, host, ctx.fence, false, p.sourceListId !== p.destinationListId),
  },

  deleteTask: {
    kind: DELETE_TASKS_ACTION,
    // Rule 1: deletes the task and its subtasks (plus Rule 2 when assigned from Docs/Chat).
    autoApprovable: false,
    delivery: "await-decision",
    dependsOn: p => depsOf(p.listId, p.taskId),
    describe: p => ({
      title: "Delete Google task",
      implementsRevert: false,
      ...buildDescription()
        .prose(
          `Delete task ${codeSpan(p.taskId)} (and any subtasks) from ${displayListRef(p.listId)}. ` +
          "If it was assigned from Google Docs or Google Chat Spaces, the original task in that surface is also deleted.",
        )
        .finish(),
    }),
    apply: async (p, host, ctx) => {
      const { api } = await host.openApplyApi(ctx.fence);
      const listId = await host.resolveConcreteListId(api, p.listId);
      const taskId = host.provisionalIds.requireResolved(p.taskId, { expectedKind: "task" });
      try {
        await api.deleteTask(listId, taskId);
      } catch (error) {
        classifyMutationError(error, "tasks.delete");
      }
    },
  },

  clearCompleted: {
    kind: CLEAR_COMPLETED_ACTION,
    // Rule 2: list-wide bulk clear acts on whatever is completed when it runs and cannot fence
    // newly completed assigned tasks with per-task ETags. Claimed before dispatch so a lost
    // response never replays against later completions.
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.listId),
    describe: p => ({
      title: "Clear completed Google tasks",
      implementsRevert: false,
      ...buildDescription()
        .prose(
          `Hide all completed tasks in ${displayListRef(p.listId)} as of when this action runs ` +
          "(including any assigned tasks completed before approval).",
        )
        .finish(),
    }),
    apply: async (p, host, ctx) => {
      const { api } = await host.openApplyApi(ctx.fence);
      const listId = await host.resolveConcreteListId(api, p.listId);
      try {
        await api.clearCompleted(listId);
      } catch (error) {
        classifyIrreversibleError(error, "tasks.clear");
      }
    },
  },
}, {
  fence: "authority",
  isResolvedReference: (host, ref) => host.provisionalIds.isResolved(ref),
  vendorId: "google",
});

// -- Session context & capability implementations ---------------------------

type TasksSessionContext = {
  readonly approvalQueue: SharedApprovalQueue;
  readonly accountSubject: string;
  readonly openReadApi: () => Promise<FencedTasksApi>;
  readonly actions: BoundActionSet<TasksActionPayloads>;
  readonly provisionalIds: ProvisionalIds<string>;
  readonly resolveConcreteListId: (api: GoogleTasksApi, id: string) => Promise<string>;
  readonly authorizeRead: (description: TasksReadObservation) => Promise<void>;
};

function projectTaskDraft(draft: GoogleTaskDraft): {
  title: string;
  notes?: string;
  due?: string;
  afterTaskId?: string;
} {
  const title = validateTitle(draft.title, "Task title");
  const notes = draft.notes !== undefined ? validateNotes(draft.notes) : undefined;
  const due = draft.due !== undefined ? validateCalendarDate(draft.due, "due") : undefined;
  const afterTaskId = draft.afterTaskId !== undefined ? validateTaskId(draft.afterTaskId) : undefined;
  return {
    title,
    ...(notes !== undefined ? { notes } : {}),
    ...(due !== undefined ? { due } : {}),
    ...(afterTaskId !== undefined ? { afterTaskId } : {}),
  };
}

function projectTaskPatch(patch: GoogleTaskPatch): {
  title?: string;
  notes?: string | null;
  due?: string | null;
  status?: GoogleTaskStatus;
} {
  const out: {
    title?: string;
    notes?: string | null;
    due?: string | null;
    status?: GoogleTaskStatus;
  } = {};
  if (patch.title !== undefined) out.title = validateTitle(patch.title, "Task title");
  if (patch.notes !== undefined) out.notes = patch.notes === null ? null : validateNotes(patch.notes);
  if (patch.due !== undefined) out.due = patch.due === null ? null : validateCalendarDate(patch.due, "due");
  if (patch.status !== undefined) {
    if (patch.status !== "needsAction" && patch.status !== "completed") {
      throw new Error('status must be "needsAction" or "completed".');
    }
    out.status = patch.status;
  }
  if (Object.keys(out).length === 0) {
    throw new Error("patch must specify at least one field to update.");
  }
  return out;
}

function projectTaskPosition(
  position: GoogleTaskPosition | undefined,
  requireTarget: boolean,
): { parentId?: string | null; afterTaskId?: string | null } {
  if (position === undefined) {
    if (requireTarget) throw new Error("move() requires at least one of parentId or afterTaskId.");
    return {};
  }
  const hasParent = position.parentId !== undefined;
  const hasAfter = position.afterTaskId !== undefined;
  if (requireTarget && !hasParent && !hasAfter) {
    throw new Error("move() requires at least one of parentId or afterTaskId.");
  }
  const parentId = position.parentId === undefined
    ? undefined
    : position.parentId === null ? null : validateTaskId(position.parentId);
  const afterTaskId = position.afterTaskId === undefined
    ? undefined
    : position.afterTaskId === null ? null : validateTaskId(position.afterTaskId);
  return {
    ...(parentId !== undefined ? { parentId } : {}),
    ...(afterTaskId !== undefined ? { afterTaskId } : {}),
  };
}

/**
 * Checks whether an existing concrete task is assigned from Docs/Chat so Rule 2 can keep the
 * action out of auto-approval. Always authorizes a `tasks/user/<sub>` observation first so no
 * unverified observer or workpiece can learn assignment status from the resulting verdict.
 */
async function inspectTaskAssignedForVerdict(
  ctx: TasksSessionContext,
  listId: string,
  taskId: string,
): Promise<{ credentialsId: string; isAssigned: boolean }> {
  const { api, credentialsId, assertCurrent } = await ctx.openReadApi();
  if (!ctx.provisionalIds.isResolved(listId) || !ctx.provisionalIds.isResolved(taskId)) {
    return { credentialsId, isAssigned: false };
  }
  const concreteTaskId = ctx.provisionalIds.requireResolved(taskId, { expectedKind: "task" });
  await ctx.authorizeRead({
    title: "Inspect Google task before editing",
    description: "Read a Google task to verify whether it is assigned from Docs or Chat before editing.",
    subresources: [tasksUserSubresource(ctx.accountSubject)],
  });
  await assertCurrent();
  const concreteListId = await ctx.resolveConcreteListId(api, listId);
  try {
    const live = await api.getTask(concreteListId, concreteTaskId);
    await assertCurrent();
    if (live.deleted) {
      throw new Error("The target task has already been deleted.");
    }
    return { credentialsId, isAssigned: live.info.assignment !== undefined };
  } catch (error) {
    if (error instanceof TasksApiError && error.isNotFound) {
      throw new Error("The target task does not exist in this list.", { cause: error });
    }
    throw error;
  }
}

@validateRpc()
class GoogleTaskImpl extends ApprovalQueueRpcTarget implements GoogleTask {
  #ctx: TasksSessionContext;
  #listId: string;
  #taskId: string;

  constructor(ctx: TasksSessionContext, listId: string, taskId: string) {
    super(ctx.approvalQueue);
    this.#ctx = ctx;
    this.#listId = listId;
    this.#taskId = taskId;
  }

  async getMetadata(): Promise<GoogleTaskInfo> {
    const { api, assertCurrent } = await this.#ctx.openReadApi();
    const listId = await this.#ctx.resolveConcreteListId(api, this.#listId);
    const taskId = this.#ctx.provisionalIds.requireResolved(this.#taskId, { expectedKind: "task" });
    const live = await api.getTask(listId, taskId);
    await assertCurrent();
    if (live.deleted) {
      throw new Error("This Google task has been deleted.");
    }
    await this.#ctx.authorizeRead({
      title: "Read Google task",
      description: "Read metadata for a Google task.",
      subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
    });
    await assertCurrent();
    return live.info;
  }

  async update(patch: GoogleTaskPatch): Promise<void> {
    const projected = projectTaskPatch(patch);
    // Clearing notes (`null` or `""`) is statically non-auto-approvable (Rule 1) without peeking
    // at live notes.
    const clearsNotes = projected.notes === null || projected.notes === "";
    let credentialsId: string;
    let isAssigned = false;
    if (clearsNotes) {
      ({ credentialsId } = await this.#ctx.openReadApi());
    } else {
      ({ credentialsId, isAssigned } = await inspectTaskAssignedForVerdict(
        this.#ctx, this.#listId, this.#taskId,
      ));
    }
    const payload: UpdateTaskPayload = {
      listId: this.#listId,
      taskId: this.#taskId,
      ...projected,
    };
    const manual = clearsNotes || isAssigned;
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      manual ? "updateTaskManual" : "updateTask",
      payload,
      { fence: { generation: credentialsId } },
    );
  }

  async complete(): Promise<void> {
    const { credentialsId, isAssigned } = await inspectTaskAssignedForVerdict(
      this.#ctx, this.#listId, this.#taskId,
    );
    const payload: UpdateTaskPayload = {
      listId: this.#listId,
      taskId: this.#taskId,
      status: "completed",
    };
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      isAssigned ? "updateTaskManual" : "updateTask",
      payload,
      { fence: { generation: credentialsId } },
    );
  }

  async reopen(): Promise<void> {
    const { credentialsId, isAssigned } = await inspectTaskAssignedForVerdict(
      this.#ctx, this.#listId, this.#taskId,
    );
    const payload: UpdateTaskPayload = {
      listId: this.#listId,
      taskId: this.#taskId,
      status: "needsAction",
      reopen: true,
    };
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      isAssigned ? "updateTaskManual" : "updateTask",
      payload,
      { fence: { generation: credentialsId } },
    );
  }

  async move(position: GoogleTaskPosition): Promise<void> {
    const projected = projectTaskPosition(position, true);
    const { credentialsId, isAssigned } = await inspectTaskAssignedForVerdict(
      this.#ctx, this.#listId, this.#taskId,
    );
    const payload: MoveTaskPayload = {
      sourceListId: this.#listId,
      destinationListId: this.#listId,
      taskId: this.#taskId,
      ...(projected.parentId !== undefined ? { parentId: projected.parentId } : {}),
      ...(projected.afterTaskId !== undefined ? { afterTaskId: projected.afterTaskId } : {}),
    };
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      isAssigned ? "moveTaskManual" : "moveTask",
      payload,
      { fence: { generation: credentialsId } },
    );
  }

  async createSubtask(draft: GoogleTaskDraft): Promise<GoogleTask> {
    const projected = projectTaskDraft(draft);
    const { credentialsId } = await this.#ctx.openReadApi();
    const provisionalTaskId = this.#ctx.provisionalIds.allocate(
      seq => `${PROVISIONAL_PREFIX}task:${seq}`, { kind: "task" },
    );
    const payload: CreateTaskPayload = {
      listId: this.#listId,
      provisionalTaskId,
      parentId: this.#taskId,
      ...projected,
    };
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      "createTask",
      payload,
      { fence: { generation: credentialsId } },
    );
    return new GoogleTaskImpl(this.#ctx, this.#listId, provisionalTaskId);
  }

  async delete(): Promise<void> {
    const { credentialsId } = await this.#ctx.openReadApi();
    const payload: DeleteTaskPayload = {
      listId: this.#listId,
      taskId: this.#taskId,
    };
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      "deleteTask",
      payload,
      { fence: { generation: credentialsId } },
    );
  }
}

@validateRpc()
class GoogleTaskListImpl extends ApprovalQueueRpcTarget implements GoogleTaskList {
  #ctx: TasksSessionContext;
  #listId: string;

  constructor(ctx: TasksSessionContext, listId: string) {
    super(ctx.approvalQueue);
    this.#ctx = ctx;
    this.#listId = listId;
  }

  async getMetadata(): Promise<GoogleTaskListInfo> {
    const { api, assertCurrent } = await this.#ctx.openReadApi();
    const live = this.#listId === "@default"
      ? await api.getDefaultTaskList()
      : await api.getTaskList(await this.#ctx.resolveConcreteListId(api, this.#listId));
    await assertCurrent();
    await this.#ctx.authorizeRead({
      title: "Read Google task list metadata",
      description: "Read metadata for a Google task list.",
      subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
    });
    await assertCurrent();
    return live.info;
  }

  async rename(title: string): Promise<void> {
    const validTitle = validateTitle(title, "Task list title");
    const { credentialsId } = await this.#ctx.openReadApi();
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      "renameList",
      { listId: this.#listId, title: validTitle },
      { fence: { generation: credentialsId } },
    );
  }

  async listTasks(options?: GoogleListTasksOptions): Promise<Cursor<GoogleTaskInfo>> {
    const normalized = normalizeListTasksOptions(options);
    // Validate live credential snapshot at cursor creation as well as on every page fetch.
    await this.#ctx.openReadApi();
    let assertFetchedCurrent: (() => Promise<void>) | undefined;
    const pager = new CursorPager<LiveGoogleTask, GoogleTaskInfo>({
      provider: "Google Tasks",
      fetchPage: async pageToken => {
        try {
          if (assertFetchedCurrent) await assertFetchedCurrent();
          const { api, assertCurrent } = await this.#ctx.openReadApi();
          const concreteListId = await this.#ctx.resolveConcreteListId(api, this.#listId);
          const page = await api.listTasks(concreteListId, { ...normalized, pageToken });
          await assertCurrent();
          assertFetchedCurrent ??= assertCurrent;
          return page;
        } catch (error) {
          assertFetchedCurrent = undefined;
          throw error;
        }
      },
      buildEntries: async items => items
        .filter(item => !item.deleted && taskMatchesListOptions(item.info, normalized))
        .map(item => item.info),
      authorize: async () => {
        const check = assertFetchedCurrent;
        assertFetchedCurrent = undefined;
        await this.#ctx.authorizeRead({
          title: "List Google tasks",
          description: "List tasks in a Google task list.",
          subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
        });
        await check?.();
      },
    });
    return new RpcCursor(pager, this.#ctx.approvalQueue);
  }

  async getTask(taskId: string): Promise<GoogleTask> {
    const validTaskId = validateTaskId(taskId);
    const { api, assertCurrent } = await this.#ctx.openReadApi();
    if (this.#ctx.provisionalIds.isResolved(this.#listId) && this.#ctx.provisionalIds.isResolved(validTaskId)) {
      const concreteListId = await this.#ctx.resolveConcreteListId(api, this.#listId);
      const concreteTaskId = this.#ctx.provisionalIds.requireResolved(validTaskId, { expectedKind: "task" });
      const live = await api.getTask(concreteListId, concreteTaskId);
      await assertCurrent();
      if (live.deleted) {
        throw new Error("This Google task has been deleted.");
      }
      await this.#ctx.authorizeRead({
        title: "Open Google task",
        description: "Open a Google task in a task list.",
        subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
      });
      await assertCurrent();
    }
    return new GoogleTaskImpl(this.#ctx, this.#listId, validTaskId);
  }

  async createTask(draft: GoogleTaskDraft): Promise<GoogleTask> {
    const projected = projectTaskDraft(draft);
    const { credentialsId } = await this.#ctx.openReadApi();
    const provisionalTaskId = this.#ctx.provisionalIds.allocate(
      seq => `${PROVISIONAL_PREFIX}task:${seq}`, { kind: "task" },
    );
    const payload: CreateTaskPayload = {
      listId: this.#listId,
      provisionalTaskId,
      ...projected,
    };
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      "createTask",
      payload,
      { fence: { generation: credentialsId } },
    );
    return new GoogleTaskImpl(this.#ctx, this.#listId, provisionalTaskId);
  }

  async clearCompleted(): Promise<void> {
    const { credentialsId } = await this.#ctx.openReadApi();
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      "clearCompleted",
      { listId: this.#listId },
      { fence: { generation: credentialsId } },
    );
  }
}

@validateRpc()
class GoogleTasksSessionImpl extends ApprovalQueueRpcTarget implements GoogleTasksSession {
  #ctx: TasksSessionContext;

  constructor(ctx: TasksSessionContext) {
    super(ctx.approvalQueue);
    this.#ctx = ctx;
  }

  async listLists(): Promise<Cursor<GoogleTaskListInfo>> {
    await this.#ctx.openReadApi();
    let assertFetchedCurrent: (() => Promise<void>) | undefined;
    const pager = new CursorPager<{ info: GoogleTaskListInfo }, GoogleTaskListInfo>({
      provider: "Google Tasks",
      fetchPage: async pageToken => {
        try {
          if (assertFetchedCurrent) await assertFetchedCurrent();
          const { api, assertCurrent } = await this.#ctx.openReadApi();
          const page = await api.listTaskLists({ pageToken });
          await assertCurrent();
          assertFetchedCurrent ??= assertCurrent;
          return page;
        } catch (error) {
          assertFetchedCurrent = undefined;
          throw error;
        }
      },
      buildEntries: async items => items.map(item => item.info),
      authorize: async () => {
        const check = assertFetchedCurrent;
        assertFetchedCurrent = undefined;
        await this.#ctx.authorizeRead({
          title: "List Google task lists",
          description: "List Google task lists in the connected account.",
          subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
        });
        await check?.();
      },
    });
    return new RpcCursor(pager, this.#ctx.approvalQueue);
  }

  async getDefaultList(): Promise<GoogleTaskList> {
    // Keep "@default" symbolic until a read or apply runs so subsequent action previews show
    // "the default list" rather than leaking the account's resolved default list ID.
    await this.#ctx.openReadApi();
    return new GoogleTaskListImpl(this.#ctx, "@default");
  }

  async getList(listId: string): Promise<GoogleTaskList> {
    const validId = validateTaskListId(listId);
    const { api, assertCurrent } = await this.#ctx.openReadApi();
    if (this.#ctx.provisionalIds.isResolved(validId)) {
      const concreteListId = this.#ctx.provisionalIds.requireResolved(validId, { expectedKind: "list" });
      await api.getTaskList(concreteListId);
      await assertCurrent();
      await this.#ctx.authorizeRead({
        title: "Open Google task list",
        description: "Open a Google task list.",
        subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
      });
      await assertCurrent();
    }
    return new GoogleTaskListImpl(this.#ctx, validId);
  }

  async createList(title: string): Promise<GoogleTaskList> {
    const validTitle = validateTitle(title, "Task list title");
    const { credentialsId } = await this.#ctx.openReadApi();
    const provisionalListId = this.#ctx.provisionalIds.allocate(
      seq => `${PROVISIONAL_PREFIX}list:${seq}`, { kind: "list" },
    );
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      "createList",
      { provisionalListId, title: validTitle },
      { fence: { generation: credentialsId } },
    );
    return new GoogleTaskListImpl(this.#ctx, provisionalListId);
  }

  async deleteList(listId: string): Promise<void> {
    const validId = validateTaskListId(listId);
    const { credentialsId } = await this.#ctx.openReadApi();
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      "deleteList",
      { listId: validId },
      { fence: { generation: credentialsId } },
    );
  }

  async moveTask(
    sourceListId: string,
    taskId: string,
    destinationListId: string,
    position?: GoogleTaskPosition,
  ): Promise<GoogleTask> {
    const validSource = validateTaskListId(sourceListId);
    const validDest = validateTaskListId(destinationListId);
    const resolvedSource = this.#ctx.provisionalIds.resolve(validSource);
    const resolvedDest = this.#ctx.provisionalIds.resolve(validDest);
    if (validSource === validDest || resolvedSource === resolvedDest) {
      throw new Error(
        "moveTask() moves a task between different lists; use GoogleTask.move() to reorder or reparent within the same list.",
      );
    }
    const validTaskId = validateTaskId(taskId);
    const projected = projectTaskPosition(position, false);
    const { credentialsId, isAssigned } = await inspectTaskAssignedForVerdict(
      this.#ctx, validSource, validTaskId,
    );
    const payload: MoveTaskPayload = {
      sourceListId: validSource,
      destinationListId: validDest,
      taskId: validTaskId,
      parentId: projected.parentId ?? null,
      ...(projected.afterTaskId !== undefined ? { afterTaskId: projected.afterTaskId } : {}),
    };
    await this.#ctx.actions.submit(
      this.#ctx.approvalQueue,
      isAssigned ? "moveTaskManual" : "moveTask",
      payload,
      { fence: { generation: credentialsId } },
    );
    return new GoogleTaskImpl(this.#ctx, validDest, validTaskId);
  }
}

// -- Gatekeeper Durable Object ----------------------------------------------

export type GoogleTasksGatekeeperImplProps = {
  userObjectId: string;
  /**
   * Stable Google OIDC `sub` pinned when the binding is minted in
   * `GatekeeperUserImpl.getGatekeeperClassFor()`, so a reconnect between binding creation and first
   * read can never retarget this binding to a different Google account.
   */
  accountSubject: string;
  /** Present for a single-list binding (`task-list`); absent for an account-wide binding (`tasks-account`). */
  listId?: string;
};

@validateRpc()
export class GoogleTasksGatekeeperImpl
    extends DurableObject<Env, GoogleTasksGatekeeperImplProps>
    implements Gatekeeper<GoogleTasksSession | GoogleTaskList> {
  #journal = new ActionJournal<TaggedAction<TasksActionPayloads>>(
    this.ctx.storage.kv, { namespace: "tasks" },
  );
  #provisionalIds = new ProvisionalIds<string>(this.ctx.storage.kv, {
    namespace: "tasks",
    isProvisional: isProvisionalId,
  });
  #verifiedSession: { credentialsId: string; token: string } | undefined;

  #account() {
    return this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId),
    );
  }

  #requiredUrlPattern(): string {
    return this.#boundListId() !== undefined
      ? GOOGLE_TASK_LIST_RESOURCE.urlPattern
      : GOOGLE_TASKS_RESOURCE.urlPattern;
  }

  async #getSnapshot(opts?: AccessTokenRequest): Promise<{
    token: GoogleAccessToken;
    credentialsId: string;
  }> {
    const account = this.#account();
    const requiredPattern = this.#requiredUrlPattern();
    let snapshot = await account.getGrantedCredentialSnapshot([requiredPattern], opts);
    if (
      this.#verifiedSession?.credentialsId !== snapshot.credentialsId ||
      this.#verifiedSession?.token !== snapshot.token.token
    ) {
      const profile = await getGoogleAccountProfile(async retry => {
        if (retry) {
          const next = await account.getGrantedCredentialSnapshot([requiredPattern], retry);
          if (next.credentialsId !== snapshot.credentialsId) {
            throw new Error("Google account credentials changed while verifying binding.");
          }
          snapshot = next;
        }
        return snapshot.token.token;
      });
      if (profile.sub !== this.ctx.props.accountSubject) {
        throw new Error(
          "This Google Tasks binding belongs to a different Google account. Reconnect the original account.",
        );
      }
      if ((await account.getCredentialsId()) !== snapshot.credentialsId) {
        throw new Error("Google account credentials changed while verifying binding.");
      }
      this.#verifiedSession = {
        credentialsId: snapshot.credentialsId,
        token: snapshot.token.token,
      };
    }
    return snapshot;
  }

  async #openFencedApi(expectedGeneration?: string, asApplyError = false): Promise<FencedTasksApi> {
    const initial = await this.#getSnapshot();
    const credentialsId = initial.credentialsId;
    if (expectedGeneration !== undefined && credentialsId !== expectedGeneration) {
      const message = "This action was approved under a connection that has since been replaced. Reject it and submit it again.";
      throw asApplyError ? new ActionApplyError(message) : new Error(message);
    }
    const assertCurrent = async () => {
      const live = await this.#getSnapshot();
      if (live.credentialsId !== credentialsId) {
        const message = "Google account credentials changed during this operation.";
        throw asApplyError ? new ActionApplyError(message) : new Error(message);
      }
    };
    const api = new GoogleTasksApi(async opts => {
      const snap = await this.#getSnapshot(opts);
      if (snap.credentialsId !== credentialsId) {
        const message = "Google account credentials changed during this operation.";
        throw asApplyError ? new ActionApplyError(message) : new Error(message);
      }
      return snap.token.token;
    });
    return { api, credentialsId, assertCurrent };
  }

  #actions = TASKS_ACTIONS.bind(this.#journal, {
    openApplyApi: fence => this.#openFencedApi(fence?.generation, true),
    provisionalIds: this.#provisionalIds,
    resolveConcreteListId: (api, id) => this.#resolveConcreteListId(api, id),
  });

  async #resolveConcreteListId(api: GoogleTasksApi, id: string): Promise<string> {
    if (id === "@default") {
      return (await api.getDefaultTaskList()).info.id;
    }
    return this.#provisionalIds.requireResolved(id, { expectedKind: "list" });
  }

  #boundListId(): string | undefined {
    const raw = this.ctx.props.listId;
    return raw !== undefined ? validateTaskListId(raw) : undefined;
  }

  async describe(): Promise<ResourceDescription> {
    // Generic metadata only - never fetches live list titles before an authorized observation.
    const boundListId = this.#boundListId();
    if (boundListId !== undefined) {
      return {
        url: `https://tasks.google.com/#list/${encodeURIComponent(boundListId)}`,
        title: "Google Task List",
        snippet: "Read and manage tasks in the selected Google Tasks list.",
        suggestedBindingName: "GOOGLE_TASK_LIST",
        tsType: "GoogleTaskList",
      };
    }
    return {
      url: "https://tasks.google.com/#",
      title: "Google Tasks",
      snippet: "Read and manage all Google Tasks lists and tasks.",
      suggestedBindingName: "GOOGLE_TASKS",
      tsType: "GoogleTasksSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return this.#boundListId() !== undefined
      ? getGoogleTaskListTypesCode()
      : getGoogleTasksTypesCode();
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#boundListId() !== undefined
      ? LIST_AUTO_APPROVABLE_ACTIONS
      : ACCOUNT_AUTO_APPROVABLE_ACTIONS;
  }

  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>,
  ): Promise<GoogleTasksSession | GoogleTaskList> {
    const shared = new SharedApprovalQueue(approvalQueue.dup());
    const ctx: TasksSessionContext = {
      approvalQueue: shared,
      accountSubject: this.ctx.props.accountSubject,
      openReadApi: () => this.#openFencedApi(),
      actions: this.#actions,
      provisionalIds: this.#provisionalIds,
      resolveConcreteListId: (api, id) => this.#resolveConcreteListId(api, id),
      authorizeRead: description => shared.authorizeObservation(description),
    };
    const boundListId = this.#boundListId();
    return boundListId !== undefined
      ? new GoogleTaskListImpl(ctx, boundListId)
      : new GoogleTasksSessionImpl(ctx);
  }

  async applyAction(action: number, gitCache?: RpcStub<GitCache>): Promise<void> {
    const { credentialsId } = await this.#getSnapshot();
    await this.#actions.apply(action, { gitCache, generation: credentialsId });
  }

  async rejectAction(action: number): Promise<void> {
    await this.#actions.reject(action);
  }

  async revertAction(_action: number): Promise<void> {
    throw new Error("Google Tasks actions do not support revert.");
  }

  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    for (const subresource of subresources) parseTasksSubresource(subresource);
    return verifyGoogleSubresourceAccess(observers, subresources);
  }

  /** New gatekeeper under the explicit-subresources contract: no legacy observer history. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /** Compatibility-only no-op under the new-gatekeeper observer contract. */
  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  /** Compatibility-only no-op under the new-gatekeeper observer contract. */
  async removeObserver(_id: string): Promise<void> {}
}
