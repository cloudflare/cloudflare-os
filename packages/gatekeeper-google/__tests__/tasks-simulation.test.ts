import { describe, expect, it } from "vitest";
import type { GoogleTaskInfo, GoogleTaskListInfo } from "../src/task-list-types";
import { taskMatchesListOptions } from "../src/tasks-api";
import {
  canonicalListId, collectInListEditedConcreteTasks,
  createListSimulationStore, createListSimulationView, createTaskSimulationStore,
  createTaskSimulationView, foldTask, foldTaskList,
  hasPendingClearCompleted, isListPendingDeleted, pendingCreatedListIds, pendingCreatedTaskIds,
  pendingReferencesDefaultList, tasksMovedOutFrom, type MoveTaskPayload, type PendingTasksRecord,
  type TasksIdResolver,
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

  it("scopes pending clears and creates to a list, matching @default", () => {
    const ids = makeResolver();
    const clear: PendingTasksRecord = {
      id: 1,
      action: { kind: "clearCompleted", payload: { listId: "list-def" } },
    };
    expect(hasPendingClearCompleted("list-def", [clear], ids, "list-def")).toBe(true);
    expect(hasPendingClearCompleted("@default", [clear], ids, "list-def")).toBe(true);
    expect(hasPendingClearCompleted("list-other", [clear], ids, "list-def")).toBe(false);
    const creates: PendingTasksRecord[] = [
      { id: 2, action: { kind: "createTask", payload: { listId: "list-def", provisionalTaskId: "pending:task:14", title: "New" } } },
      { id: 3, action: { kind: "createTask", payload: { listId: "list-other", provisionalTaskId: "pending:task:17", title: "Other" } } },
      { id: 4, action: { kind: "createTask", payload: { listId: "@default", provisionalTaskId: "pending:task:18", title: "DefAlias" } } },
    ];
    expect(pendingCreatedTaskIds(creates, ids, "list-def", "list-def")).toEqual(["pending:task:14", "pending:task:18"]);
    expect(pendingCreatedTaskIds(creates, ids, "list-other", "list-def")).toEqual(["pending:task:17"]);
  });

  it("lists the tasks a list or parent delete expects to have been moved out, by each task's last move", () => {
    const ids = makeResolver();
    const move = (id: number, payload: Partial<MoveTaskPayload> & { taskId: string }): PendingTasksRecord => ({
      id,
      action: { kind: "moveTask", payload: { sourceListId: "list-def", destinationListId: "list-def", ...payload } },
    });
    const crossList = (id: number, payload: MoveTaskPayload): PendingTasksRecord => ({
      id,
      action: { kind: "moveTaskCrossList", payload },
    });
    const pending: PendingTasksRecord[] = [
      move(1, { taskId: "t-top", parentId: null }),
      move(2, { taskId: "t-back", parentId: "t-other" }),
      move(3, { taskId: "t-back", parentId: "t-p" }),
      move(4, { taskId: "t-reorder", afterTaskId: null }),
      move(5, { taskId: "t-elsewhere", sourceListId: "list-other", destinationListId: "list-other", parentId: null }),
      move(6, { taskId: "t-p", parentId: null }),
      crossList(7, { taskId: "t-away", sourceListId: "@default", destinationListId: "list-other" }),
      move(8, { taskId: "t-sibling", parentId: "t-other" }),
      crossList(9, { taskId: "t-home", sourceListId: "list-def", destinationListId: "list-other" }),
      crossList(10, { taskId: "t-home", sourceListId: "list-other", destinationListId: "@default", parentId: "t-p" }),
      crossList(11, { taskId: "t-in", sourceListId: "list-other", destinationListId: "list-def" }),
      // Put under t-leaver (and one under that), which then leaves the list and takes them along.
      move(12, { taskId: "t-kid", parentId: "t-leaver" }),
      move(13, { taskId: "t-grandkid", parentId: "t-kid" }),
      crossList(14, { taskId: "t-leaver", sourceListId: "list-def", destinationListId: "list-other" }),
    ];
    expect(tasksMovedOutFrom("list-def", "t-p", pending, ids, "list-def"))
      .toEqual(["t-top", "t-away", "t-sibling", "t-kid", "t-grandkid", "t-leaver"]);
    expect(tasksMovedOutFrom("@default", undefined, pending, ids, "list-def"))
      .toEqual(["t-away", "t-kid", "t-grandkid", "t-leaver"]);
  });
});
