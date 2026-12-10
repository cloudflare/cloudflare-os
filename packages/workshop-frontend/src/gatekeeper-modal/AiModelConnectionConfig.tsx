import { Fragment } from 'react'
import { Select, type PortalContainer } from '@cloudflare/kumo'
import type { AiChatAuthorInfo } from '@gadgets/workshop-shared/api'
import { ConnectionConfigField } from './ConnectionConfigField'

export interface AiModelConnectionConfigProps {
  chatModels: AiChatAuthorInfo[]
  decisionModels: AiChatAuthorInfo[]
  /** Fallback option when the binding's current model isn't in the viewer's available model list. */
  currentModelFallback?: { id: string; label: string }
  selectedModelId: string | undefined
  onSelectedModelIdChange: (id: string | undefined) => void
  /** Why there is no model to pick, said in place of the picker. */
  emptyNote?: string
  selectContainer?: PortalContainer
}

export function AiModelConnectionConfig({
  chatModels,
  decisionModels,
  currentModelFallback,
  selectedModelId,
  onSelectedModelIdChange,
  emptyNote,
  selectContainer,
}: AiModelConnectionConfigProps) {
  const knownModels = [...chatModels, ...decisionModels]
  const showFallback = Boolean(
    currentModelFallback && !knownModels.some(model => model.id === currentModelFallback.id),
  )
  const groups = [
    { label: 'Language models', models: chatModels },
    { label: 'Decision models', models: decisionModels },
  ].filter(group => group.models.length > 0)

  return (
    <section className="grid gap-3">
      <ConnectionConfigField
        label="Model"
        description="Language models write text. Decision models answer questions with probabilities."
      >
        {emptyNote ? <p className="text-sm text-kumo-subtle">{emptyNote}</p> : (
          <Select
            aria-label="Select an AI model"
            className="w-full text-sm [&_button]:!h-9"
            container={selectContainer}
            placeholder="Select an AI model"
            // Null rather than undefined while the models load, which would leave the Select
            // uncontrolled, ignoring the model it is given once they have.
            value={selectedModelId ?? null}
            onValueChange={(v) => onSelectedModelIdChange((v as string | null) ?? undefined)}
            renderValue={(id) =>
              knownModels.find((m) => m.id === id)?.name
                ?? (currentModelFallback?.id === id ? currentModelFallback.label : id)}
          >
            {showFallback && currentModelFallback && (
              <>
                <Select.Option value={currentModelFallback.id}>
                  {currentModelFallback.label}
                </Select.Option>
                {groups.length > 0 && <Select.Separator />}
              </>
            )}
            {groups.map((group, index) => (
              <Fragment key={group.label}>
                {index > 0 && <Select.Separator />}
                <Select.Group>
                  <Select.GroupLabel>{group.label}</Select.GroupLabel>
                  {group.models.map(model => (
                    <Select.Option key={model.id} value={model.id}>
                      {model.name}
                    </Select.Option>
                  ))}
                </Select.Group>
              </Fragment>
            ))}
          </Select>
        )}
      </ConnectionConfigField>
    </section>
  )
}
