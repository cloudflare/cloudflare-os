import type { RpcTarget } from "cloudflare:workers";
import type {
  Cursor, GoogleTask, GoogleTaskList, GoogleTaskListInfo, GoogleTaskPosition,
} from "./task-list-types";
export type * from "./task-list-types";

/**
 * Session bound to the connected Google account's Google Tasks.
 *
 * Dispose returned {@link GoogleTaskList}, {@link GoogleTask}, and {@link Cursor} capabilities
 * when finished.
 */
export interface GoogleTasksSession extends RpcTarget {
  /** List all task lists belonging to the connected account. */
  listLists(): Promise<Cursor<GoogleTaskListInfo>>;

  /** Open the connected account's default task list. */
  getDefaultList(): Promise<GoogleTaskList>;

  /** Open a task list by its ID. */
  getList(listId: string): Promise<GoogleTaskList>;

  /**
   * Create a new task list (1-1024 characters; must not be empty or whitespace-only) and return a
   * capability for it.
   */
  createList(title: string): Promise<GoogleTaskList>;

  /**
   * Delete a task list and all of its tasks.
   *
   * Throws for the account's default task list, which cannot be deleted. If the list contains
   * tasks assigned from Google Docs or Google Chat Spaces, the original tasks in those surfaces
   * are deleted as well.
   */
  deleteList(listId: string): Promise<void>;

  /**
   * Move a task (and any of its subtasks) from one task list to another, optionally setting its
   * parent and sibling position in the destination list.
   *
   * `await moveTask()` resolves once the move is submitted for approval; cross-list moves are
   * not simulated locally. After the move is approved and applied, reopen the task in the
   * destination list with `destinationList.getTask(taskId)` (its task ID is preserved).
   */
  moveTask(
    sourceListId: string,
    taskId: string,
    destinationListId: string,
    position?: GoogleTaskPosition,
  ): Promise<void>;
}
