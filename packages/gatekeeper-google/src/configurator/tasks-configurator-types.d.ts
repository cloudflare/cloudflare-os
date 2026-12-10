import type { ConfiguratorOption } from "./configurator-option";
export type { ConfiguratorOption };

export type TasksConfiguratorMode = "account" | "list";

export type TasksConfiguratorValues = {
  mode?: TasksConfiguratorMode | null;
  listId?: string | null;
};

export interface TasksConfiguratorRpc {
  /** List the connected account's task lists matching `query`. */
  listTaskLists(query: string): Promise<ConfiguratorOption[]>;

  /** Return whether the connected account has a task list with the exact concrete ID. */
  hasTaskList(listId: string): Promise<boolean>;

  /** Resolve the connected account's default task list (`@default`) to its stable concrete ID. */
  getDefaultTaskListId(): Promise<string>;
}
