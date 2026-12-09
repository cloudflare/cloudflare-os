// Google Tasks gatekeeper Durable Object, session capabilities, observer model, and approval-gated actions.

import { DurableObject, RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type {
  ActionKind, ApplyActionsResult, ApprovalQueue, BranchView, Gatekeeper, GatekeeperUserVerifier,
  GitCache, ObservationDescription, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  ActionApplyError, ActionJournal, ActionOutcomeUnknownError, defineActions,
  type ActionFence, type ActionRejection, type ActionSession, type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import { buildDescription, codeSpan } from "@gadgets/gatekeeper-kit/action-description";
import { TokenCursor } from "@gadgets/gatekeeper-kit/cursors";
import { ProvisionalIds, type SimulationView } from "@gadgets/gatekeeper-kit/simulation";
import { simulatedList } from "@gadgets/gatekeeper-kit/simulation-store";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type { AccessTokenRequest } from "./auth-retry";
import { getGoogleAccountProfile, type GoogleAccessToken } from "./google-api";
import { verifyGoogleSubresourceAccess } from "./google-verifier-types";
import { GOOGLE_TASK_LIST_RESOURCE, GOOGLE_TASKS_RESOURCE } from "./resources";
import { ApprovalQueueRpcTarget, SharedApprovalQueue } from "./shared-approval-queue";
import {
  DEFAULT_TASK_LISTS_PAGE_SIZE, DEFAULT_TASKS_PAGE_SIZE, GoogleTasksApi, TasksApiError,
  TasksTokenAcquisitionError, normalizeListTasksOptions, taskMatchesListOptions,
  validateCalendarDate, validateNotes, validateTaskId, validateTaskListId, validateTitle,
  type LiveGoogleTask,
} from "./tasks-api";
import {
  canonicalListId, collectInListEditedConcreteTasks,
  createListSimulationStore, createListSimulationView, createTaskSimulationStore,
  createTaskSimulationView, foldTask, foldTaskList,
  hasPendingClearCompleted, isListPendingDeleted, pendingCreatedListIds, pendingCreatedTaskIds,
  pendingReferencesDefaultList, tasksMovedOutFrom, type CreateTaskPayload, type DeleteTaskPayload,
  type MoveTaskPayload, type PendingTasksRecord, type TasksActionPayloads,
  type UpdateTaskPayload,
} from "./tasks-simulation";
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
  CLEAR_COMPLETED_ACTION,
];

const LIST_AUTO_APPROVABLE_ACTIONS: ActionKind[] = [
  RENAME_TASK_LISTS_ACTION,
  MANAGE_TASKS_ACTION,
  CLEAR_COMPLETED_ACTION,
];

const PROVISIONAL_PREFIX = "pending:";

function isProvisionalId(id: string): boolean {
  return id.startsWith(PROVISIONAL_PREFIX);
}

function compareSimulatedTaskLists(a: GoogleTaskListInfo, b: GoogleTaskListInfo): number {
  return (isProvisionalId(a.id) ? 1 : 0) - (isProvisionalId(b.id) ? 1 : 0) || a.id.localeCompare(b.id);
}

function displayListRef(listId: string): string {
  return listId === "@default" ? "the default list" : `list ${codeSpan(listId)}`;
}

type FencedTasksApi = {
  readonly api: GoogleTasksApi;
  readonly credentialsId: string;
  assertCurrent(): Promise<void>;
};

type TasksActionHost = {
  openApplyApi(fence?: ActionFence): Promise<FencedTasksApi>;
  readonly provisionalIds: ProvisionalIds<string>;
  bindProvisionalId(provisional: string, real: string): void;
  resolveConcreteListId(api: GoogleTasksApi, id: string, credentialsId: string): Promise<string>;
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
 * Strips raw OAuth response bodies / `error_description` prose from unexpected token-refresh
 * failures thrown by `getAccessToken()` so logs and approval errors never record provider body
 * text, while keeping the failure retryable.
 */
const KNOWN_OAUTH_ERROR_CODES = new Set([
  "access_denied",
  "internal_failure",
  "invalid_client",
  "invalid_grant",
  "invalid_request",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_grant_type",
]);

export function sanitizeTokenRefreshError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  // `response.json()` on a malformed error body throws SyntaxError quoting body text.
  if (error instanceof SyntaxError) {
    return new Error("Failed to refresh Google access token.");
  }
  if (error.message.startsWith("A Google Workspace admin has restricted access this connection needs (")) {
    return new Error(
      "A Google Workspace admin has restricted access this connection needs (admin_policy_enforced). " +
      "Ask your administrator to allow it - re-authenticating will not help.",
    );
  }
  const prefix = "Failed to refresh access token: ";
  if (!error.message.startsWith(prefix)) return error;
  const rest = error.message.slice(prefix.length);
  const statusMatch = /^(\d{3})\b/.exec(rest);
  if (statusMatch) {
    return new Error(`Failed to refresh Google access token [http=${statusMatch[1]}].`);
  }
  const codeMatch = /^([a-z_]+)(?:\s|$)/.exec(rest);
  if (codeMatch && KNOWN_OAUTH_ERROR_CODES.has(codeMatch[1]!)) {
    return new Error(`Failed to refresh Google access token (${codeMatch[1]}).`);
  }
  return new Error("Failed to refresh Google access token.");
}

function assertListExistsInPending(
  listId: string,
  pending: readonly PendingTasksRecord[],
  provisionalIds: ProvisionalIds<string>,
  fallbackNow: Date,
): void {
  if (
    isListPendingDeleted(listId, pending, provisionalIds, undefined) ||
    (!provisionalIds.isResolved(listId) &&
      !foldTaskList(listId, undefined, pending, provisionalIds, undefined, fallbackNow))
  ) {
    throw new Error("This Google task list has been deleted.");
  }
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
  // Token acquisition/refresh failures occur before any provider write can take effect (or after
  // an explicit 401/403 rejection), so rethrow the underlying error to keep the action retryable.
  if (error instanceof TasksTokenAcquisitionError) {
    throw error.cause;
  }
  if (error instanceof TasksApiError) {
    // Limited, not refused: it never applied, so it stays pending and is tried again.
    if (error.isRateLimited) throw error;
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
  if (error instanceof TasksTokenAcquisitionError) {
    throw error.cause;
  }
  if (error instanceof TasksApiError) {
    if (error.isRateLimited) throw error;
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

function describeUpdateTask(payload: UpdateTaskPayload, mayReachSharedSurface = false) {
  // Neutral preview using caller-supplied inputs only (never provider-fetched facts).
  const builder = buildDescription();
  const listRef = displayListRef(payload.listId);
  const sharedSuffix = mayReachSharedSurface
    ? " If this task is assigned from Google Docs or Google Chat Spaces, this change also updates the shared task there."
    : "";
  if (payload.reopen) {
    builder.prose(`Reopen task ${codeSpan(payload.taskId)} in ${listRef}.${sharedSuffix}`);
  } else if (
    payload.status === "completed" &&
    payload.title === undefined &&
    payload.notes === undefined &&
    payload.due === undefined
  ) {
    builder.prose(`Complete task ${codeSpan(payload.taskId)} in ${listRef}.${sharedSuffix}`);
  } else {
    builder.prose(`Update task ${codeSpan(payload.taskId)} in ${listRef}.${sharedSuffix}`);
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
  const { api, credentialsId } = await host.openApplyApi(fence);
  const listId = await host.resolveConcreteListId(api, payload.listId, credentialsId);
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

/**
 * Refuses a delete or cross-list move that would take with it a task its view queued to move out
 * first. Staged actions apply unattended, and one that fails for good is rejected and the rest go
 * on, so that move may not have applied. `stillThere` says whether the live task is inside what is
 * deleted or moved.
 */
async function refuseUnlessMovedOut(
  host: TasksActionHost,
  api: GoogleTasksApi,
  listId: string,
  movedOutTaskIds: readonly string[] | undefined,
  stillThere: (live: LiveGoogleTask) => boolean,
  where: string,
  verb: "delete" | "move",
): Promise<void> {
  for (const moved of movedOutTaskIds ?? []) {
    // Not resolved: its create never applied, so it is not on Google.
    if (!host.provisionalIds.isResolved(moved)) continue;
    const taskId = host.provisionalIds.resolve(moved);
    let live: LiveGoogleTask;
    try {
      live = await api.getTask(listId, taskId);
    } catch (error) {
      if (error instanceof TasksApiError && error.isNotFound) continue;
      classifyMutationError(error, "tasks.get");
    }
    if (!live.deleted && stillThere(live)) {
      throw new ActionApplyError(
        `Task ${codeSpan(taskId)} is still ${where}, so Google would ${verb} it too: the queued move ` +
        `that was to take it out did not apply. Move it again, then ${verb} again.`,
      );
    }
  }
}

async function applyMoveTask(
  payload: MoveTaskPayload,
  host: TasksActionHost,
  fence: ActionFence | undefined,
  enforcePersonal: boolean,
  requireDifferentLists: boolean,
): Promise<void> {
  const { api, credentialsId } = await host.openApplyApi(fence);
  const sourceListId = await host.resolveConcreteListId(api, payload.sourceListId, credentialsId);
  const destinationListId = await host.resolveConcreteListId(api, payload.destinationListId, credentialsId);
  if (requireDifferentLists && sourceListId === destinationListId) {
    throw new ActionApplyError(
      "moveTask() moves a task between different lists; use GoogleTask.move() to reorder or reparent within the same list.",
    );
  }
  const taskId = host.provisionalIds.requireResolved(payload.taskId, { expectedKind: "task" });
  if (requireDifferentLists) {
    await refuseUnlessMovedOut(
      host, api, sourceListId, payload.movedOutTaskIds, live => live.info.parentId === taskId, "a subtask of this task", "move");
  }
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
    delivery: "continue-with-simulation",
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
        host.bindProvisionalId(p.provisionalListId, created.info.id);
      } catch (error) {
        classifyIrreversibleError(error, "tasklists.insert");
      }
    },
  },

  renameList: {
    kind: RENAME_TASK_LISTS_ACTION,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    claimBeforeApply: true,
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
      const { api, credentialsId } = await host.openApplyApi(ctx.fence);
      let listId: string;
      try {
        listId = await host.resolveConcreteListId(api, p.listId, credentialsId);
      } catch (error) {
        classifyMutationError(error, "tasklists.get");
      }
      try {
        await api.renameTaskList(listId, p.title);
      } catch (error) {
        classifyIrreversibleError(error, "tasklists.patch");
      }
    },
  },

  deleteList: {
    kind: DELETE_TASK_LISTS_ACTION,
    // Rule 1: permanently deletes the list and all its tasks (and original Docs/Chat tasks if assigned).
    autoApprovable: false,
    delivery: "continue-with-simulation",
    claimBeforeApply: true,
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
      const { api, credentialsId } = await host.openApplyApi(ctx.fence);
      const listId = await host.resolveConcreteListId(api, p.listId, credentialsId);
      let defaultId: string;
      try {
        defaultId = await host.resolveConcreteListId(api, "@default", credentialsId);
      } catch (error) {
        classifyMutationError(error, "tasklists.get");
      }
      if (listId === defaultId) {
        throw new ActionApplyError("The account's default Google Tasks list cannot be deleted.");
      }
      await refuseUnlessMovedOut(host, api, listId, p.movedOutTaskIds, () => true, "in this list", "delete");
      try {
        await api.deleteTaskList(listId);
      } catch (error) {
        classifyIrreversibleError(error, "tasklists.delete");
      }
    },
  },

  createTask: {
    kind: MANAGE_TASKS_ACTION,
    autoApprovable: true,
    delivery: "continue-with-simulation",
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
      const { api, credentialsId } = await host.openApplyApi(ctx.fence);
      const listId = await host.resolveConcreteListId(api, p.listId, credentialsId);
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
        host.bindProvisionalId(p.provisionalTaskId, created.info.id);
      } catch (error) {
        classifyIrreversibleError(error, "tasks.insert");
      }
    },
  },

  updateTask: {
    kind: MANAGE_TASKS_ACTION,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.listId, p.taskId),
    describe: p => describeUpdateTask(p, false),
    apply: (p, host, ctx) => applyUpdateTask(p, host, ctx.fence, true),
  },

  updateTaskManual: {
    kind: MANAGE_TASKS_ACTION,
    // Rule 1 (clears notes) or Rule 2 (edits a task assigned from Docs/Chat).
    autoApprovable: false,
    delivery: "continue-with-simulation",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.listId, p.taskId),
    describe: p => describeUpdateTask(p, true),
    apply: (p, host, ctx) => applyUpdateTask(p, host, ctx.fence, false),
  },
  moveTask: {
    kind: MANAGE_TASKS_ACTION,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.sourceListId, p.destinationListId, p.taskId, p.parentId, p.afterTaskId),
    describe: describeMoveTask,
    apply: (p, host, ctx) => applyMoveTask(p, host, ctx.fence, true, false),
  },

  moveTaskManual: {
    kind: MANAGE_TASKS_ACTION,
    // Rule 2: moves a task assigned from Docs/Chat whose external side effects are unverified.
    autoApprovable: false,
    delivery: "continue-with-simulation",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.sourceListId, p.destinationListId, p.taskId, p.parentId, p.afterTaskId),
    describe: describeMoveTask,
    apply: (p, host, ctx) => applyMoveTask(p, host, ctx.fence, false, false),
  },

  moveTaskCrossList: {
    kind: MANAGE_TASKS_ACTION,
    autoApprovable: true,
    // Cross-list moves carry subtasks and can chain across lists; wait for provider apply rather
    // than projecting partial cross-list state.
    delivery: "await-decision",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.sourceListId, p.destinationListId, p.taskId, p.parentId, p.afterTaskId),
    describe: describeMoveTask,
    apply: (p, host, ctx) => applyMoveTask(p, host, ctx.fence, true, true),
  },

  moveTaskCrossListManual: {
    kind: MANAGE_TASKS_ACTION,
    // Rule 2: moves a task assigned from Docs/Chat whose external side effects are unverified.
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    dependsOn: p => depsOf(p.sourceListId, p.destinationListId, p.taskId, p.parentId, p.afterTaskId),
    describe: describeMoveTask,
    apply: (p, host, ctx) => applyMoveTask(p, host, ctx.fence, false, true),
  },
  deleteTask: {
    kind: DELETE_TASKS_ACTION,
    // Rule 1: deletes the task and its subtasks (plus Rule 2 when assigned from Docs/Chat).
    autoApprovable: false,
    delivery: "continue-with-simulation",
    claimBeforeApply: true,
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
      const { api, credentialsId } = await host.openApplyApi(ctx.fence);
      const listId = await host.resolveConcreteListId(api, p.listId, credentialsId);
      const taskId = host.provisionalIds.requireResolved(p.taskId, { expectedKind: "task" });
      await refuseUnlessMovedOut(
        host, api, listId, p.movedOutTaskIds, live => live.info.parentId === taskId, "a subtask of this task", "delete");
      try {
        await api.deleteTask(listId, taskId);
      } catch (error) {
        classifyIrreversibleError(error, "tasks.delete");
      }
    },
  },

  clearCompleted: {
    kind: CLEAR_COMPLETED_ACTION,
    // Not rule 1: Google hides the completed tasks rather than deleting them, and they stay
    // readable (`showHidden`). Claimed before dispatch so a lost response never replays against
    // later completions.
    autoApprovable: true,
    delivery: "continue-with-simulation",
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
      const { api, credentialsId } = await host.openApplyApi(ctx.fence);
      const listId = await host.resolveConcreteListId(api, p.listId, credentialsId);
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
  /** This session's branch handle: submissions go through it and reads overlay its pending. */
  readonly session: ActionSession<TasksActionPayloads>;
  /** The session's pending actions, in replay order, submitted under `credentialsId`'s connection. */
  readonly listPending: (credentialsId?: string) => PendingTasksRecord[];
  readonly provisionalIds: ProvisionalIds<string>;
  readonly provisionalVersion: () => number;
  readonly resolveConcreteListId: (api: GoogleTasksApi, id: string, credentialsId: string) => Promise<string>;
  readonly cacheDefaultListId: (credentialsId: string, id: string) => void;
  /**
   * The default list's ID if already resolved under `credentialsId`, with no request: a final
   * snapshot reads it, as a move queued by `@default` meanwhile resolved it.
   */
  readonly knownDefaultListId: (credentialsId: string) => string | undefined;
  readonly authorizeRead: (description: TasksReadObservation) => Promise<void>;
  /** Every move this session submitted, in order, whatever became of it (see `movesForDelete`). */
  readonly submittedMoves: { id: number; readonly action: PendingTasksRecord["action"] }[];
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

async function resolveDefaultIfNeeded(
  ctx: TasksSessionContext,
  api: GoogleTasksApi,
  credentialsId: string,
  listId: string,
  pending: readonly PendingTasksRecord[],
): Promise<string | undefined> {
  // A session's own moves count too: a delete replays them (see `movesForDelete`).
  if (listId === "@default" || pendingReferencesDefaultList(pending) ||
    pendingReferencesDefaultList(ctx.submittedMoves)) {
    return ctx.resolveConcreteListId(api, "@default", credentialsId);
  }
  return undefined;
}

/** The entries `pending` (in replay order, not ID order) replays before action `id`. */
function entriesBefore(pending: readonly PendingTasksRecord[], id: number): PendingTasksRecord[] {
  const index = pending.findIndex(entry => entry.id === id);
  return index === -1 ? [...pending] : pending.slice(0, index);
}

/**
 * Fetches a concrete Google task from `requestedListId` and folds pending in-list actions onto it.
 * Cross-list moves use `delivery: "await-decision"`, so a concrete task always resides in
 * `requestedListId` on Google.
 */
async function readConcreteTaskForList(
  ctx: TasksSessionContext,
  api: GoogleTasksApi,
  credentialsId: string,
  assertCurrent: () => Promise<void>,
  requestedListId: string,
  concreteTaskId: string,
  defaultListId: string | undefined,
  fallbackNow: Date,
  messages: { deleted: string; notInList: string },
  pendingBeforeActionId?: number,
): Promise<{ live: LiveGoogleTask; folded: GoogleTaskInfo }> {
  if (!ctx.provisionalIds.isResolved(requestedListId)) {
    throw new Error(messages.notInList);
  }
  const concreteListId = await ctx.resolveConcreteListId(api, requestedListId, credentialsId);
  let live: LiveGoogleTask;
  try {
    live = await api.getTask(concreteListId, concreteTaskId);
    await assertCurrent();
  } catch (error) {
    if (error instanceof TasksApiError && error.isNotFound) {
      throw new Error(messages.notInList, { cause: error });
    }
    throw error;
  }
  if (live.deleted) {
    throw new Error(messages.deleted);
  }
  // Re-snapshot pending actions AFTER the provider GET settles so concurrent approvals,
  // rejections, or newly queued actions (e.g. clearCompleted / deleteTask) fold consistently.
  let resolvedDefaultId = defaultListId;
  if (resolvedDefaultId === undefined && pendingReferencesDefaultList(ctx.listPending(credentialsId))) {
    resolvedDefaultId = await ctx.resolveConcreteListId(api, "@default", credentialsId);
    await assertCurrent();
  }
  const allPending = ctx.listPending(credentialsId);
  const pending = pendingBeforeActionId === undefined
    ? allPending
    : entriesBefore(allPending, pendingBeforeActionId);
  const folded = foldTask(
    concreteTaskId, live.info, pending, ctx.provisionalIds, resolvedDefaultId, fallbackNow,
  );
  if (!folded) {
    throw new Error(messages.deleted);
  }
  return { live, folded };
}

/**
 * Refuses an edit through a list handle the task is already queued to leave: once that transfer
 * lands, the edit would still target the old list and fail.
 */
function assertNotQueuedToLeaveList(
  listId: string,
  taskId: string,
  pending: readonly PendingTasksRecord[],
  ids: ProvisionalIds<string>,
  defaultListId?: string,
): void {
  const source = canonicalListId(listId, ids, defaultListId);
  const task = ids.resolve(taskId);
  const leaving = pending.some(({ action }) =>
    (action.kind === "moveTaskCrossList" || action.kind === "moveTaskCrossListManual") &&
    ids.resolve(action.payload.taskId) === task &&
    canonicalListId(action.payload.sourceListId, ids, defaultListId) === source,
  );
  if (leaving) {
    throw new Error(
      "This Google task is queued to move to another list. Wait for that move, then open the task in its new list.",
    );
  }
}

/**
 * Opens the read API for an edit that skips the task read (delete, note-clear), refusing one in a
 * list queued for deletion and applying `assertNotQueuedToLeaveList`, resolving `@default` so
 * either spelling of the list matches. Its `pending` is read after the last await, so it is what
 * an edit submitted next is queued behind.
 */
async function openForEditNotLeaving(
  ctx: TasksSessionContext,
  listId: string,
  taskId: string,
): Promise<{
  credentialsId: string;
  pending: PendingTasksRecord[];
  pendingBefore: PendingTasksRecord[];
  defaultListId: string | undefined;
}> {
  const { api, credentialsId, assertCurrent } = await ctx.openReadApi();
  const pendingBefore = ctx.listPending(credentialsId);
  const defaultListId = await resolveDefaultIfNeeded(ctx, api, credentialsId, listId, pendingBefore);
  if (defaultListId !== undefined) await assertCurrent();
  const pending = ctx.listPending(credentialsId);
  assertListExistsInPending(listId, pending, ctx.provisionalIds, new Date());
  assertNotQueuedToLeaveList(listId, taskId, pending, ctx.provisionalIds, defaultListId);
  return { credentialsId, pending, pendingBefore, defaultListId };
}

/**
 * The moves a delete, or a cross-list move taking subtasks along, counts the tasks taken out of
 * what it deletes or moves (see `tasksMovedOutFrom`):
 * the view's pending ones, as it saw them before and after its waits and, in a staged session,
 * every move it submitted. A staged move applies unattended at once, and one that fails for good
 * is rejected, so it may be gone from `pending` by the time the delete is queued. One that applied
 * costs the delete a read that finds the task gone.
 */
function movesForDelete(
  ctx: TasksSessionContext,
  before: PendingTasksRecord[],
  after: PendingTasksRecord[],
): PendingTasksRecord[] {
  if (ctx.session.view.branch !== null) {
    // A move seen before the waits and gone after was settled meanwhile, ahead of what remains.
    const still = new Set(after.map(record => record.id));
    return [...before.filter(record => !still.has(record.id)), ...after];
  }
  // Staged actions replay in the order they were submitted, which is ID order. A move of this
  // session's still awaiting its ID entered the submission lane ahead of the delete, so goes last.
  const seen = new Set<number>();
  const records: PendingTasksRecord[] = [];
  for (const record of [...ctx.submittedMoves, ...before, ...after]) {
    if (record.id !== MOVE_IN_FLIGHT && seen.has(record.id)) continue;
    seen.add(record.id);
    records.push(record);
  }
  return records.toSorted((a, b) => a.id - b.id);
}

// The ID a session's move is recorded under until its submission returns one.
const MOVE_IN_FLIGHT = Number.MAX_SAFE_INTEGER;

/**
 * Submits a move, recorded in the session's moves (see `movesForDelete`) as it enters the kit's
 * submission lane, so a delete submitted after it counts it even before its submission returns.
 */
async function submitMove(
  ctx: TasksSessionContext,
  kind: "moveTask" | "moveTaskManual" | "moveTaskCrossList" | "moveTaskCrossListManual",
  payload: MoveTaskPayload,
  credentialsId: string,
): Promise<void> {
  const record: TasksSessionContext["submittedMoves"][number] = { id: MOVE_IN_FLIGHT, action: { kind, payload } };
  ctx.submittedMoves.push(record);
  try {
    record.id = await ctx.session.submit(kind, payload, { fence: { generation: credentialsId } });
  } catch (error) {
    ctx.submittedMoves.splice(ctx.submittedMoves.indexOf(record), 1);
    throw error;
  }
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
  pendingBeforeActionId?: number,
): Promise<{ credentialsId: string; isAssigned: boolean; defaultListId?: string; folded: GoogleTaskInfo }> {
  const { api, credentialsId, assertCurrent } = await ctx.openReadApi();
  if (!ctx.provisionalIds.isResolved(taskId)) {
    // Newly created provisional tasks can never be assigned from Docs/Chat (Google Tasks API
    // cannot create assigned tasks). Resolve @default if needed, then recheck resolution in case
    // the create applied while resolving @default.
    const defaultListId = await resolveDefaultIfNeeded(
      ctx, api, credentialsId, listId, ctx.listPending(credentialsId),
    );
    if (defaultListId !== undefined) await assertCurrent();
    if (!ctx.provisionalIds.isResolved(taskId)) {
      const allPending = ctx.listPending(credentialsId);
      const pending = pendingBeforeActionId === undefined
        ? allPending
        : entriesBefore(allPending, pendingBeforeActionId);
      const targetListId = canonicalListId(listId, ctx.provisionalIds, defaultListId);
      if (isListPendingDeleted(targetListId, pending, ctx.provisionalIds, defaultListId)) {
        throw new Error("This Google task list has been deleted.");
      }
      assertNotQueuedToLeaveList(listId, taskId, pending, ctx.provisionalIds, defaultListId);
      const folded = foldTask(taskId, undefined, pending, ctx.provisionalIds, defaultListId, new Date());
      if (!folded) {
        throw new Error("The target task has already been deleted.");
      }
      if (folded.listId !== targetListId) {
        throw new Error("The target task does not exist in this list.");
      }
      return { credentialsId, isAssigned: false, defaultListId, folded };
    }
  }

  const concreteTaskId = ctx.provisionalIds.requireResolved(taskId, { expectedKind: "task" });
  await ctx.authorizeRead({
    title: "Inspect Google task before editing",
    description: "Read a Google task to verify whether it is assigned from Docs or Chat before editing.",
    subresources: [tasksUserSubresource(ctx.accountSubject)],
  });
  await assertCurrent();
  const defaultListId = await resolveDefaultIfNeeded(
    ctx, api, credentialsId, listId, ctx.listPending(credentialsId),
  );
  if (defaultListId !== undefined) await assertCurrent();
  const allPending = ctx.listPending(credentialsId);
  const pending = pendingBeforeActionId === undefined
    ? allPending
    : entriesBefore(allPending, pendingBeforeActionId);
  const targetListId = canonicalListId(listId, ctx.provisionalIds, defaultListId);
  if (isListPendingDeleted(targetListId, pending, ctx.provisionalIds, defaultListId)) {
    throw new Error("This Google task list has been deleted.");
  }
  assertNotQueuedToLeaveList(listId, taskId, pending, ctx.provisionalIds, defaultListId);
  const { live, folded } = await readConcreteTaskForList(
    ctx, api, credentialsId, assertCurrent, listId, concreteTaskId, defaultListId,
    new Date(),
    {
      deleted: "The target task has already been deleted.",
      notInList: "The target task does not exist in this list.",
    },
    pendingBeforeActionId,
  );
  return {
    credentialsId,
    isAssigned: live.info.assignment !== undefined,
    defaultListId,
    folded,
  };
}

async function inspectMoveReferenceTask(
  ctx: TasksSessionContext,
  credentialsId: string,
  destinationListId: string,
  refTaskId: string,
  knownDefaultListId: string | undefined,
): Promise<{ isAssigned: boolean; hidden: boolean; effectiveParentId: string | undefined; defaultListId: string | undefined }> {
  const pending = ctx.listPending(credentialsId);
  let defaultListId = knownDefaultListId;
  if (defaultListId === undefined && (destinationListId === "@default" || pendingReferencesDefaultList(pending))) {
    const { api, credentialsId: apiCreds, assertCurrent } = await ctx.openReadApi();
    if (apiCreds !== credentialsId) {
      throw new Error("Google account credentials changed during this operation.");
    }
    defaultListId = await ctx.resolveConcreteListId(api, "@default", credentialsId);
    await assertCurrent();
  }
  const resolvedRef = ctx.provisionalIds.resolve(refTaskId);
  let firstCrossListSource: string | undefined;
  let firstCrossListId: number | undefined;
  let projectedListId: string | undefined;
  let projectedParentId: string | undefined;
  let deletedAfterCrossList = false;
  const postTransferEvents: Array<
    | { kind: "status"; status: GoogleTaskStatus }
    | { kind: "clearCompleted" }
  > = [];
  // Session pending is in replay order (staged actions first, then the branch's), not ID order.
  for (const entry of pending) {
    const a = entry.action;
    if (
      (a.kind === "moveTaskCrossList" || a.kind === "moveTaskCrossListManual") &&
      ctx.provisionalIds.resolve(a.payload.taskId) === resolvedRef
    ) {
      if (firstCrossListSource === undefined) {
        firstCrossListSource = a.payload.sourceListId;
        firstCrossListId = entry.id;
      }
      projectedListId = canonicalListId(a.payload.destinationListId, ctx.provisionalIds, defaultListId);
      projectedParentId = typeof a.payload.parentId === "string" ? a.payload.parentId : undefined;
      deletedAfterCrossList = false;
    } else if (projectedListId !== undefined) {
      if (
        (a.kind === "moveTask" || a.kind === "moveTaskManual") &&
        ctx.provisionalIds.resolve(a.payload.taskId) === resolvedRef &&
        canonicalListId(a.payload.sourceListId, ctx.provisionalIds, defaultListId) === projectedListId
      ) {
        if (a.payload.parentId !== undefined) {
          projectedParentId = a.payload.parentId ?? undefined;
        }
      } else if (
        a.kind === "deleteTask" &&
        ctx.provisionalIds.resolve(a.payload.taskId) === resolvedRef &&
        canonicalListId(a.payload.listId, ctx.provisionalIds, defaultListId) === projectedListId
      ) {
        deletedAfterCrossList = true;
      } else if (
        a.kind === "deleteList" &&
        canonicalListId(a.payload.listId, ctx.provisionalIds, defaultListId) === projectedListId
      ) {
        deletedAfterCrossList = true;
      } else if (
        (a.kind === "updateTask" || a.kind === "updateTaskManual") &&
        ctx.provisionalIds.resolve(a.payload.taskId) === resolvedRef &&
        canonicalListId(a.payload.listId, ctx.provisionalIds, defaultListId) === projectedListId &&
        a.payload.status !== undefined
      ) {
        postTransferEvents.push({ kind: "status", status: a.payload.status });
      } else if (
        a.kind === "clearCompleted" &&
        canonicalListId(a.payload.listId, ctx.provisionalIds, defaultListId) === projectedListId
      ) {
        postTransferEvents.push({ kind: "clearCompleted" });
      }
    }
  }
  if (firstCrossListSource !== undefined) {
    if (deletedAfterCrossList) {
      throw new Error("The target task has already been deleted.");
    }
    const destCanon = canonicalListId(destinationListId, ctx.provisionalIds, defaultListId);
    if (projectedListId !== destCanon) {
      throw new Error("The target task does not exist in this list.");
    }
    const ref = await inspectTaskAssignedForVerdict(ctx, firstCrossListSource, refTaskId, firstCrossListId);
    if (ref.credentialsId !== credentialsId) {
      throw new Error("Google account credentials changed during this operation.");
    }
    let status: GoogleTaskStatus = ref.folded.status;
    let hidden = ref.folded.hidden === true;
    for (const ev of postTransferEvents) {
      if (ev.kind === "status") {
        status = ev.status;
        if (ev.status === "needsAction") hidden = false;
      } else if (status === "completed") {
        hidden = true;
      }
    }
    return { isAssigned: ref.isAssigned, hidden, effectiveParentId: projectedParentId, defaultListId };
  }
  const ref = await inspectTaskAssignedForVerdict(ctx, destinationListId, refTaskId);
  if (ref.credentialsId !== credentialsId) {
    throw new Error("Google account credentials changed during this operation.");
  }
  return {
    isAssigned: ref.isAssigned,
    hidden: ref.folded.hidden === true,
    effectiveParentId: ref.folded.parentId,
    defaultListId: ref.defaultListId ?? defaultListId,
  };
}

async function validateMoveDestination(
  ctx: TasksSessionContext,
  credentialsId: string,
  destinationListId: string,
  movedTaskId: string | undefined,
  movedTaskHidden: boolean,
  effectiveParentId: string | undefined,
  afterTaskId: string | null | undefined,
  knownDefaultListId?: string,
  validateParent = true,
): Promise<void> {
  if (movedTaskHidden) {
    if (effectiveParentId !== undefined) {
      throw new Error("Hidden (cleared) tasks can only be moved to the top-level first position and cannot have a parent.");
    }
    if (typeof afterTaskId === "string") {
      throw new Error("Hidden (cleared) tasks can only be moved to the first position and cannot specify afterTaskId.");
    }
  }
  if (validateParent && effectiveParentId !== undefined) {
    const parent = await inspectMoveReferenceTask(
      ctx, credentialsId, destinationListId, effectiveParentId, knownDefaultListId,
    );
    if (parent.isAssigned) {
      throw new Error("Tasks cannot be moved under a task assigned from Google Docs or Chat.");
    }
    if (parent.hidden) {
      throw new Error("Tasks cannot be moved under a hidden (cleared) task.");
    }
    if (parent.effectiveParentId !== undefined) {
      throw new Error("Google Tasks supports only one level of subtasks; the target parent is already a subtask.");
    }
  }
  if (typeof afterTaskId === "string") {
    if (
      movedTaskId !== undefined &&
      ctx.provisionalIds.resolve(afterTaskId) === ctx.provisionalIds.resolve(movedTaskId)
    ) {
      throw new Error("A Google task cannot be placed after itself.");
    }
    const sibling = await inspectMoveReferenceTask(
      ctx, credentialsId, destinationListId, afterTaskId, knownDefaultListId,
    );
    if (sibling.hidden) {
      throw new Error("Tasks cannot be placed after a hidden (cleared) task.");
    }
    const resolvedEffectiveParent =
      effectiveParentId === undefined ? undefined : ctx.provisionalIds.resolve(effectiveParentId);
    const resolvedSiblingParent =
      sibling.effectiveParentId === undefined ? undefined : ctx.provisionalIds.resolve(sibling.effectiveParentId);
    if (resolvedSiblingParent !== resolvedEffectiveParent) {
      throw new Error("The previous sibling task (afterTaskId) must have the same parent as this task.");
    }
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
    const { api, credentialsId, assertCurrent } = await this.#ctx.openReadApi();
    const fallbackNow = new Date();
    await this.#ctx.authorizeRead({
      title: "Read Google task",
      description: "Read metadata for a Google task.",
      subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
    });
    await assertCurrent();
    const defaultListId = await resolveDefaultIfNeeded(
      this.#ctx, api, credentialsId, this.#listId, this.#ctx.listPending(credentialsId),
    );
    if (defaultListId !== undefined) await assertCurrent();
    const pending = this.#ctx.listPending(credentialsId);
    const targetListId = canonicalListId(this.#listId, this.#ctx.provisionalIds, defaultListId);
    if (isListPendingDeleted(targetListId, pending, this.#ctx.provisionalIds, defaultListId)) {
      throw new Error("This Google task list has been deleted.");
    }

    if (!this.#ctx.provisionalIds.isResolved(this.#taskId)) {
      const folded = foldTask(
        this.#taskId, undefined, pending, this.#ctx.provisionalIds, defaultListId, fallbackNow,
      );
      if (!folded) {
        throw new Error("This Google task has been deleted.");
      }
      if (folded.listId !== targetListId) {
        throw new Error("This Google task is not in this list.");
      }
      return folded;
    }

    const concreteTaskId = this.#ctx.provisionalIds.requireResolved(this.#taskId, { expectedKind: "task" });
    const { folded } = await readConcreteTaskForList(
      this.#ctx, api, credentialsId, assertCurrent, this.#listId, concreteTaskId,
      defaultListId, fallbackNow,
      {
        deleted: "This Google task has been deleted.",
        notInList: "This Google task is not in this list.",
      },
    );
    return folded;
  }
  async update(patch: GoogleTaskPatch): Promise<void> {
    const projected = projectTaskPatch(patch);
    // Clearing notes (`null` or `""`) is statically non-auto-approvable (Rule 1) without peeking
    // at live notes.
    const clearsNotes = projected.notes === null || projected.notes === "";
    let credentialsId: string;
    let isAssigned = false;
    if (clearsNotes) {
      ({ credentialsId } = await openForEditNotLeaving(this.#ctx, this.#listId, this.#taskId));
    } else {
      const inspected = await inspectTaskAssignedForVerdict(
        this.#ctx, this.#listId, this.#taskId,
      );
      credentialsId = inspected.credentialsId;
      isAssigned = inspected.isAssigned;
      if (
        typeof projected.notes === "string" &&
        projected.notes.length > 0 &&
        inspected.folded.assignment?.surface === "document"
      ) {
        throw new Error("Notes cannot be set on tasks assigned from Google Docs.");
      }
    }
    const payload: UpdateTaskPayload = {
      listId: this.#listId,
      taskId: this.#taskId,
      ...projected,
      submittedAt: new Date().toISOString(),
    };
    const manual = clearsNotes || isAssigned;
    await this.#ctx.session.submit(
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
      submittedAt: new Date().toISOString(),
    };
    await this.#ctx.session.submit(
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
      submittedAt: new Date().toISOString(),
    };
    await this.#ctx.session.submit(
      isAssigned ? "updateTaskManual" : "updateTask",
      payload,
      { fence: { generation: credentialsId } },
    );
  }

  async move(position: GoogleTaskPosition): Promise<void> {
    const projected = projectTaskPosition(position, true);
    if (
      typeof projected.parentId === "string" &&
      this.#ctx.provisionalIds.resolve(projected.parentId) === this.#ctx.provisionalIds.resolve(this.#taskId)
    ) {
      throw new Error("A Google task cannot be moved under itself.");
    }
    const { credentialsId, isAssigned, defaultListId, folded } =
      await inspectTaskAssignedForVerdict(this.#ctx, this.#listId, this.#taskId);
    if (isAssigned && typeof projected.parentId === "string") {
      throw new Error("Tasks assigned from Google Docs or Chat cannot be moved under a parent task.");
    }
    const effectiveParentId =
      projected.parentId === undefined ? folded.parentId : (projected.parentId ?? undefined);
    await validateMoveDestination(
      this.#ctx,
      credentialsId,
      this.#listId,
      this.#taskId,
      folded.hidden === true,
      effectiveParentId,
      projected.afterTaskId,
      defaultListId,
    );
    const payload: MoveTaskPayload = {
      sourceListId: this.#listId,
      destinationListId: this.#listId,
      taskId: this.#taskId,
      ...(projected.parentId !== undefined ? { parentId: projected.parentId } : {}),
      ...(projected.afterTaskId !== undefined ? { afterTaskId: projected.afterTaskId } : {}),
      submittedAt: new Date().toISOString(),
    };
    await submitMove(this.#ctx, isAssigned ? "moveTaskManual" : "moveTask", payload, credentialsId);
  }

  async createSubtask(draft: GoogleTaskDraft): Promise<GoogleTask> {
    const projected = projectTaskDraft(draft);
    const { credentialsId } = await this.#ctx.openReadApi();
    const parent = await inspectMoveReferenceTask(
      this.#ctx, credentialsId, this.#listId, this.#taskId, undefined,
    );
    if (parent.isAssigned) {
      throw new Error("Subtasks cannot be created under a task assigned from Google Docs or Chat.");
    }
    if (parent.hidden) {
      throw new Error("Subtasks cannot be created under a hidden (cleared) task.");
    }
    if (parent.effectiveParentId !== undefined) {
      throw new Error("Google Tasks supports only one level of subtasks; subtasks cannot have subtasks.");
    }
    if (projected.afterTaskId !== undefined) {
      await validateMoveDestination(
        this.#ctx, credentialsId, this.#listId, undefined, false, this.#taskId,
        projected.afterTaskId, parent.defaultListId, false,
      );
    }
    const provisionalTaskId = this.#ctx.provisionalIds.allocate(
      seq => `${PROVISIONAL_PREFIX}task:${seq}`, { kind: "task" },
    );
    const payload: CreateTaskPayload = {
      listId: this.#listId,
      provisionalTaskId,
      parentId: this.#taskId,
      ...projected,
      submittedAt: new Date().toISOString(),
    };
    await this.#ctx.session.submit(
      "createTask",
      payload,
      { fence: { generation: credentialsId } },
    );
    return new GoogleTaskImpl(this.#ctx, this.#listId, provisionalTaskId);
  }

  async delete(): Promise<void> {
    const { credentialsId, pending, pendingBefore, defaultListId } =
      await openForEditNotLeaving(this.#ctx, this.#listId, this.#taskId);
    const movedOutTaskIds = tasksMovedOutFrom(this.#listId, this.#taskId,
      movesForDelete(this.#ctx, pendingBefore, pending), this.#ctx.provisionalIds,
      defaultListId ?? this.#ctx.knownDefaultListId(credentialsId));
    const payload: DeleteTaskPayload = {
      listId: this.#listId,
      taskId: this.#taskId,
      ...(movedOutTaskIds.length > 0 ? { movedOutTaskIds } : {}),
    };
    await this.#ctx.session.submit(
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
    const { api, credentialsId, assertCurrent } = await this.#ctx.openReadApi();
    const fallbackNow = new Date();
    await this.#ctx.authorizeRead({
      title: "Read Google task list metadata",
      description: "Read metadata for a Google task list.",
      subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
    });
    await assertCurrent();

    if (!this.#ctx.provisionalIds.isResolved(this.#listId)) {
      const pending = this.#ctx.listPending(credentialsId);
      const folded = foldTaskList(
        this.#listId, undefined, pending, this.#ctx.provisionalIds, undefined, fallbackNow,
      );
      if (!folded) {
        throw new Error("This Google task list has been deleted.");
      }
      return folded;
    }

    let live;
    let defaultListId: string | undefined;
    if (this.#listId === "@default") {
      live = await api.getDefaultTaskList();
      await assertCurrent();
      this.#ctx.cacheDefaultListId(credentialsId, live.info.id);
      defaultListId = live.info.id;
    } else {
      const concreteId = await this.#ctx.resolveConcreteListId(api, this.#listId, credentialsId);
      live = await api.getTaskList(concreteId);
      await assertCurrent();
      if (pendingReferencesDefaultList(this.#ctx.listPending(credentialsId))) {
        defaultListId = await this.#ctx.resolveConcreteListId(api, "@default", credentialsId);
        await assertCurrent();
      }
    }
    const pending = this.#ctx.listPending(credentialsId);
    const folded = foldTaskList(
      live.info.id, live.info, pending, this.#ctx.provisionalIds, defaultListId, fallbackNow,
    );
    if (!folded) {
      throw new Error("This Google task list has been deleted.");
    }
    return folded;
  }

  async rename(title: string): Promise<void> {
    const validTitle = validateTitle(title, "Task list title");
    const { credentialsId } = await this.#ctx.openReadApi();
    assertListExistsInPending(
      this.#listId, this.#ctx.listPending(credentialsId), this.#ctx.provisionalIds, new Date(),
    );
    await this.#ctx.session.submit(
      "renameList",
      { listId: this.#listId, title: validTitle, submittedAt: new Date().toISOString() },
      { fence: { generation: credentialsId } },
    );
  }

  async listTasks(options?: GoogleListTasksOptions): Promise<Cursor<GoogleTaskInfo>> {
    const normalized = normalizeListTasksOptions(options);
    const pinned = await this.#ctx.openReadApi();
    const fallbackNow = new Date();
    let pending = this.#ctx.listPending(pinned.credentialsId);
    let defaultListId = await resolveDefaultIfNeeded(
      this.#ctx, pinned.api, pinned.credentialsId, this.#listId, pending,
    );
    if (defaultListId !== undefined) await pinned.assertCurrent();
    pending = this.#ctx.listPending(pinned.credentialsId);

    const targetListId = () => canonicalListId(this.#listId, this.#ctx.provisionalIds, defaultListId);
    if (
      isListPendingDeleted(targetListId(), pending, this.#ctx.provisionalIds, defaultListId) ||
      (!this.#ctx.provisionalIds.isResolved(this.#listId) &&
        !foldTaskList(this.#listId, undefined, pending, this.#ctx.provisionalIds, defaultListId, fallbackNow))
    ) {
      await this.#ctx.authorizeRead({
        title: "List Google tasks",
        description: "List tasks in a Google task list.",
        subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
      });
      await pinned.assertCurrent();
      throw new Error("This Google task list has been deleted.");
    }

    const taskStore = createTaskSimulationStore(
      this.#ctx.provisionalIds, () => defaultListId, fallbackNow,
    );
    let cachedTaskView: SimulationView<PendingTasksRecord, string> | undefined;
    let cachedTaskViewPending: readonly PendingTasksRecord[] | undefined;
    let cachedTaskViewProvisionalVersion = -1;
    const taskView = () => {
      const pv = this.#ctx.provisionalVersion();
      if (
        cachedTaskView === undefined ||
        cachedTaskViewPending !== pending ||
        cachedTaskViewProvisionalVersion !== pv
      ) {
        cachedTaskView = createTaskSimulationView(pending, this.#ctx.provisionalIds);
        cachedTaskViewPending = pending;
        cachedTaskViewProvisionalVersion = pv;
      }
      return cachedTaskView;
    };
    const rereadBaseById = new Map<string, GoogleTaskInfo>();
    const trackedRereadIds = new Set<string>();
    const initialRereadSeeds: GoogleTaskInfo[] = [];
    let activeRereadIds = new Set<string>();
    const fetchedProviderIds = new Set<string>();
    // When clearCompleted is pending on this list and the caller asked for completed tasks with
    // updatedMin, omit updatedMin on the provider query so completed tasks whose simulated
    // clearCompleted advances `updated` past the cutoff are still fetched and filtered locally.
    const omitProviderUpdatedMin =
      normalized.includeCompleted &&
      normalized.updatedMin !== undefined &&
      hasPendingClearCompleted(targetListId(), pending, this.#ctx.provisionalIds, defaultListId);
    const rereadFilter = omitProviderUpdatedMin
      ? { ...normalized, updatedMin: undefined }
      : normalized;

    // Served provisional rows each ask for this, so reuse it while the pending snapshot, ID
    // bindings and default list are unchanged; a create binding bumps the version.
    let createdCache:
      | { pending: readonly PendingTasksRecord[]; version: number; defaultListId?: string; ids: string[] }
      | undefined;
    const listCreatedTaskIds = () => {
      const version = this.#ctx.provisionalVersion();
      if (
        createdCache?.pending !== pending ||
        createdCache.version !== version ||
        createdCache.defaultListId !== defaultListId
      ) {
        createdCache = {
          pending,
          version,
          defaultListId,
          ids: pendingCreatedTaskIds(pending, this.#ctx.provisionalIds, targetListId(), defaultListId),
        };
      }
      return createdCache.ids;
    };
    // Capture provisional task seeds and the setup key BEFORE awaiting any concrete `getTask`
    // rereads so a provisional create approved mid-setup is never missed by both concrete rereads
    // and injected provisional seeds.
    let lastRereadPendingKey = `${this.#ctx.provisionalVersion()}:${pending.map(p => p.id).join(",")}`;
    const initialView = taskView();
    const initialProvisionalIds = new Set<string>();
    const initialInjectedProvisionals: GoogleTaskInfo[] = [];
    for (const id of listCreatedTaskIds()) {
      const records = initialView.forTarget(id);
      const createRecord = records.find(r => r.action.kind === "createTask");
      const seed =
        taskStore.fold(id, undefined, records).entity ??
        (createRecord !== undefined
          ? taskStore.fold(id, undefined, [createRecord]).entity
          : undefined);
      if (seed !== undefined) {
        initialProvisionalIds.add(id);
        initialInjectedProvisionals.push(seed);
      }
    }

    // Re-read concrete tasks only when a pending in-list edit could bring a provider-excluded row
    // into the active filter (e.g. reopen under open-only, due set under dueMin/dueMax, complete
    // under completedMin/completedMax, or any edit/move under updatedMin). Track initially matching
    // candidates too so if one queued edit settles (making Google exclude the row) before `next()`,
    // refresh re-reads and populates `rereadBaseById`, while never caching live-matching rows as
    // fallback bases (so an external delete with unchanged pending actions is never resurrected).
    if (this.#ctx.provisionalIds.isResolved(this.#listId)) {
      const editedIds = collectInListEditedConcreteTasks(
        targetListId(), pending, this.#ctx.provisionalIds, defaultListId, rereadFilter,
      );
      activeRereadIds = new Set(editedIds);
      if (editedIds.length > 0) {
        const concreteListId = await this.#ctx.resolveConcreteListId(
          pinned.api, this.#listId, pinned.credentialsId,
        );
        for (const taskId of editedIds) {
          try {
            const live = await pinned.api.getTask(concreteListId, taskId);
            await pinned.assertCurrent();
            if (!live.deleted) {
              trackedRereadIds.add(taskId);
              initialRereadSeeds.push(live.info);
              if (!taskMatchesListOptions(live.info, rereadFilter)) {
                rereadBaseById.set(taskId, live.info);
              }
            }
          } catch (error) {
            if (error instanceof TasksApiError && error.isNotFound) continue;
            throw error;
          }
        }
      }
    }
    const keeps = (row: GoogleTaskInfo) =>
      row.listId === targetListId() && taskMatchesListOptions(row, normalized);
    const injectedRereadRows = new WeakSet<GoogleTaskInfo>();
    const rank = (row: GoogleTaskInfo): number =>
      isProvisionalId(row.id) ? 2 : injectedRereadRows.has(row) ? 1 : 0;
    const compare = (a: GoogleTaskInfo, b: GoogleTaskInfo): number =>
      rank(a) - rank(b) || a.id.localeCompare(b.id);

    const simList = simulatedList<string, GoogleTaskInfo, PendingTasksRecord>({
      store: taskStore,
      view: taskView,
      id: row => row.id,
      compare,
      keeps,
      created: listCreatedTaskIds,
    });
    const initialInjectedRereads: GoogleTaskInfo[] = [];
    for (const seed of initialRereadSeeds) {
      injectedRereadRows.add(seed);
      initialInjectedRereads.push(seed);
    }
    const combinedInjected = [...initialInjectedProvisionals, ...initialInjectedRereads].toSorted(compare);
    const release = this.#ctx.approvalQueue.retain();
    return new TokenCursor<GoogleTaskInfo>({
      pageSize: normalized.maxResults,
      remotePageSize: Math.min(normalized.maxResults, DEFAULT_TASKS_PAGE_SIZE),
      dispose: release,
      refresh: async () => {
        // Pin the walk to its opening credential generation so a reconnect or grant revocation
        // never discloses buffered or held rows from the prior connection.
        await pinned.assertCurrent();
        pending = this.#ctx.listPending(pinned.credentialsId);
        if (defaultListId === undefined && (this.#listId === "@default" || pendingReferencesDefaultList(pending))) {
          defaultListId = await this.#ctx.resolveConcreteListId(pinned.api, "@default", pinned.credentialsId);
          await pinned.assertCurrent();
          pending = this.#ctx.listPending(pinned.credentialsId);
        }
        activeRereadIds = new Set(
          collectInListEditedConcreteTasks(
            targetListId(), pending, this.#ctx.provisionalIds, defaultListId, rereadFilter,
          ),
        );
        const nextPendingKey = `${this.#ctx.provisionalVersion()}:${pending.map(p => p.id).join(",")}`;
        if (nextPendingKey !== lastRereadPendingKey) {
          for (const provId of initialProvisionalIds) {
            if (this.#ctx.provisionalIds.isResolved(provId)) {
              trackedRereadIds.add(this.#ctx.provisionalIds.resolve(provId));
            }
          }
          if (this.#ctx.provisionalIds.isResolved(this.#listId) && trackedRereadIds.size > 0) {
            const toRefresh = [...trackedRereadIds].filter(
              id => activeRereadIds.has(id) && !fetchedProviderIds.has(id),
            );
            if (toRefresh.length > 0) {
              const concreteListId = await this.#ctx.resolveConcreteListId(
                pinned.api, this.#listId, pinned.credentialsId,
              );
              for (const taskId of toRefresh) {
                try {
                  const live = await pinned.api.getTask(concreteListId, taskId);
                  await pinned.assertCurrent();
                  if (live.deleted || taskMatchesListOptions(live.info, rereadFilter)) {
                    rereadBaseById.delete(taskId);
                  } else {
                    rereadBaseById.set(taskId, live.info);
                  }
                } catch (error) {
                  if (error instanceof TasksApiError && error.isNotFound) {
                    rereadBaseById.delete(taskId);
                    continue;
                  }
                  throw error;
                }
              }
            }
          }
          lastRereadPendingKey = nextPendingKey;
        }
        simList.refresh();
      },
      fetchPage: async (token, perPage) => {
        await pinned.assertCurrent();
        if (!this.#ctx.provisionalIds.isResolved(this.#listId)) {
          return { items: [] };
        }
        const concreteListId = await this.#ctx.resolveConcreteListId(
          pinned.api, this.#listId, pinned.credentialsId,
        );
        const page = await pinned.api.listTasks(concreteListId, {
          ...normalized,
          ...(omitProviderUpdatedMin ? { updatedMin: undefined } : {}),
          maxResults: perPage,
          pageToken: token,
        });
        await pinned.assertCurrent();
        const items = page.items.filter(item => !item.deleted).map(item => item.info);
        for (const item of items) fetchedProviderIds.add(item.id);
        return {
          items,
          nextToken: page.nextPageToken,
        };
      },
      overlay: simList.overlay,
      inject: {
        items: combinedInjected,
        authorize: true,
        compare,
        revalidate: row => {
          const resolvedId = this.#ctx.provisionalIds.resolve(row.id);
          const rereadBase = rereadBaseById.get(resolvedId);
          if (rereadBase !== undefined) {
            // Drop the cached reread once its pending edit settles OR when Google's live page
            // already returned this task (so the fresh provider row + overlay always wins).
            if (!activeRereadIds.has(resolvedId) || fetchedProviderIds.has(resolvedId)) return null;
            const currentView = taskView();
            const folded = taskStore.fold(resolvedId, rereadBase, currentView.forTarget(resolvedId)).entity;
            if (folded && keeps(folded)) {
              injectedRereadRows.add(folded);
              return folded;
            }
            return null;
          }
          return simList.inject.revalidate(row);
        },
        identity: row => this.#ctx.provisionalIds.resolve(row.id),
      },
      authorizePage: async () => {
        await this.#ctx.authorizeRead({
          title: "List Google tasks",
          description: "List tasks in a Google task list.",
          subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
        });
        await pinned.assertCurrent();
      },
    });
  }

  async getTask(taskId: string): Promise<GoogleTask> {
    const validTaskId = validateTaskId(taskId);
    const { api, credentialsId, assertCurrent } = await this.#ctx.openReadApi();
    const fallbackNow = new Date();
    await this.#ctx.authorizeRead({
      title: "Open Google task",
      description: "Open a Google task in a task list.",
      subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
    });
    await assertCurrent();
    const defaultListId = await resolveDefaultIfNeeded(
      this.#ctx, api, credentialsId, this.#listId, this.#ctx.listPending(credentialsId),
    );
    if (defaultListId !== undefined) await assertCurrent();
    const pending = this.#ctx.listPending(credentialsId);
    const targetListId = canonicalListId(this.#listId, this.#ctx.provisionalIds, defaultListId);
    if (isListPendingDeleted(targetListId, pending, this.#ctx.provisionalIds, defaultListId)) {
      throw new Error("This Google task list has been deleted.");
    }

    if (!this.#ctx.provisionalIds.isResolved(validTaskId)) {
      const folded = foldTask(
        validTaskId, undefined, pending, this.#ctx.provisionalIds, defaultListId, fallbackNow,
      );
      if (!folded) {
        throw new Error("This Google task has been deleted.");
      }
      if (folded.listId !== targetListId) {
        throw new Error("This Google task is not in this list.");
      }
      return new GoogleTaskImpl(this.#ctx, this.#listId, validTaskId);
    }

    const concreteTaskId = this.#ctx.provisionalIds.requireResolved(validTaskId, { expectedKind: "task" });
    await readConcreteTaskForList(
      this.#ctx, api, credentialsId, assertCurrent, this.#listId, concreteTaskId,
      defaultListId, fallbackNow,
      {
        deleted: "This Google task has been deleted.",
        notInList: "This Google task is not in this list.",
      },
    );
    return new GoogleTaskImpl(this.#ctx, this.#listId, validTaskId);
  }

  async createTask(draft: GoogleTaskDraft): Promise<GoogleTask> {
    const projected = projectTaskDraft(draft);
    const { credentialsId } = await this.#ctx.openReadApi();
    assertListExistsInPending(
      this.#listId, this.#ctx.listPending(credentialsId), this.#ctx.provisionalIds, new Date(),
    );
    if (projected.afterTaskId !== undefined) {
      await validateMoveDestination(
        this.#ctx, credentialsId, this.#listId, undefined, false, undefined,
        projected.afterTaskId,
      );
    }
    const provisionalTaskId = this.#ctx.provisionalIds.allocate(
      seq => `${PROVISIONAL_PREFIX}task:${seq}`, { kind: "task" },
    );
    const payload: CreateTaskPayload = {
      listId: this.#listId,
      provisionalTaskId,
      ...projected,
      submittedAt: new Date().toISOString(),
    };
    await this.#ctx.session.submit(
      "createTask",
      payload,
      { fence: { generation: credentialsId } },
    );
    return new GoogleTaskImpl(this.#ctx, this.#listId, provisionalTaskId);
  }

  async clearCompleted(): Promise<void> {
    const { credentialsId } = await this.#ctx.openReadApi();
    assertListExistsInPending(
      this.#listId, this.#ctx.listPending(credentialsId), this.#ctx.provisionalIds, new Date(),
    );
    await this.#ctx.session.submit(
      "clearCompleted",
      { listId: this.#listId, submittedAt: new Date().toISOString() },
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
    const pinned = await this.#ctx.openReadApi();
    const fallbackNow = new Date();
    let pending = this.#ctx.listPending(pinned.credentialsId);
    let defaultListId = pendingReferencesDefaultList(pending)
      ? await this.#ctx.resolveConcreteListId(pinned.api, "@default", pinned.credentialsId)
      : undefined;
    if (defaultListId !== undefined) await pinned.assertCurrent();
    pending = this.#ctx.listPending(pinned.credentialsId);

    const listStore = createListSimulationStore(
      this.#ctx.provisionalIds, () => defaultListId, fallbackNow,
    );
    let cachedListView: SimulationView<PendingTasksRecord, string> | undefined;
    let cachedListViewPending: readonly PendingTasksRecord[] | undefined;
    let cachedListViewDefaultId: string | undefined;
    let cachedListViewProvisionalVersion = -1;
    const listView = () => {
      const pv = this.#ctx.provisionalVersion();
      if (
        cachedListView === undefined ||
        cachedListViewPending !== pending ||
        cachedListViewDefaultId !== defaultListId ||
        cachedListViewProvisionalVersion !== pv
      ) {
        cachedListView = createListSimulationView(pending, this.#ctx.provisionalIds, defaultListId);
        cachedListViewPending = pending;
        cachedListViewDefaultId = defaultListId;
        cachedListViewProvisionalVersion = pv;
      }
      return cachedListView;
    };
    let createdCache: { pending: readonly PendingTasksRecord[]; version: number; ids: string[] } | undefined;
    const listCreatedIds = () => {
      const version = this.#ctx.provisionalVersion();
      if (createdCache?.pending !== pending || createdCache.version !== version) {
        createdCache = { pending, version, ids: pendingCreatedListIds(pending, this.#ctx.provisionalIds) };
      }
      return createdCache.ids;
    };
    const simList = simulatedList<string, GoogleTaskListInfo, PendingTasksRecord>({
      store: listStore,
      view: listView,
      id: row => row.id,
      compare: compareSimulatedTaskLists,
      created: listCreatedIds,
    });
    // Seed all pending provisional list creates regardless of whether a later pending `deleteList`
    // currently hides them, so rejecting that delete before `next()` still surfaces the list via
    // `simList.inject.revalidate` at serve time.
    const initialListView = listView();
    const initialInjectedLists: GoogleTaskListInfo[] = [];
    for (const id of listCreatedIds()) {
      const records = initialListView.forTarget(id);
      const createRecord = records.find(r => r.action.kind === "createList");
      const seed =
        listStore.fold(id, undefined, records).entity ??
        (createRecord !== undefined
          ? listStore.fold(id, undefined, [createRecord]).entity
          : undefined);
      if (seed !== undefined) {
        initialInjectedLists.push(seed);
      }
    }
    initialInjectedLists.sort(compareSimulatedTaskLists);

    const release = this.#ctx.approvalQueue.retain();
    return new TokenCursor<GoogleTaskListInfo>({
      pageSize: DEFAULT_TASK_LISTS_PAGE_SIZE,
      remotePageSize: DEFAULT_TASK_LISTS_PAGE_SIZE,
      dispose: release,
      refresh: async () => {
        await pinned.assertCurrent();
        pending = this.#ctx.listPending(pinned.credentialsId);
        if (defaultListId === undefined && pendingReferencesDefaultList(pending)) {
          defaultListId = await this.#ctx.resolveConcreteListId(pinned.api, "@default", pinned.credentialsId);
          await pinned.assertCurrent();
          pending = this.#ctx.listPending(pinned.credentialsId);
        }
        simList.refresh();
      },
      fetchPage: async (token, perPage) => {
        await pinned.assertCurrent();
        const page = await pinned.api.listTaskLists({ pageToken: token, maxResults: perPage });
        await pinned.assertCurrent();
        return {
          items: page.items.map(item => item.info),
          nextToken: page.nextPageToken,
        };
      },
      overlay: simList.overlay,
      inject: {
        ...simList.inject,
        items: initialInjectedLists,
        authorize: true,
        identity: row => this.#ctx.provisionalIds.resolve(row.id),
      },
      authorizePage: async () => {
        await this.#ctx.authorizeRead({
          title: "List Google task lists",
          description: "List Google task lists in the connected account.",
          subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
        });
        await pinned.assertCurrent();
      },
    });
  }

  async getDefaultList(): Promise<GoogleTaskList> {
    // Keep "@default" symbolic until a read or apply runs so subsequent action previews show
    // "the default list" rather than leaking the account's resolved default list ID.
    await this.#ctx.openReadApi();
    return new GoogleTaskListImpl(this.#ctx, "@default");
  }

  async getList(listId: string): Promise<GoogleTaskList> {
    const validId = validateTaskListId(listId);
    const { api, credentialsId, assertCurrent } = await this.#ctx.openReadApi();
    const fallbackNow = new Date();
    await this.#ctx.authorizeRead({
      title: "Open Google task list",
      description: "Open a Google task list.",
      subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
    });
    await assertCurrent();

    if (!this.#ctx.provisionalIds.isResolved(validId)) {
      const pending = this.#ctx.listPending(credentialsId);
      if (!foldTaskList(validId, undefined, pending, this.#ctx.provisionalIds, undefined, fallbackNow)) {
        throw new Error("This Google task list has been deleted.");
      }
      return new GoogleTaskListImpl(this.#ctx, validId);
    }
    const concreteListId = await this.#ctx.resolveConcreteListId(api, validId, credentialsId);
    const live = await api.getTaskList(concreteListId);
    await assertCurrent();
    const defaultListId = pendingReferencesDefaultList(this.#ctx.listPending(credentialsId))
      ? await this.#ctx.resolveConcreteListId(api, "@default", credentialsId)
      : undefined;
    if (defaultListId !== undefined) await assertCurrent();
    const pending = this.#ctx.listPending(credentialsId);
    if (!foldTaskList(concreteListId, live.info, pending, this.#ctx.provisionalIds, defaultListId, fallbackNow)) {
      throw new Error("This Google task list has been deleted.");
    }
    return new GoogleTaskListImpl(this.#ctx, validId);
  }

  async createList(title: string): Promise<GoogleTaskList> {
    const validTitle = validateTitle(title, "Task list title");
    const { credentialsId } = await this.#ctx.openReadApi();
    const provisionalListId = this.#ctx.provisionalIds.allocate(
      seq => `${PROVISIONAL_PREFIX}list:${seq}`, { kind: "list" },
    );
    await this.#ctx.session.submit(
      "createList",
      { provisionalListId, title: validTitle, submittedAt: new Date().toISOString() },
      { fence: { generation: credentialsId } },
    );
    return new GoogleTaskListImpl(this.#ctx, provisionalListId);
  }

  async deleteList(listId: string): Promise<void> {
    const validId = validateTaskListId(listId);
    const { api, credentialsId, assertCurrent } = await this.#ctx.openReadApi();
    const pendingBefore = this.#ctx.listPending(credentialsId);
    let defaultId: string | undefined;
    if (this.#ctx.provisionalIds.isResolved(validId)) {
      await this.#ctx.authorizeRead({
        title: "Inspect Google task list before deleting",
        description: "Verify a Google task list is not the account's default list before deleting.",
        subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
      });
      await assertCurrent();
      defaultId = await this.#ctx.resolveConcreteListId(api, "@default", credentialsId);
      await assertCurrent();
      if (this.#ctx.provisionalIds.resolve(validId) === defaultId) {
        throw new Error("The account's default Google Tasks list cannot be deleted.");
      }
    } else {
      defaultId = await resolveDefaultIfNeeded(this.#ctx, api, credentialsId, validId, pendingBefore);
      if (defaultId !== undefined) await assertCurrent();
    }
    // Read again after the last await, so a move submitted while this one waited is counted.
    const pending = this.#ctx.listPending(credentialsId);
    const movedOutTaskIds = tasksMovedOutFrom(validId, undefined,
      movesForDelete(this.#ctx, pendingBefore, pending), this.#ctx.provisionalIds,
      defaultId ?? this.#ctx.knownDefaultListId(credentialsId));
    await this.#ctx.session.submit(
      "deleteList",
      { listId: validId, ...(movedOutTaskIds.length > 0 ? { movedOutTaskIds } : {}) },
      { fence: { generation: credentialsId } },
    );
  }

  async moveTask(
    sourceListId: string,
    taskId: string,
    destinationListId: string,
    position?: GoogleTaskPosition,
  ): Promise<void> {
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
    const { credentialsId, isAssigned, defaultListId, folded } =
      await inspectTaskAssignedForVerdict(this.#ctx, validSource, validTaskId);
    const pendingBefore = this.#ctx.listPending(credentialsId);
    if (isAssigned && typeof projected.parentId === "string") {
      throw new Error("Tasks assigned from Google Docs or Chat cannot be moved under a parent task.");
    }
    if (
      canonicalListId(validSource, this.#ctx.provisionalIds, defaultListId) ===
      canonicalListId(validDest, this.#ctx.provisionalIds, defaultListId)
    ) {
      throw new Error(
        "moveTask() moves a task between different lists; use GoogleTask.move() to reorder or reparent within the same list.",
      );
    }
    // Checked at Google too: a stored ID of a list since deleted would otherwise queue, fail only
    // at apply, and leave code that went on (deleting the source list, say) to lose the task.
    if (validDest !== "@default" && this.#ctx.provisionalIds.isResolved(validDest)) {
      const probe = await this.#ctx.openReadApi();
      if (probe.credentialsId !== credentialsId) {
        throw new Error("Google account credentials changed during this operation.");
      }
      await this.#ctx.authorizeRead({
        title: "Check Google task list before moving",
        description: "Verify the destination Google task list exists before moving a task into it.",
        subresources: [tasksUserSubresource(this.#ctx.accountSubject)],
      });
      try {
        await probe.api.getTaskList(this.#ctx.provisionalIds.resolve(validDest));
      } catch (error) {
        if (error instanceof TasksApiError && error.isNotFound) {
          await probe.assertCurrent();
          throw new Error("The destination Google task list does not exist.", { cause: error });
        }
        throw error;
      }
      await probe.assertCurrent();
    }
    // After the probe, so a delete of the destination queued while it waited still counts.
    assertListExistsInPending(
      validDest, this.#ctx.listPending(credentialsId), this.#ctx.provisionalIds, new Date(),
    );
    await validateMoveDestination(
      this.#ctx,
      credentialsId,
      validDest,
      validTaskId,
      folded.hidden === true,
      typeof projected.parentId === "string" ? projected.parentId : undefined,
      projected.afterTaskId,
      defaultListId,
    );
    // Google moves the task's subtasks with it, so the move refuses to apply while one this view
    // queued to take out from under it is still there.
    const movedOutTaskIds = tasksMovedOutFrom(validSource, validTaskId,
      movesForDelete(this.#ctx, pendingBefore, this.#ctx.listPending(credentialsId)),
      this.#ctx.provisionalIds, defaultListId ?? this.#ctx.knownDefaultListId(credentialsId));
    const payload: MoveTaskPayload = {
      sourceListId: validSource,
      destinationListId: validDest,
      taskId: validTaskId,
      parentId: projected.parentId ?? null,
      ...(projected.afterTaskId !== undefined ? { afterTaskId: projected.afterTaskId } : {}),
      ...(movedOutTaskIds.length > 0 ? { movedOutTaskIds } : {}),
      submittedAt: new Date().toISOString(),
    };
    await submitMove(
      this.#ctx, isAssigned ? "moveTaskCrossListManual" : "moveTaskCrossList", payload, credentialsId);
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
  #provisionalVersion = 0;
  #verifiedSession: { credentialsId: string; token: string } | undefined;
  #defaultListCache: { credentialsId: string; id: string } | undefined;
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
    let snapshot: { token: GoogleAccessToken; credentialsId: string };
    try {
      snapshot = await account.getGrantedCredentialSnapshot([requiredPattern], opts);
    } catch (error) {
      throw sanitizeTokenRefreshError(error);
    }
    if (
      this.#verifiedSession?.credentialsId !== snapshot.credentialsId ||
      this.#verifiedSession?.token !== snapshot.token.token
    ) {
      const profile = await getGoogleAccountProfile(async retry => {
        if (retry) {
          let next: { token: GoogleAccessToken; credentialsId: string };
          try {
            next = await account.getGrantedCredentialSnapshot([requiredPattern], retry);
          } catch (error) {
            throw sanitizeTokenRefreshError(error);
          }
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
    bindProvisionalId: (provisional, real) => {
      this.#provisionalIds.bind(provisional, real);
      this.#provisionalVersion++;
    },
    resolveConcreteListId: (api, id, credentialsId) => this.#resolveConcreteListId(api, id, credentialsId),
  });

  #cacheDefaultListId(credentialsId: string, id: string): void {
    this.#defaultListCache = { credentialsId, id };
  }

  async #resolveConcreteListId(
    api: GoogleTasksApi,
    id: string,
    credentialsId: string,
  ): Promise<string> {
    if (id === "@default") {
      if (this.#defaultListCache?.credentialsId === credentialsId) {
        return this.#defaultListCache.id;
      }
      const resolved = (await api.getDefaultTaskList()).info.id;
      this.#defaultListCache = { credentialsId, id: resolved };
      return resolved;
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

  #forGeneration(pending: PendingTasksRecord[], credentialsId?: string): PendingTasksRecord[] {
    if (credentialsId === undefined) return pending;
    return pending.filter(entry => {
      const fence = this.#journal.get(entry.id)?.fence;
      return fence === undefined || fence.generation === credentialsId;
    });
  }

  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>,
    branch?: BranchView,
  ): Promise<GoogleTasksSession | GoogleTaskList> {
    const kept = approvalQueue.dup();
    let session: ActionSession<TasksActionPayloads>;
    try {
      session = await this.#actions.session(kept, branch);
    } catch (error) {
      kept[Symbol.dispose]();
      throw error;
    }
    const shared = new SharedApprovalQueue(kept);
    const ctx: TasksSessionContext = {
      approvalQueue: shared,
      accountSubject: this.ctx.props.accountSubject,
      openReadApi: () => this.#openFencedApi(),
      session,
      listPending: credentialsId => this.#forGeneration(session.pending(), credentialsId),
      provisionalIds: this.#provisionalIds,
      provisionalVersion: () => this.#provisionalVersion,
      resolveConcreteListId: (api, id, credentialsId) => this.#resolveConcreteListId(api, id, credentialsId),
      cacheDefaultListId: (credentialsId, id) => this.#cacheDefaultListId(credentialsId, id),
      knownDefaultListId: credentialsId =>
        this.#defaultListCache?.credentialsId === credentialsId ? this.#defaultListCache.id : undefined,
      authorizeRead: description => shared.authorizeObservation(description),
      submittedMoves: [],
    };
    const boundListId = this.#boundListId();
    return boundListId !== undefined
      ? new GoogleTaskListImpl(ctx, boundListId)
      : new GoogleTasksSessionImpl(ctx);
  }

  async applyActions(
    branch: BranchView,
    actions: number[],
    cache: RpcStub<GitCache>,
  ): Promise<ApplyActionsResult> {
    // The stored generation, read without minting a token; each handler verifies the connection.
    // Disconnected there is none, and reconnecting mints a new one, so an action still to apply can
    // never match its fence: a generation no fence carries has the kit fail it for good, while
    // actions already resolved report as before. Throwing here would mark the whole list lost.
    const generation = await this.#account().getCredentialsId() ?? "disconnected";
    return this.#actions.applyList(branch, actions, { gitCache: cache, generation });
  }

  async rejectAction(action: number): Promise<ActionRejection> {
    return this.#actions.rejectAction(action);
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
