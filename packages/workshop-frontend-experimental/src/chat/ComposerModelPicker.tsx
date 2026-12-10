import { DropdownMenu, OptionPicker } from '@gadgets/ui'
import { Brain03Icon } from '@/components/icons'
import { useThinkingDisplay } from '@/hooks/useThinkingDisplay'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { THINKING_OPTIONS } from '@/settings/preferenceOptions'
import { messageOf } from '@/settings/useAttempt'
import { useModelSettings } from '@/settings/useModelSettings'

export type ComposerModelPickerProps = {
  /** The model that answers the next message, once it is known. */
  modelId: string | undefined
  /** Says why the model could not be changed, for the composer to show. */
  onProblem: (message: string) => void
}

// More than are easily read through: the menu of them has a field that narrows them.
const SEARCHED_FROM = 9

/**
 * Before a composer's send button: the model that answers, in a menu that changes it for every chat
 * as the settings do (`setPreferred`, which tells `useDefaultModel`), and how thinking is shown, as
 * the Thinking setting has it. Nothing until the user's models are read.
 */
export const ComposerModelPicker = ({ modelId, onProblem }: ComposerModelPickerProps) => {
  const settings = useModelSettings()
  const connection = useConnectionNotice()
  const [thinking, setThinking] = useThinkingDisplay()
  if (modelId === undefined || settings.state.status !== 'ready' || settings.state.models.length === 0) return null
  const { models } = settings.state
  const name = models.find(({ id }) => id === modelId)?.name ?? 'Model'
  const choose = (id: string) => {
    if (id === modelId || connection?.blocked()) return
    settings.setPreferred(id).catch((error: unknown) => onProblem(`Couldn’t change the model: ${messageOf(error)}`))
  }
  const thinkingLabel = THINKING_OPTIONS.find(({ id }) => id === thinking)?.label

  return (
    // A long name is cut short here, so that it leaves the message room on its line.
    <span className="flex max-w-36 min-w-0 max-sm:max-w-28">
      <DropdownMenu
        icon={Brain03Icon}
        label={<span className="min-w-0 truncate">{name}</span>}
        aria-label={`Model: ${name}`}
        triggerVariant="ghost"
        triggerClassName="h-(--composer-button) max-w-full min-w-0 shrink gap-1.5 font-normal text-kumo-subtle not-data-disabled:hover:text-kumo-default"
        side="top"
        align="end"
      >
        {(close) => (
          <>
            {models.length >= SEARCHED_FROM ? (
              <DropdownMenu.Submenu label="Model" detail={name} picker>
                <OptionPicker
                  single
                  aria-label="Model"
                  options={models.map(({ id, name: label }) => ({ id, label }))}
                  value={modelId}
                  onValueChange={(id) => {
                    close()
                    choose(id)
                  }}
                />
              </DropdownMenu.Submenu>
            ) : (
              <DropdownMenu.Submenu label="Model" detail={name}>
                <DropdownMenu.RadioGroup aria-label="Model" value={modelId} onValueChange={choose}>
                  {models.map(({ id, name: label }) => <DropdownMenu.RadioItem key={id} value={id}>{label}</DropdownMenu.RadioItem>)}
                </DropdownMenu.RadioGroup>
              </DropdownMenu.Submenu>
            )}
            <DropdownMenu.Submenu label="Thinking" detail={thinkingLabel}>
              <DropdownMenu.RadioGroup aria-label="Thinking" value={thinking} onValueChange={setThinking}>
                {THINKING_OPTIONS.map(({ id, label }) => <DropdownMenu.RadioItem key={id} value={id}>{label}</DropdownMenu.RadioItem>)}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Submenu>
          </>
        )}
      </DropdownMenu>
    </span>
  )
}
