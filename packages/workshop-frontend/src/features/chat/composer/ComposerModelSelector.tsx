import { DropdownMenu } from "@cloudflare/kumo";
import { CaretDown, Check } from "@phosphor-icons/react";
import type { AiChatAuthorInfo } from "@gadgets/workshop-shared/api";
import { composerChooserClass, composerChooserTriggerClass } from "./composerChooser";

/**
 * The composer's model, or null for "No agent". `name` labels it when `models` doesn't offer it,
 * such as a hidden model an existing chat last ran on; the raw id is shown when that is absent too.
 */
export type SelectedModel = { id: string; name?: string } | null;

type ComposerModelSelectorProps = {
  models: readonly AiChatAuthorInfo[];
  selectedModel: SelectedModel;
  /**
   * True until the user's models and preferred model are known. With no model selected, a
   * placeholder then stands in for the selector, since "No agent" would read as a choice.
   */
  loading?: boolean;
  onModelChange: (modelId: string | null) => void;
  /** Whether the transcript shows the model's thinking, offered as a toggle under the models. */
  thinking?: { shown: boolean; onToggle: () => void };
};

const itemClass =
  "!h-auto rounded-md !px-2 !py-1.5 text-[12px] leading-4 font-normal text-kumo-default transition-colors data-highlighted:bg-kumo-tint";

export const ComposerModelSelector = ({
  models,
  selectedModel,
  loading = false,
  onModelChange,
  thinking,
}: ComposerModelSelectorProps) => {
  if (loading && selectedModel == null) {
    return (
      <span
        role="status"
        aria-label="Loading models"
        className={composerChooserClass}
      >
        {/* The trigger's own box and caret, so only the label changes when the models arrive.
            The bar stays hidden for the first 200ms, which a load on a healthy connection beats. */}
        <span className="h-2 w-16 animate-pulse rounded-full bg-kumo-tint opacity-0 [animation-delay:200ms]" />
        <CaretDown size={10} weight="bold" className="flex-shrink-0 opacity-40" />
      </span>
    );
  }

  const selectedModelLabel = selectedModel == null
    ? "No agent"
    : models.find((model) => model.id === selectedModel.id)?.name ??
      selectedModel.name ?? selectedModel.id;

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <button
            type="button"
            className={`max-w-[240px] ${composerChooserClass} ${composerChooserTriggerClass}`}
            aria-label="Select model"
            title={selectedModelLabel}
          >
            <span className="min-w-0 truncate">{selectedModelLabel}</span>
            <CaretDown size={10} weight="bold" className="flex-shrink-0 opacity-60" />
          </button>
        }
      />
      <DropdownMenu.Content className="themed-floating-shadow-lg !z-[1100] !min-w-[190px] rounded-lg border border-kumo-line/70 bg-kumo-base p-1">
        {models.map((model) => {
          const active = selectedModel?.id === model.id;
          return (
            <DropdownMenu.Item
              key={model.id}
              onClick={() => onModelChange(model.id)}
              className={itemClass}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate">{model.name}</span>
                {model.description && (
                  <span className="block truncate text-[11px] text-kumo-inactive">
                    {model.description}
                  </span>
                )}
              </span>
              {active && (
                <Check
                  size={12}
                  weight="bold"
                  className="ml-1 flex-shrink-0 text-kumo-inactive"
                />
              )}
            </DropdownMenu.Item>
          );
        })}
        <div className="my-1 border-t border-kumo-line/70" />
        <DropdownMenu.Item
          onClick={() => onModelChange(null)}
          className={itemClass}
        >
          <span className="min-w-0 flex-1 truncate">No agent</span>
          {selectedModel == null && (
            <Check
              size={12}
              weight="bold"
              className="ml-1 flex-shrink-0 text-kumo-inactive"
            />
          )}
        </DropdownMenu.Item>
        {thinking && (
          <>
            <div className="my-1 border-t border-kumo-line/70" />
            <DropdownMenu.CheckboxItem
              checked={thinking.shown}
              onCheckedChange={thinking.onToggle}
              // Kumo draws the check at the item's left edge, in the padding this leaves for it.
              className={`${itemClass} !pl-7`}
            >
              Show thinking
            </DropdownMenu.CheckboxItem>
          </>
        )}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
};
