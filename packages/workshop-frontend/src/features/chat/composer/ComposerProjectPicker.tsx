import { Combobox } from "@cloudflare/kumo";
import { CaretDown } from "@phosphor-icons/react";
import { composerChooserClass, composerChooserTriggerClass } from "./composerChooser";

/** A project a new chat can start in: a workspace, by id, under the title the sidebar shows. */
export type ComposerProjectOption = { id: string; title: string };

/**
 * The project the composer's chat is in. Only a new chat may choose it, from `projects` or "No
 * project" (null), which starts the chat in a workspace made for it; without `onProjectChange`
 * it is shown read-only, under `title`.
 */
export type ComposerProject =
  | {
    projects: readonly ComposerProjectOption[];
    selected: ComposerProjectOption | null;
    onProjectChange: (projectId: string | null) => void;
  }
  | { title: string };

const NO_PROJECT = { id: "", title: "No project" } as const;

const triggerClass = `max-w-[200px] flex-shrink ${composerChooserClass}`;

export const ComposerProjectPicker = (project: ComposerProject) => {
  if (!("onProjectChange" in project)) {
    return (
      <span aria-label={`Project: ${project.title}`} className={triggerClass}>
        <span className="min-w-0 truncate">{project.title}</span>
      </span>
    );
  }

  const { projects, selected, onProjectChange } = project;
  const items: ComposerProjectOption[] = [NO_PROJECT, ...projects];
  const current = selected ?? NO_PROJECT;

  return (
    <Combobox<ComposerProjectOption>
      items={items}
      value={current}
      onValueChange={(next) => {
        if (next && next.id !== current.id) onProjectChange(next.id || null);
      }}
      itemToStringLabel={(item) => item.title}
      isItemEqualToValue={(item, value) => item.id === value.id}
    >
      <Combobox.Trigger
        aria-label={`Project: ${current.title}`}
        className={`${triggerClass} ${composerChooserTriggerClass}`}
      >
        <span className="min-w-0 truncate">{current.title}</span>
        <CaretDown size={10} weight="bold" className="flex-shrink-0 opacity-60" />
      </Combobox.Trigger>
      <Combobox.Content align="start" className="w-72 text-[13px]">
        <Combobox.Input placeholder="Search projects" className="text-[13px]" />
        <Combobox.Empty>No project matches.</Combobox.Empty>
        <Combobox.List>
          {(item: ComposerProjectOption) => (
            <Combobox.Item key={item.id} value={item} className="!py-1 text-[13px]">
              <span className={`block truncate ${item.id ? "" : "text-kumo-subtle"}`}>
                {item.title}
              </span>
            </Combobox.Item>
          )}
        </Combobox.List>
      </Combobox.Content>
    </Combobox>
  );
};
