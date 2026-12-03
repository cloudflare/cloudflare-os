import { Button, Input, InputArea } from "@cloudflare/kumo";
import { useState } from "react";
import type { ContextMemory } from "../../src/context-types";

type MemoryEntryFormProps = {
  limits: ContextMemory["limits"];
  /** Whether the form asks for a key. An entry being changed keeps the one it has. */
  asksForKey: boolean;
  initialKey?: string;
  initialText: string;
  submitLabel: string;
  /**
   * Saves the entry. `key` is undefined when the form asked for one and it was left blank.
   * Rejects with the message to show under the text.
   */
  onSubmit: (text: string, key: string | undefined) => Promise<void>;
  onCancel: () => void;
  /** Called whenever the draft text changes so the parent can preserve it if the row unmounts. */
  onTextChange?: (text: string) => void;
};

/**
 * The text of one Memory entry, and its key when the entry is new. It is no `<form>`: the app's
 * frame is sandboxed without `allow-forms`, where a browser submits none and fires no submit
 * event. The button's click saves, and Enter in the one-line field.
 */
export const MemoryEntryForm = ({
  limits,
  asksForKey,
  initialKey = "",
  initialText,
  submitLabel,
  onSubmit,
  onCancel,
  onTextChange,
}: MemoryEntryFormProps) => {
  const [key, setKey] = useState(initialKey);
  const [text, setText] = useState(initialText);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const over = text.length - limits.entryLength;
  const savable = text.trim() !== "" && over <= 0;

  const submit = async () => {
    if (saving || !savable) return;
    setSaving(true);
    setError(null);
    try {
      await onSubmit(text, asksForKey ? key.trim() || undefined : undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The entry could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {asksForKey && (
        <Input
          label="Key"
          required={false}
          value={key}
          maxLength={limits.keyLength}
          onChange={(event) => setKey(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
              void submit();
            }
          }}
          placeholder="units"
          description="A short name for the entry: lower-case letters, digits and hyphens. Leave it blank to name the entry from its text."
          className="w-full font-mono"
        />
      )}
      <InputArea
        label="Text"
        value={text}
        onValueChange={(value) => {
          setText(value);
          setError(null);
          onTextChange?.(value);
        }}
        autoResize
        minRows={2}
        maxRows={10}
        placeholder="Prefers metric units"
        variant={over > 0 || error ? "error" : "default"}
        error={over > 0
          ? `${over.toLocaleString()} over the ${limits.entryLength.toLocaleString()}-character limit for one entry`
          : error ?? undefined}
        description={`${text.length.toLocaleString()} of ${limits.entryLength.toLocaleString()} characters`}
        className="w-full"
      />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="primary"
          loading={saving}
          disabled={!savable}
          onClick={() => void submit()}
        >
          {submitLabel}
        </Button>
      </div>
    </div>
  );
};
