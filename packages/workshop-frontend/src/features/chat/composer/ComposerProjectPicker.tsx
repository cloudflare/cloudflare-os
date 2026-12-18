import { Combobox } from "@cloudflare/kumo";
import { CaretDown } from "@phosphor-icons/react";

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

const triggerClass =
  "inline-flex h-10 min-w-0 max-w-[110px] flex-shrink items-center gap-1.5 rounded-lg px-2 text-[14px] leading-5 text-kumo-subtle sm:h-8 sm:max-w-[200px] sm:text-[13px]";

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
        className={`group cursor-pointer transition-[background-color,color] duration-150 ease-out hover:bg-kumo-tint hover:text-kumo-default focus-visible:bg-kumo-tint focus-visible:text-kumo-default focus-visible:outline-none data-[popup-open]:bg-kumo-tint data-[popup-open]:text-kumo-default ${triggerClass}`}
      >
        <span className="min-w-0 truncate">{current.title}</span>
        <CaretDown
          size={12}
          weight="bold"
          className="flex-shrink-0 text-kumo-inactive transition-transform duration-150 ease-out group-data-[popup-open]:rotate-180"
        />
      </Combobox.Trigger>
      <Combobox.Content align="end" className="w-72 text-[13px]">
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
