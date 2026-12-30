import { Autocomplete, Field, h, Notice, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type {
  TasksConfiguratorMode, TasksConfiguratorRpc, TasksConfiguratorValues,
} from "./tasks-configurator-types";

// Must mirror GOOGLE_TASKS_RESOURCE.urlPattern and GOOGLE_TASK_LIST_RESOURCE.urlPattern in
// resources.ts: this module is transpiled on its own and cannot import runtime code from there.
const TASKS_ACCOUNT_PATTERN = "https://tasks.google.com/#";
const TASK_LIST_PATTERN = "https://tasks.google.com/#list/:listId";

function allowsAccount(accepted: readonly string[] | undefined): boolean {
  return accepted === undefined || accepted.includes(TASKS_ACCOUNT_PATTERN);
}

function allowsList(accepted: readonly string[] | undefined): boolean {
  return accepted === undefined || accepted.includes(TASK_LIST_PATTERN);
}

function selectedMode(
  values: TasksConfiguratorValues,
  accepted: readonly string[] | undefined,
): TasksConfiguratorMode | null {
  // Never coerce an explicit or URL-seeded mode into the other scope: a requested single-list
  // binding must stay blocked until `task-list` is granted rather than widening to `tasks-account`.
  if (values.mode === "list" || values.mode === "account") return values.mode;
  // Default unset mode to the narrower single-list scope when allowed; never auto-ready
  // account-wide access when `task-list` is absent (e.g. a type-only `task-list` request on an
  // account holding only `tasks-account`).
  if (allowsList(accepted)) return "list";
  return null;
}

function isValidConcreteListId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value !== "@default" &&
    !/[\s/?#]/.test(value);
}

async function resolveSuggestedListId(
  rawId: string,
  ui: TasksConfiguratorRpc,
): Promise<string | undefined> {
  if (rawId === "@default") return ui.getDefaultTaskListId();
  if (!isValidConcreteListId(rawId)) return undefined;
  return await ui.hasTaskList(rawId) ? rawId : undefined;
}

export default {
  initial: { mode: null, listId: null },

  async initialValuesFromResourceUrl({ resourceUrl, ui }) {
    if (!URL.canParse(resourceUrl)) return {};
    const parsed = new URL(resourceUrl);
    if (parsed.protocol !== "https:" || parsed.hostname !== "tasks.google.com") return {};
    if (parsed.pathname !== "/" || parsed.search !== "") return {};

    if (parsed.hash === "" || parsed.hash === "#") {
      return { mode: "account", listId: null };
    }
    if (parsed.hash.startsWith("#list/")) {
      let rawId: string;
      try {
        rawId = decodeURIComponent(parsed.hash.slice("#list/".length));
      } catch {
        return { mode: "list", listId: null };
      }
      // A failed lookup leaves the list for the user to choose, without falling back to all lists.
      const listId = await resolveSuggestedListId(rawId, ui).catch(() => undefined);
      return { mode: "list", listId: listId ?? null };
    }
    return {};
  },
  isReady({ values, acceptedResourceUrlPatterns }) {
    const mode = selectedMode(values, acceptedResourceUrlPatterns);
    if (mode === "account") {
      return allowsAccount(acceptedResourceUrlPatterns);
    }
    if (mode === "list") {
      return allowsList(acceptedResourceUrlPatterns) && isValidConcreteListId(values.listId);
    }
    return false;
  },

  resourceUrl({ values, acceptedResourceUrlPatterns }) {
    const mode = selectedMode(values, acceptedResourceUrlPatterns);
    if (mode === null) {
      throw new Error("Choose an access scope before connecting.");
    }
    if (mode === "account") {
      if (!allowsAccount(acceptedResourceUrlPatterns)) {
        throw new Error("Grant access to all Google Tasks lists first, or choose one task list.");
      }
      return TASKS_ACCOUNT_PATTERN;
    }
    if (!allowsList(acceptedResourceUrlPatterns)) {
      throw new Error("Grant access to Google Task List before connecting a single list.");
    }
    if (!isValidConcreteListId(values.listId)) {
      throw new Error("Choose a task list.");
    }
    return `https://tasks.google.com/#list/${encodeURIComponent(values.listId)}`;
  },

  render({ values, setValues, ui, acceptedResourceUrlPatterns }) {
    const canAccount = allowsAccount(acceptedResourceUrlPatterns);
    const canList = allowsList(acceptedResourceUrlPatterns);
    const mode = selectedMode(values, acceptedResourceUrlPatterns);
    const blockedList = mode === "list" && !canList;
    const blockedAccount = mode === "account" && !canAccount;
    const scopeOptions = [
      ...(canAccount ? [{
        value: "account",
        title: "All task lists",
        description: "Read, organize, create, rename, and delete task lists across your Google Tasks account.",
      }] : []),
      ...(canList ? [{
        value: "list",
        title: "One task list",
        description: "Limit this connection to a single task list and its tasks.",
      }] : []),
    ];

    return <Section>
      {blockedList && <Notice>
        Grant access to Google Task List above before connecting an individual task list.
      </Notice>}
      {mode === null && canAccount && !canList && <Notice>
        Grant access to Google Task List above to connect one list, or explicitly choose All task lists below.
      </Notice>}
      {blockedAccount && <Notice>
        Grant access to Google Tasks above before connecting all task lists.
      </Notice>}
      {canAccount && <Field
        label="Access scope"
        description={canList
          ? "Choose whether this connection can access all of your task lists or one selected list."
          : "Confirm granting access to all task lists across your Google Tasks account."}
      >
        <RadioCards
          value={mode}
          options={scopeOptions}
          onChange={nextMode => {
            if (nextMode !== "account" && nextMode !== "list") return;
            setValues({ mode: nextMode, ...(nextMode === "account" ? { listId: null } : {}) });
          }}
        />
      </Field>}
      {mode === "list" && canList && <Field
        label="Task list"
        description="Choose the task list this connection can read and manage."
      >
        <Autocomplete
          name="listId"
          value={values.listId}
          placeholder="Search task lists..."
          loadOptions={query => ui.listTaskLists(query)}
          onChange={listId => setValues({ mode: "list", listId })}
        />
      </Field>}
    </Section>;
  },
} satisfies ConfiguratorUISpec<TasksConfiguratorRpc, TasksConfiguratorValues>;
