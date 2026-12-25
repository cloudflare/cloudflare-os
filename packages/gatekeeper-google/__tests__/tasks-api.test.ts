import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GoogleTasksApi, TasksApiError, nextCalendarDate, normalizeListTasksOptions,
  taskMatchesListOptions, validateCalendarDate, validateNotes, validateTaskId,
  validateTaskListId, validateTitle,
} from "../src/tasks-api";
import type { GoogleTaskInfo } from "../src/task-list-types";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tasks-api validators and date math", () => {
  it("validates titles and notes bounds and rejects whitespace-only titles", () => {
    expect(validateTitle("  Keep leading spaces  ")).toBe("  Keep leading spaces  ");
    expect(() => validateTitle("")).toThrow(/empty/);
    expect(() => validateTitle("   \t\n  ")).toThrow(/empty/);
    expect(() => validateTitle("x".repeat(1025))).toThrow(/1024/);

    expect(validateNotes("")).toBe("");
    expect(validateNotes("line 1\nline 2")).toBe("line 1\nline 2");
    expect(() => validateNotes("n".repeat(8193))).toThrow(/8192/);
  });

  it("validates YYYY-MM-DD calendar dates including leap years and computes next day", () => {
    expect(validateCalendarDate("2024-02-29", "due")).toBe("2024-02-29");
    expect(() => validateCalendarDate("2025-02-29", "due")).toThrow(/calendar date/);
    expect(() => validateCalendarDate("2026-04-31", "due")).toThrow(/calendar date/);
    expect(() => validateCalendarDate("2026-12-08T10:00:00Z", "due")).toThrow(/YYYY-MM-DD/);

    expect(nextCalendarDate("2026-12-31")).toBe("2027-01-01");
    expect(nextCalendarDate("2024-02-28")).toBe("2024-02-29");
    expect(nextCalendarDate("2025-02-28")).toBe("2025-03-01");
  });

  it("rejects malformed list and task IDs", () => {
    expect(validateTaskListId("MTIzNDU6MDow")).toBe("MTIzNDU6MDow");
    expect(validateTaskId("task_1-2.3")).toBe("task_1-2.3");
    for (const bad of ["", ".", "..", "a/b", "a?b", "a#b", "has space", "a\u0001b", "a\u007fb", "x".repeat(257)]) {
      expect(() => validateTaskListId(bad), bad).toThrow();
      expect(() => validateTaskId(bad), bad).toThrow();
    }
  });
});

describe("normalizeListTasksOptions and taskMatchesListOptions", () => {
  it("defaults includeCompleted to false and includeAssigned to true, and handles completedMin/Max", () => {
    expect(normalizeListTasksOptions()).toEqual({
      includeCompleted: false,
      includeAssigned: true,
      maxResults: 100,
    });

    const withCompletedMin = normalizeListTasksOptions({ completedMin: new Date("2026-12-01T00:00:00Z") });
    expect(withCompletedMin.includeCompleted).toBe(true);

    expect(() => normalizeListTasksOptions({
      includeCompleted: false,
      completedMin: new Date("2026-12-01T00:00:00Z"),
    })).toThrow(/includeCompleted/);

    expect(() => normalizeListTasksOptions({
      dueMin: "2026-12-10",
      dueMax: "2026-12-09",
    })).toThrow(/dueMin/);

    expect(() => normalizeListTasksOptions({
      completedMin: new Date("2026-12-10T00:00:00Z"),
      completedMax: new Date("2026-12-09T00:00:00Z"),
    })).toThrow(/completedMin/);
  });

  it("applies inclusive [dueMin, dueMax] and half-open [completedMin, completedMax) matching", () => {
    const baseTask: GoogleTaskInfo = {
      id: "t1",
      listId: "l1",
      title: "Demo",
      status: "completed",
      due: "2026-12-11",
      completedAt: new Date("2026-12-11T12:00:00.000Z"),
      updated: new Date("2026-12-11T12:00:00.000Z"),
      position: "00000000000000000001",
    };

    expect(taskMatchesListOptions(baseTask, normalizeListTasksOptions({
      includeCompleted: true, dueMin: "2026-12-11", dueMax: "2026-12-11",
    }))).toBe(true);
    expect(taskMatchesListOptions(baseTask, normalizeListTasksOptions({
      includeCompleted: true, dueMin: "2026-12-12",
    }))).toBe(false);
    expect(taskMatchesListOptions(baseTask, normalizeListTasksOptions({
      includeCompleted: true, dueMax: "2026-12-10",
    }))).toBe(false);

    // completedMin is inclusive, completedMax is strictly exclusive
    expect(taskMatchesListOptions(baseTask, normalizeListTasksOptions({
      completedMin: new Date("2026-12-11T12:00:00.000Z"),
      completedMax: new Date("2026-12-11T12:00:00.001Z"),
    }))).toBe(true);
    expect(taskMatchesListOptions(baseTask, normalizeListTasksOptions({
      completedMax: new Date("2026-12-11T12:00:00.000Z"),
    }))).toBe(false);

    // Assigned tasks excluded when includeAssigned: false
    const assignedTask: GoogleTaskInfo = {
      ...baseTask,
      status: "needsAction",
      assignment: { surface: "document", driveFileId: "doc-1" },
    };
    expect(taskMatchesListOptions(assignedTask, normalizeListTasksOptions({ includeAssigned: false }))).toBe(false);
    expect(taskMatchesListOptions(assignedTask, normalizeListTasksOptions({ includeAssigned: true }))).toBe(true);
  });
});

describe("GoogleTasksApi HTTP translation", () => {
  it("translates inclusive dueMax to next-day UTC midnight and sets showCompleted+showHidden together", async () => {
    const requests: URL[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      requests.push(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url));
      return json({
        items: [{
          id: "t1",
          title: "Pay rent",
          status: "completed",
          due: "2026-12-11T00:00:00.000Z",
          completed: "2026-12-11T09:00:00.000Z",
          updated: "2026-12-11T09:00:00.000Z",
          hidden: true,
          etag: "\"e1\"",
        }],
      });
    });

    const api = new GoogleTasksApi(async () => "token-1");
    const page = await api.listTasks("list-1", normalizeListTasksOptions({
      includeCompleted: true,
      dueMin: "2026-12-11",
      dueMax: "2026-12-11",
    }));

    expect(requests).toHaveLength(1);
    const params = requests[0]!.searchParams;
    expect(params.get("showCompleted")).toBe("true");
    expect(params.get("showHidden")).toBe("true");
    expect(params.get("showAssigned")).toBe("true");
    expect(params.get("dueMin")).toBe("2026-12-11T00:00:00.000Z");
    expect(params.get("dueMax")).toBe("2026-12-12T00:00:00.000Z");
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.info.due).toBe("2026-12-11");
    expect(page.items[0]!.info.hidden).toBe(true);
    expect(page.items[0]!.etag).toBe("\"e1\"");
  });

  it("forwards If-Match header and serializes null clears on patchTask", async () => {
    let seenHeaders: Headers | undefined;
    let seenBody: unknown;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      seenHeaders = new Headers(init?.headers);
      seenBody = JSON.parse(String(init?.body));
      return json({
        id: "t1",
        title: "Updated",
        status: "needsAction",
        updated: "2026-12-11T10:00:00.000Z",
        etag: "\"e2\"",
      });
    });

    const api = new GoogleTasksApi(async () => "token-1");
    await api.patchTask("list-1", "t1", { notes: null, due: null, status: "needsAction" }, "\"e1\"");

    expect(seenHeaders?.get("If-Match")).toBe("\"e1\"");
    expect(seenBody).toEqual({ notes: null, due: null, status: "needsAction" });
  });

  it("throws opaque TasksApiError without leaking raw provider error prose", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({
      error: {
        code: 412,
        status: "FAILED_PRECONDITION",
        message: "Secret task title 'Quarterly Layoffs' did not match ETag",
        details: [{ reason: "ETAG_MISMATCH" }],
      },
    }, 412));

    const api = new GoogleTasksApi(async () => "token-1");
    let caught: unknown;
    try {
      await api.patchTask("list-1", "t1", { title: "New" }, "\"stale\"");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TasksApiError);
    const err = caught as TasksApiError;
    expect(err.status).toBe(412);
    expect(err.isPreconditionFailed).toBe(true);
    expect(err.rpcCode).toBe("FAILED_PRECONDITION");
    expect(err.reasons).toEqual(["ETAG_MISMATCH"]);
    expect(err.providerErrorRead).toBe(true);
    expect(err.message).not.toContain("Quarterly Layoffs");
  });

  it("treats only HTTP 412 as a stale ETag", () => {
    expect(new TasksApiError(412, "tasks.move", undefined, ["conditionNotMet"]).isPreconditionFailed).toBe(true);
    expect(new TasksApiError(400, "tasks.patch", "FAILED_PRECONDITION").isPreconditionFailed).toBe(false);
  });

  it("bounds oversized error bodies without failing to throw TasksApiError", async () => {
    const huge = JSON.stringify({ error: { status: "INTERNAL", message: "x".repeat(200_000) } });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(huge, { status: 500, headers: { "Content-Type": "application/json" } }),
    );

    const api = new GoogleTasksApi(async () => "token-1");
    let caught: unknown;
    try {
      await api.listTaskLists();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TasksApiError);
    const err = caught as TasksApiError;
    expect(err.status).toBe(500);
    expect(err.providerErrorRead).toBe(false);
  });
});
