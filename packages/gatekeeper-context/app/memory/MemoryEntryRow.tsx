import { Banner, Button, Text, useKumoToastManager } from "@cloudflare/kumo";
import { PencilSimple, TrashIcon, Warning } from "@phosphor-icons/react";
import { useState } from "react";
import type {
  ContextMemory, ContextMemoryChange, ContextMemoryEntry,
} from "../../src/context-types";
import { useContextApi } from "../bridge";
import { MemoryEntryForm } from "./MemoryEntryForm";

type MemoryEntryRowProps = {
  entry: ContextMemoryEntry;
  limits: ContextMemory["limits"];
  /** The list after a change made here, or as a change that found a conflict left it. */
  onChanged: (memory: ContextMemory) => void;
  /** The entry was removed elsewhere while its text was being changed; `text` is the unsaved edit. */
  onRemovedElsewhere: (text: string) => void;
  /** Reports the latest unsaved edit text while editing, or null once editing closes. */
  onEditDraft?: (text: string | null) => void;
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** One Memory entry: its key, text and date, and the controls to change or remove it. */
export const MemoryEntryRow = ({
  entry,
  limits,
  onChanged,
  onRemovedElsewhere,
  onEditDraft,
}: MemoryEntryRowProps) => {
  const context = useContextApi();
  const toasts = useKumoToastManager();
  // The change the owner has open, with the revision of the entry as they were shown it: when
  // they began, or when a conflict last showed them the entry. The write names that revision and
  // not the newest in the list, so it never replaces or removes a version they did not see.
  const [change, setChange] = useState<{ kind: "edit" | "remove"; revision: string } | null>(null);
  // Set when a change here found that the entry had changed elsewhere, so it was not written.
  const [conflict, setConflict] = useState<"edit" | "remove" | null>(null);
  const [removing, setRemoving] = useState(false);

  const save = async (text: string, revision: string) => {
    const { applied, memory }: ContextMemoryChange =
      await context.updateMemoryEntry(entry.key, text, revision);
    const current = memory.entries.find((candidate) => candidate.key === entry.key);
    if (applied) {
      setConflict(null);
      setChange(null);
      onEditDraft?.(null);
      onChanged(memory);
    } else if (current) {
      // The form stays open over the entry as it is now, which the next save replaces.
      setConflict("edit");
      setChange({ kind: "edit", revision: current.revision });
      onChanged(memory);
    } else {
      onEditDraft?.(null);
      onChanged(memory);
      onRemovedElsewhere(text);
    }
  };

  const remove = async (revision: string) => {
    if (removing) return;
    setRemoving(true);
    try {
      const { applied, memory }: ContextMemoryChange =
        await context.removeMemoryEntries([{ key: entry.key, revision }]);
      setConflict(applied ? null : "remove");
      setChange(null);
      onChanged(memory);
    } catch (error) {
      toasts.add({
        title: error instanceof Error ? error.message : "The entry could not be removed.",
        variant: "error",
      });
    } finally {
      setRemoving(false);
    }
  };

  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      {conflict && (
        <Banner
          variant="alert"
          size="sm"
          icon={<Warning weight="fill" />}
          title="This entry changed somewhere else"
          description={conflict === "edit"
            ? "Your change was not saved. The entry is shown below as it is now. Save again to replace it with your text."
            : "It was not removed. Check what it says now, and remove it again if you still want to."}
        />
      )}
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <Text variant="mono" DANGEROUS_className="break-all">{entry.key}</Text>
            <Text variant="secondary" size="xs" as="time">
              {dateFormat.format(entry.updated)}
            </Text>
          </div>
          {/* The form holds the text while it is edited. A conflict shows what it would replace. */}
          {(change?.kind !== "edit" || conflict === "edit") && (
            <Text size="sm" DANGEROUS_className="mt-1 whitespace-pre-wrap break-words">
              {entry.text}
            </Text>
          )}
        </div>
        {change === null && (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              aria-label={`Edit ${entry.key}`}
              icon={<PencilSimple size={16} />}
              onClick={() => {
                setChange({ kind: "edit", revision: entry.revision });
                onEditDraft?.(entry.text);
              }}
            />
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              aria-label={`Remove ${entry.key}`}
              icon={<TrashIcon size={16} />}
              onClick={() => setChange({ kind: "remove", revision: entry.revision })}
            />
          </div>
        )}
      </div>
      {change?.kind === "remove" && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Text variant="secondary" size="sm" DANGEROUS_className="mr-auto">
            Remove this entry? Chats that already loaded it keep it.
          </Text>
          <Button variant="secondary" size="sm" disabled={removing} onClick={() => setChange(null)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            size="sm"
            loading={removing}
            onClick={() => void remove(change.revision)}
          >
            Remove
          </Button>
        </div>
      )}
      {change?.kind === "edit" && (
        <MemoryEntryForm
          limits={limits}
          asksForKey={false}
          initialText={entry.text}
          submitLabel="Save"
          onSubmit={(text) => save(text, change.revision)}
          onTextChange={(text) => onEditDraft?.(text)}
          onCancel={() => {
            setConflict(null);
            setChange(null);
            onEditDraft?.(null);
          }}
        />
      )}
    </li>
  );
};
