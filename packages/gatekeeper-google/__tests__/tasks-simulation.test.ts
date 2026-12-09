import { describe, expect, it } from "vitest";
import type { GoogleTaskInfo, GoogleTaskListInfo } from "../src/task-list-types";
import { taskMatchesListOptions } from "../src/tasks-api";
import {
  canonicalListId, collectInListEditedConcreteTasks, collectPossibleSourceParents,
  createListSimulationStore, createListSimulationView, createTaskSimulationStore,
  createTaskSimulationView, findEarlierConflictingAction, foldTask, foldTaskList,
  hasPendingClearCompleted, isListPendingDeleted, pendingCreatedListIds, pendingCreatedTaskIds,
  pendingReferencesDefaultList, type PendingTasksRecord, type TasksIdResolver,
} from "../src/tasks-simulation";

function makeResolver(bindings: Record<string, string> = {}): TasksIdResolver {
  return {
    resolve: id => bindings[id] ?? id,
    isResolved: id => !id.startsWith("pending:") || Object.hasOwn(bindings, id),
  };
}

const T0 = new Date("2026-12-08T00:00:00.000Z");
const T1 = "2026-12-08T01:00:00.000Z";
const T2 = "2026-12-08T02:00:00.000Z";
const T3 = "2026-12-08T03:00:00.000Z";

function baseList(overrides: Partial<GoogleTaskListInfo> = {}): GoogleTaskListInfo {
  return {
    id: "list-def",
    title: "My Tasks",
    updated: T0,
    ...overrides,
  };
}

function baseTask(overrides: Partial<GoogleTaskInfo> = {}): GoogleTaskInfo {
  return {
    id: "t1",
    listId: "list-a",
    title: "Buy milk",
    notes: "2% organic",
    status: "needsAction",
    due: "2026-12-10",
    updated: T0,
    position: "00000000000000000001",
    ...overrides,
  };
}

describe("tasks-simulation: list operations", () => {
  it("folds createList, renameList, and deleteList on provisional and concrete lists", () => {
    const ids = makeResolver();
    const pending: PendingTasksRecord[] = [
      { id: 1, action: { kind: "createList", payload: { provisionalListId: "pending:list:1", title: "Alpha", submittedAt: T1 } } },
      { id: 2, action: { kind: "renameList", payload: { listId: "pending:list:1", title: "Alpha v2", submittedAt: T2 } } },
      { id: 3, action: { kind: "renameList", payload: { listId: "@default", title: "Inbox", submittedAt: T2 } } },
    ];

    expect(pendingReferencesDefaultList(pending)).toBe(true);
    expect(pendingCreatedListIds(pending, ids)).toEqual(["pending:list:1"]);

    const created = foldTaskList("pending:list:1", undefined, pending, ids, "list-def", T0);
    expect(created).toEqual({
      id: "pending:list:1",
      title: "Alpha v2",
      updated: new Date(T2),
    });

    // "@default" rename folds onto the concrete default list row when defaultListId is provided.
    const renamedDef = foldTaskList("list-def", baseList(), pending, ids, "list-def", T0);
    expect(renamedDef).toEqual({
      id: "list-def",
      title: "Inbox",
      updated: new Date(T2),
    });

    // Deleting a provisional or concrete list removes it.
    const withDelete: PendingTasksRecord[] = [
      ...pending,
      { id: 4, action: { kind: "deleteList", payload: { listId: "pending:list:1" } } },
    ];
    expect(isListPendingDeleted("pending:list:1", withDelete, ids, "list-def")).toBe(true);
    expect(foldTaskList("pending:list:1", undefined, withDelete, ids, "list-def", T0)).toBeUndefined();
  });

  it("drops resolved createList IDs from pendingCreatedListIds and redirects rename to bound ID", () => {
    const ids = makeResolver({ "pending:list:1": "real-list-1" });
    const pending: PendingTasksRecord[] = [
      { id: 1, action: { kind: "createList", payload: { provisionalListId: "pending:list:1", title: "Alpha", submittedAt: T1 } } },
      { id: 2, action: { kind: "renameList", payload: { listId: "pending:list:1", title: "Renamed", submittedAt: T2 } } },
    ];

    expect(pendingCreatedListIds(pending, ids)).toEqual([]);
    const store = createListSimulationStore(ids, "list-def", T0);
    const view = createListSimulationView(pending, ids, "list-def");
    const folded = store.fold("real-list-1", baseList({ id: "real-list-1", title: "Alpha" }), view.forTarget("real-list-1"));
    expect(folded.entity?.title).toBe("Renamed");
    expect(canonicalListId("@default", ids, "list-def")).toBe("list-def");
  });
});

describe("tasks-simulation: task operations", () => {
  it("folds createTask, updateTask, complete, clearCompleted, and reopen lifecycle", () => {
    const ids = makeResolver();
    const pending: PendingTasksRecord[] = [
      {
        id: 1,
        action: {
          kind: "createTask",
          payload: {
            listId: "list-a",
            provisionalTaskId: "pending:task:1",
            title: "Draft RFC",
            notes: "Initial notes",
            due: "2026-12-12",
            submittedAt: T1,
          },
        },
      },
      {
        id: 2,
        action: {
          kind: "updateTaskManual",
          payload: {
            listId: "list-a",
            taskId: "pending:task:1",
            notes: null,
            due: null,
            status: "completed",
            submittedAt: T2,
          },
        },
      },
      {
        id: 3,
        action: { kind: "clearCompleted", payload: { listId: "list-a", submittedAt: T2 } },
      },
    ];

    expect(pendingCreatedTaskIds(pending, ids)).toEqual(["pending:task:1"]);
    const afterClear = foldTask("pending:task:1", undefined, pending, ids, "list-def", T0);
    expect(afterClear).toEqual({
      id: "pending:task:1",
      listId: "list-a",
      title: "Draft RFC",
      status: "completed",
      completedAt: new Date(T2),
      hidden: true,
      updated: new Date(T2),
    });

    // Reopening clears status, completedAt, and hidden.
    const withReopen: PendingTasksRecord[] = [
      ...pending,
      {
        id: 4,
        action: {
          kind: "updateTask",
          payload: {
            listId: "list-a",
            taskId: "pending:task:1",
            status: "needsAction",
            reopen: true,
            submittedAt: T3,
          },
        },
      },
    ];
    const reopened = foldTask("pending:task:1", undefined, withReopen, ids, "list-def", T0);
    expect(reopened).toEqual({
      id: "pending:task:1",
      listId: "list-a",
      title: "Draft RFC",
      status: "needsAction",
      updated: new Date(T3),
    });
    expect(reopened?.hidden).toBeUndefined();
    expect(reopened?.completedAt).toBeUndefined();
  });

  it("cascades deleteTask to subtasks and deleteList to tasks in that list", () => {
    const ids = makeResolver();
    const parent = baseTask({ id: "p1", listId: "list-a", title: "Parent" });
    const child = baseTask({ id: "c1", listId: "list-a", title: "Child", parentId: "p1" });
    const other = baseTask({ id: "other", listId: "list-b", title: "Other" });

    const deleteParent: PendingTasksRecord[] = [
      { id: 1, action: { kind: "deleteTask", payload: { listId: "list-a", taskId: "p1" } } },
    ];
    expect(foldTask("p1", parent, deleteParent, ids, "list-def", T0)).toBeUndefined();
    expect(foldTask("c1", child, deleteParent, ids, "list-def", T0)).toBeUndefined();
    expect(foldTask("other", other, deleteParent, ids, "list-def", T0)?.id).toBe("other");

    const deleteListA: PendingTasksRecord[] = [
      { id: 2, action: { kind: "deleteList", payload: { listId: "list-a" } } },
    ];
    expect(foldTask("p1", parent, deleteListA, ids, "list-def", T0)).toBeUndefined();
    expect(foldTask("c1", child, deleteListA, ids, "list-def", T0)).toBeUndefined();
    expect(foldTask("other", other, deleteListA, ids, "list-def", T0)?.id).toBe("other");
  });

  it("preserves parentId on in-list moveTask when parentId is omitted and clears it when null", () => {
    const ids = makeResolver();
    const child = baseTask({ id: "c1", listId: "list-a", parentId: "p1" });
    const store = createTaskSimulationStore(ids, "list-def", T0);

    const keepParent: PendingTasksRecord[] = [
      {
        id: 1,
        action: {
          kind: "moveTask",
          payload: {
            sourceListId: "list-a",
            destinationListId: "list-a",
            taskId: "c1",
            afterTaskId: "c0",
            submittedAt: T1,
          },
        },
      },
    ];
    const view1 = createTaskSimulationView(keepParent, ids);
    expect(store.fold("c1", child, view1.forTarget("c1")).entity?.parentId).toBe("p1");

    const promoteTop: PendingTasksRecord[] = [
      ...keepParent,
      {
        id: 2,
        action: {
          kind: "moveTask",
          payload: {
            sourceListId: "list-a",
            destinationListId: "list-a",
            taskId: "c1",
            parentId: null,
            submittedAt: T2,
          },
        },
      },
    ];
    const view2 = createTaskSimulationView(promoteTop, ids);
    expect(store.fold("c1", child, view2.forTarget("c1")).entity?.parentId).toBeUndefined();
  });

  it("keeps the later of saved and simulated updated timestamps so newer provider edits stay visible to updatedMin", () => {
    const ids = makeResolver();
    const newerBase = baseTask({ id: "t-newer", listId: "list-a", updated: new Date("2026-12-08T10:05:00.000Z") });
    const olderSubmittedAt = "2026-12-08T10:00:00.000Z";
    const cutoff = new Date("2026-12-08T10:03:00.000Z");

    const updatedFold = foldTask(
      "t-newer",
      newerBase,
      [{ id: 1, action: { kind: "updateTask", payload: { listId: "list-a", taskId: "t-newer", notes: "Pending", submittedAt: olderSubmittedAt } } }],
      ids,
      "list-def",
      T0,
    );
    expect(updatedFold?.updated.toISOString()).toBe("2026-12-08T10:05:00.000Z");
    expect(taskMatchesListOptions(updatedFold!, { includeCompleted: false, includeAssigned: true, maxResults: 50, updatedMin: cutoff })).toBe(true);

    const movedFold = foldTask(
      "t-newer",
      newerBase,
      [{ id: 2, action: { kind: "moveTask", payload: { sourceListId: "list-a", destinationListId: "list-a", taskId: "t-newer", afterTaskId: null, submittedAt: olderSubmittedAt } } }],
      ids,
      "list-def",
      T0,
    );
    expect(movedFold?.updated.toISOString()).toBe("2026-12-08T10:05:00.000Z");

    const clearedFold = foldTask(
      "t-newer",
      baseTask({ id: "t-done", listId: "list-a", status: "completed", updated: new Date("2026-12-08T10:05:00.000Z") }),
      [{ id: 3, action: { kind: "clearCompleted", payload: { listId: "list-a", submittedAt: olderSubmittedAt } } }],
      ids,
      "list-def",
      T0,
    );
    expect(clearedFold?.updated.toISOString()).toBe("2026-12-08T10:05:00.000Z");
    expect(taskMatchesListOptions(clearedFold!, { includeCompleted: true, includeAssigned: true, maxResults: 50, updatedMin: cutoff })).toBe(true);

    const renamedList = foldTaskList(
      "list-a",
      { id: "list-a", title: "Renamed live", updated: new Date("2026-12-08T10:05:00.000Z") },
      [{ id: 4, action: { kind: "renameList", payload: { listId: "list-a", title: "Pending", submittedAt: olderSubmittedAt } } }],
      ids,
      "list-def",
      T0,
    );
    expect(renamedList?.updated?.toISOString()).toBe("2026-12-08T10:05:00.000Z");
  });

  it("collects only concrete in-list edits that can change membership in the active filter", () => {
    const ids = makeResolver();
    const pending: PendingTasksRecord[] = [
      {
        id: 1,
        action: {
          kind: "updateTask",
          payload: { listId: "@default", taskId: "t-reopen", status: "needsAction", reopen: true },
        },
      },
      {
        id: 2,
        action: {
          kind: "updateTaskManual",
          payload: { listId: "list-def", taskId: "t-title-notes", title: "Renamed", notes: null },
        },
      },
      {
        id: 3,
        action: {
          kind: "updateTask",
          payload: { listId: "list-def", taskId: "pending:task:1", status: "needsAction", reopen: true },
        },
      },
      {
        id: 4,
        action: {
          kind: "updateTask",
          payload: { listId: "list-def", taskId: "t-due-set", due: "2026-12-20" },
        },
      },
      {
        id: 5,
        action: {
          kind: "updateTask",
          payload: { listId: "list-def", taskId: "t-due-clear", due: null },
        },
      },
      {
        id: 6,
        action: {
          kind: "updateTask",
          payload: { listId: "list-def", taskId: "t-complete", status: "completed" },
        },
      },
      {
        id: 7,
        action: {
          kind: "updateTask",
          payload: { listId: "list-other", taskId: "t-other", due: "2026-12-20" },
        },
      },
    ];

    // Open-only default listing only needs reopens, never title/notes/due/complete updates.
    expect(
      collectInListEditedConcreteTasks("list-def", pending, ids, "list-def", { includeCompleted: false }),
    ).toEqual(["t-reopen"]);
    // Due-date filter only needs updates that set a string due date (never due: null or title edits).
    expect(
      collectInListEditedConcreteTasks("list-def", pending, ids, "list-def", {
        includeCompleted: true, dueMin: "2026-12-01",
      }),
    ).toEqual(["t-due-set"]);
    expect(
      collectInListEditedConcreteTasks("list-other", pending, ids, "list-def", {
        includeCompleted: true, dueMax: "2026-12-31",
      }),
    ).toEqual(["t-other"]);
    // Completed-date filter only needs updates setting status: "completed".
    expect(
      collectInListEditedConcreteTasks("list-def", pending, ids, "list-def", {
        includeCompleted: true, completedMin: new Date(T0),
      }),
    ).toEqual(["t-complete"]);
    // Unfiltered includeCompleted: true needs zero rereads.
    expect(
      collectInListEditedConcreteTasks("list-def", pending, ids, "list-def", { includeCompleted: true }),
    ).toEqual([]);
    // Provisional lists never trigger concrete rereads.
    expect(
      collectInListEditedConcreteTasks("pending:list:1", pending, ids, "list-def", {
        includeCompleted: false, updatedMin: new Date(T0),
      }),
    ).toEqual([]);
  });

  it("scopes pending task update/move/delete to their target list and ignores legacy cross-list moves", () => {
    const ids = makeResolver();
    const inListB = baseTask({ id: "t1", listId: "list-b", title: "Live in B", parentId: "p1" });
    const pending: PendingTasksRecord[] = [
      {
        id: 1,
        action: { kind: "updateTask", payload: { listId: "list-a", taskId: "t1", title: "Stale A edit" } },
      },
      {
        id: 2,
        action: {
          kind: "moveTask",
          payload: { sourceListId: "list-b", destinationListId: "list-c", taskId: "t1", parentId: null },
        },
      },
      {
        id: 3,
        action: { kind: "deleteTask", payload: { listId: "list-a", taskId: "t1" } },
      },
    ];

    const folded = foldTask("t1", inListB, pending, ids, "list-def", T0);
    expect(folded?.title).toBe("Live in B");
    expect(folded?.parentId).toBe("p1");
  });

  it("includes in-list concrete moves in collectInListEditedConcreteTasks only when updatedMin is set", () => {
    const ids = makeResolver();
    const pending: PendingTasksRecord[] = [
      {
        id: 1,
        action: {
          kind: "moveTask",
          payload: { sourceListId: "@default", destinationListId: "list-def", taskId: "t-moved", parentId: null },
        },
      },
      {
        id: 2,
        action: {
          kind: "moveTask",
          payload: { sourceListId: "list-def", destinationListId: "list-other", taskId: "t-cross", parentId: null },
        },
      },
    ];

    expect(
      collectInListEditedConcreteTasks("list-def", pending, ids, "list-def", { includeCompleted: false }),
    ).toEqual([]);
    expect(
      collectInListEditedConcreteTasks("list-def", pending, ids, "list-def", {
        includeCompleted: true, updatedMin: new Date(T0),
      }),
    ).toEqual(["t-moved"]);
  });

  it("detects conflicting earlier pending actions for out-of-order approval protection", () => {
    const ids = makeResolver();
    const pending: PendingTasksRecord[] = [
      {
        id: 1,
        action: { kind: "updateTask", payload: { listId: "@default", taskId: "t1", status: "completed" } },
      },
      {
        id: 2,
        action: { kind: "clearCompleted", payload: { listId: "list-def" } },
      },
      {
        id: 3,
        action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:1", title: "New" } },
      },
      {
        id: 4,
        action: { kind: "updateTask", payload: { listId: "list-def", taskId: "t2", title: "Other task" } },
      },
      {
        id: 5,
        action: { kind: "updateTask", payload: { listId: "list-def", taskId: "t2", status: "completed" } },
      },
      {
        id: 6,
        action: { kind: "deleteTask", payload: { listId: "list-def", taskId: "t2" } },
      },
      {
        id: 7,
        action: { kind: "updateTask", payload: { listId: "list-other", taskId: "t-other", title: "Independent" } },
      },
      {
        id: 8,
        action: {
          kind: "moveTask",
          payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t3", parentId: "p1" },
        },
      },
      {
        id: 9,
        action: { kind: "clearCompleted", payload: { listId: "list-def" } },
      },
    ];

    // clearCompleted (#2) must wait for earlier completion (#1) on @default === list-def.
    expect(findEarlierConflictingAction(2, pending[1]!.action, pending, ids, "list-def")).toBe(1);
    // createTask (#3) does not conflict with earlier update/clearCompleted.
    expect(findEarlierConflictingAction(3, pending[2]!.action, pending, ids, "list-def")).toBeUndefined();
    // Non-status title edit (#4) on a different task t2 does not conflict with t1 or clearCompleted.
    expect(findEarlierConflictingAction(4, pending[3]!.action, pending, ids, "list-def")).toBeUndefined();
    // Status change (#5) on t2 conflicts with earlier clearCompleted (#2).
    expect(findEarlierConflictingAction(5, pending[4]!.action, pending, ids, "list-def")).toBe(2);
    // deleteTask (#6) on t2 conflicts with earlier clearCompleted (#2) and t2 edits.
    expect(findEarlierConflictingAction(6, pending[5]!.action, pending, ids, "list-def")).toBe(2);
    // Unrelated list (#7) has no conflicts.
    expect(findEarlierConflictingAction(7, pending[6]!.action, pending, ids, "list-def")).toBeUndefined();
    // In-list move (#8) conflicts with earlier clearCompleted (#2), and later clearCompleted (#9)
    // conflicts with earlier in-list move (#8) when evaluated with only #8 pending.
    expect(findEarlierConflictingAction(8, pending[7]!.action, pending, ids, "list-def")).toBe(2);
    expect(findEarlierConflictingAction(9, pending[8]!.action, [pending[7]!], ids, "list-def")).toBe(8);
    // Creating a subtask under a task with a pending reopen must wait for the reopen first.
    const reopenParent: PendingTasksRecord = {
      id: 10,
      action: { kind: "updateTask", payload: { listId: "list-def", taskId: "p-hidden", status: "needsAction", reopen: true } },
    };
    const createUnderReopened: PendingTasksRecord = {
      id: 11,
      action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:9", parentId: "p-hidden", title: "Sub" } },
    };
    expect(findEarlierConflictingAction(11, createUnderReopened.action, [reopenParent], ids, "list-def")).toBe(10);
    // Earlier subtask/positioned createTask blocks approving a later clearCompleted out of order,
    // while root createTask stays independent and later createSubtask is not blocked by pending clear.
    const createSub: PendingTasksRecord = {
      id: 12,
      action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:10", parentId: "p-done", title: "Sub" } },
    };
    const createRoot: PendingTasksRecord = {
      id: 13,
      action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:11", title: "Root" } },
    };
    const laterClear: PendingTasksRecord = {
      id: 14,
      action: { kind: "clearCompleted", payload: { listId: "list-def" } },
    };
    const subtaskAfterClear: PendingTasksRecord = {
      id: 15,
      action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:12", parentId: "p-open", title: "Sub2" } },
    };
    expect(findEarlierConflictingAction(14, laterClear.action, [createSub], ids, "list-def")).toBe(12);
    expect(findEarlierConflictingAction(14, laterClear.action, [createRoot], ids, "list-def")).toBeUndefined();
    expect(findEarlierConflictingAction(15, subtaskAfterClear.action, [laterClear], ids, "list-def")).toBeUndefined();
    // Reopening a hidden sibling/parent must run before moving another task relative to it.
    const moveAfterReopened: PendingTasksRecord = {
      id: 16,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-other", afterTaskId: "p-hidden" } },
    };
    expect(findEarlierConflictingAction(16, moveAfterReopened.action, [reopenParent], ids, "list-def")).toBe(10);
    // Reordering a child while preserving a hidden parent (`parentId` omitted, parent in
    // `fromParentIds`) must also wait for the parent's queued `reopen()`.
    const reorderChildUnderReopenedParent: PendingTasksRecord = {
      id: 17,
      action: {
        kind: "moveTask",
        payload: {
          sourceListId: "list-def",
          destinationListId: "list-def",
          taskId: "t-child",
          fromParentIds: ["p-hidden"],
          afterTaskId: null,
        },
      },
    };
    expect(findEarlierConflictingAction(17, reorderChildUnderReopenedParent.action, [reopenParent], ids, "list-def")).toBe(10);
    // Moves targeting the same sibling position preserve submission order, while distinct parents stay independent.
    const moveAToTop: PendingTasksRecord = {
      id: 17,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-a", afterTaskId: null } },
    };
    const moveBToTop: PendingTasksRecord = {
      id: 18,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-b", afterTaskId: null } },
    };
    const moveCUnderP1: PendingTasksRecord = {
      id: 19,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-c", parentId: "p1", afterTaskId: null } },
    };
    const moveDUnderP2: PendingTasksRecord = {
      id: 20,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-d", parentId: "p2", afterTaskId: null } },
    };
    const moveEAfterA: PendingTasksRecord = {
      id: 21,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-e", afterTaskId: "t-a" } },
    };
    expect(findEarlierConflictingAction(18, moveBToTop.action, [moveAToTop], ids, "list-def")).toBe(17);
    expect(findEarlierConflictingAction(20, moveDUnderP2.action, [moveCUnderP1], ids, "list-def")).toBeUndefined();
    expect(findEarlierConflictingAction(21, moveEAfterA.action, [moveAToTop], ids, "list-def")).toBe(17);
    // Assigned top-level moveTaskManual never overlaps a subtask reorder under a parent.
    const moveAssignedTop: PendingTasksRecord = {
      id: 22,
      action: { kind: "moveTaskManual", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-docs", afterTaskId: null } },
    };
    expect(findEarlierConflictingAction(23, moveCUnderP1.action, [moveAssignedTop], ids, "list-def")).toBeUndefined();
    // Sibling-only reorder of P does not block creating a subtask under P, while reparenting P does.
    const createSubUnderA: PendingTasksRecord = {
      id: 24,
      action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:13", parentId: "t-a", title: "Sub" } },
    };
    const promoteAToRoot: PendingTasksRecord = {
      id: 25,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-a", parentId: null } },
    };
    expect(findEarlierConflictingAction(24, createSubUnderA.action, [moveAToTop], ids, "list-def")).toBeUndefined();
    expect(findEarlierConflictingAction(26, createSubUnderA.action, [promoteAToRoot], ids, "list-def")).toBe(25);
    // Reverse dependency: deleting or cross-list moving a referenced sibling/parent must wait for earlier action,
    // while sibling-only reorder of a parent stays independent of an earlier createSubtask.
    const deleteA: PendingTasksRecord = {
      id: 27,
      action: { kind: "deleteTask", payload: { listId: "list-def", taskId: "t-a" } },
    };
    const crossListMoveA: PendingTasksRecord = {
      id: 28,
      action: { kind: "moveTaskCrossList", payload: { sourceListId: "list-def", destinationListId: "list-other", taskId: "t-a", parentId: null } },
    };
    const reorderAAfterCreateSub: PendingTasksRecord = {
      id: 29,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-a", afterTaskId: null } },
    };
    expect(findEarlierConflictingAction(27, deleteA.action, [moveEAfterA], ids, "list-def")).toBe(21);
    expect(findEarlierConflictingAction(28, crossListMoveA.action, [moveEAfterA], ids, "list-def")).toBe(21);
    expect(findEarlierConflictingAction(27, deleteA.action, [createSubUnderA], ids, "list-def")).toBe(24);
    expect(findEarlierConflictingAction(28, crossListMoveA.action, [createSubUnderA], ids, "list-def")).toBe(24);
    expect(findEarlierConflictingAction(29, reorderAAfterCreateSub.action, [createSubUnderA], ids, "list-def")).toBeUndefined();
    // Explicit top-level reorder (`parentId: null`) stays independent of earlier createSubtask, and
    // moving a referenced parent INTO the destination list is not blocked by the reverse guard.
    const explicitTopReorderA: PendingTasksRecord = {
      id: 30,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-a", parentId: null, afterTaskId: "t-q" } },
    };
    const moveBIntoDef: PendingTasksRecord = {
      id: 31,
      action: { kind: "moveTaskCrossList", payload: { sourceListId: "list-other", destinationListId: "list-def", taskId: "t-a", parentId: null } },
    };
    expect(findEarlierConflictingAction(30, explicitTopReorderA.action, [createSubUnderA], ids, "list-def")).toBeUndefined();
    expect(findEarlierConflictingAction(31, moveBIntoDef.action, [createSubUnderA], ids, "list-def")).toBeUndefined();
    // Deleting a parent waits for earlier reparenting/cross-list moves that could rescue one of
    // its children (including when an intermediate reparent move is later rejected), while
    // unrelated deletes or top-level moves (including assigned task reorders) are not blocked.
    const moveChildToQ: PendingTasksRecord = {
      id: 31,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-child", fromParentIds: ["t-parent"], parentId: "t-q" } },
    };
    const possibleParents = collectPossibleSourceParents(
      "t-child", "list-def", "t-parent", [moveChildToQ], ids, "list-def",
    );
    expect(possibleParents).toEqual(["t-parent", "t-q"]);
    // Unions pre-validation candidate parents even if intermediate moves settle/reject mid-validation.
    expect(
      collectPossibleSourceParents("t-child", "list-def", "t-parent", [], ids, "list-def", ["t-parent", "t-q", "t-r"]),
    ).toEqual(["t-parent", "t-q", "t-r"]);
    const moveChildOut: PendingTasksRecord = {
      id: 32,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-child", fromParentIds: possibleParents, parentId: null } },
    };
    const deleteParent: PendingTasksRecord = {
      id: 33,
      action: { kind: "deleteTask", payload: { listId: "list-def", taskId: "t-parent" } },
    };
    const transferParentOut: PendingTasksRecord = {
      id: 33,
      action: { kind: "moveTaskCrossList", payload: { sourceListId: "list-def", destinationListId: "list-other", taskId: "t-parent", parentId: null } },
    };
    const deleteUnrelated: PendingTasksRecord = {
      id: 38,
      action: { kind: "deleteTask", payload: { listId: "list-def", taskId: "t-unrelated" } },
    };
    const assignedTopMove: PendingTasksRecord = {
      id: 39,
      action: { kind: "moveTaskManual", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-assigned", parentId: null } },
    };
    expect(findEarlierConflictingAction(33, deleteParent.action, [moveChildOut], ids, "list-def")).toBe(32);
    expect(findEarlierConflictingAction(33, transferParentOut.action, [moveChildOut], ids, "list-def")).toBe(32);
    // Cross-list parent transfer waits for earlier edits, deletes, and sibling reorders of its
    // subtasks (via `fromParentIds`), while remaining independent of unrelated tasks in the same list.
    const editChildInSource: PendingTasksRecord = {
      id: 30,
      action: { kind: "updateTask", payload: { listId: "list-def", taskId: "t-child", fromParentIds: ["t-parent"], title: "Updated" } },
    };
    const deleteChildInSource: PendingTasksRecord = {
      id: 30,
      action: { kind: "deleteTask", payload: { listId: "list-def", taskId: "t-child", fromParentIds: ["t-parent"] } },
    };
    const reorderChildInSource: PendingTasksRecord = {
      id: 30,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-child", fromParentIds: ["t-parent"], afterTaskId: null } },
    };
    const editUnrelatedInSource: PendingTasksRecord = {
      id: 30,
      action: { kind: "updateTask", payload: { listId: "list-def", taskId: "t-unrelated", fromParentIds: [], title: "Other" } },
    };
    const editOtherParentChild: PendingTasksRecord = {
      id: 30,
      action: { kind: "updateTask", payload: { listId: "list-def", taskId: "t-other-child", fromParentIds: ["t-q"], title: "Other" } },
    };
    const deleteUnknownAncestryInSource: PendingTasksRecord = {
      id: 30,
      action: { kind: "deleteTask", payload: { listId: "list-def", taskId: "t-child" } },
    };
    const clearNotesUnknownAncestryInSource: PendingTasksRecord = {
      id: 30,
      action: { kind: "updateTaskManual", payload: { listId: "list-def", taskId: "t-child", notes: null } },
    };
    expect(findEarlierConflictingAction(33, transferParentOut.action, [editChildInSource], ids, "list-def")).toBe(30);
    expect(findEarlierConflictingAction(33, transferParentOut.action, [deleteChildInSource], ids, "list-def")).toBe(30);
    expect(findEarlierConflictingAction(33, transferParentOut.action, [reorderChildInSource], ids, "list-def")).toBe(30);
    expect(findEarlierConflictingAction(33, transferParentOut.action, [deleteUnknownAncestryInSource], ids, "list-def")).toBe(30);
    expect(findEarlierConflictingAction(33, transferParentOut.action, [clearNotesUnknownAncestryInSource], ids, "list-def")).toBe(30);
    expect(findEarlierConflictingAction(33, transferParentOut.action, [editUnrelatedInSource], ids, "list-def")).toBeUndefined();
    expect(findEarlierConflictingAction(33, transferParentOut.action, [editOtherParentChild], ids, "list-def")).toBeUndefined();
    expect(findEarlierConflictingAction(38, deleteUnrelated.action, [moveChildOut], ids, "list-def")).toBeUndefined();
    expect(findEarlierConflictingAction(33, deleteParent.action, [assignedTopMove], ids, "list-def")).toBeUndefined();
    expect(findEarlierConflictingAction(33, deleteParent.action, [moveAToTop], ids, "list-def")).toBeUndefined();
    // Create-then-move and explicit-afterTaskId creates preserve slot order, while default later creates stay independent.
    const createNewRoot: PendingTasksRecord = {
      id: 34,
      action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:14", title: "New" } },
    };
    const moveExistingToTop: PendingTasksRecord = {
      id: 35,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", taskId: "t-existing", afterTaskId: null } },
    };
    const createAfterX: PendingTasksRecord = {
      id: 36,
      action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:15", title: "After X", afterTaskId: "t-a" } },
    };
    const createSecondDefaultRoot: PendingTasksRecord = {
      id: 37,
      action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:16", title: "Buy milk" } },
    };
    expect(findEarlierConflictingAction(35, moveExistingToTop.action, [createNewRoot], ids, "list-def")).toBe(34);
    expect(findEarlierConflictingAction(36, createAfterX.action, [moveEAfterA], ids, "list-def")).toBe(21);
    expect(findEarlierConflictingAction(37, createSecondDefaultRoot.action, [moveAssignedTop], ids, "list-def")).toBeUndefined();
    expect(findEarlierConflictingAction(37, createSecondDefaultRoot.action, [createNewRoot], ids, "list-def")).toBeUndefined();
    // hasPendingClearCompleted matches @default and concrete list IDs.
    expect(hasPendingClearCompleted("list-def", [laterClear], ids, "list-def")).toBe(true);
    expect(hasPendingClearCompleted("@default", [laterClear], ids, "list-def")).toBe(true);
    expect(hasPendingClearCompleted("list-other", [laterClear], ids, "list-def")).toBe(false);
    // pendingCreatedTaskIds scopes to the requested list when listId is supplied.
    const createInOther: PendingTasksRecord = {
      id: 38,
      action: { kind: "createTask", payload: { listId: "list-other", provisionalTaskId: "pending:task:17", title: "Other" } },
    };
    const createInDefaultAlias: PendingTasksRecord = {
      id: 39,
      action: { kind: "createTask", payload: { listId: "@default", provisionalTaskId: "pending:task:18", title: "DefAlias" } },
    };
    expect(pendingCreatedTaskIds([createNewRoot, createInOther, createInDefaultAlias], ids, "list-def", "list-def"))
      .toEqual(["pending:task:14", "pending:task:18"]);
    expect(pendingCreatedTaskIds([createNewRoot, createInOther, createInDefaultAlias], ids, "list-other", "list-def"))
      .toEqual(["pending:task:17"]);
  });
});
