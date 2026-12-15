import type { ChatMode } from '@gadgets/workshop-shared/api'
import { DropdownMenu, OptionPicker } from '@gadgets/ui'
import { PreferenceHorizontalIcon } from '@/components/icons'
import { useDevMode } from '@/hooks/useDevMode'
import { useThinkingDisplay } from '@/hooks/useThinkingDisplay'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { THINKING_OPTIONS } from '@/settings/preferenceOptions'
import { messageOf } from '@/settings/useAttempt'
import { useModelSettings } from '@/settings/useModelSettings'

/** How a chat's changes are kept (`ChatMode`), and the way to change that for it alone. */
export type ComposerMode = {
  mode: ChatMode
  /** The workspace has read sensitive data, which permits no Auto: every change waits for a person. */
  restricted: boolean
  /** Left out while it cannot be changed: as a first message goes, which has taken the one chosen. */
  onChange?: (mode: ChatMode) => void
}

export type ComposerMenuProps = {
  /** How the chat's changes are kept, which the button says. */
  mode: ComposerMode
  /** The model that answers the next message, once it is known. */
  modelId: string | undefined
  /** Says why the model could not be changed, for the composer to show. */
  onProblem: (message: string) => void
}

type ModeChoice = { mode: ChatMode; label: string; description: string }

const REVIEW: ModeChoice = { mode: 'review', label: 'Review', description: 'The agent asks before changing gadgets or acting for you.' }
const AUTO: ModeChoice = { mode: 'auto', label: 'Auto', description: 'The agent goes ahead, asking only where your organization requires it.' }
// Offered in developer mode alone, and listed for a chat already in it, to be read and left.
const FORK: ModeChoice = { mode: 'fork', label: 'Fork', description: 'Like Review, and what you do in gadgets here waits too.' }
const RESTRICTED = 'Off here: this workspace has read sensitive data.'

// More than are easily read through: the menu of them has a field that narrows them.
const SEARCHED_FROM = 9

/**
 * Before a composer's send button, the chat's settings, each a submenu that says what it is set to:
 * how its changes are kept (Changes), which the button names too where it is not Review, as it is
 * what the agent may do without asking, changed for this chat alone; the model that answers,
 * changed for every chat as the settings do (`setPreferred`, which tells `useDefaultModel`), and
 * listed once the user's models are read; and how thinking is shown, as the Thinking setting has it.
 */
export const ComposerMenu = ({ mode, modelId, onProblem }: ComposerMenuProps) => {
  const settings = useModelSettings()
  const connection = useConnectionNotice()
  const [thinking, setThinking] = useThinkingDisplay()
  const devMode = useDevMode()
  const modes = devMode || mode.mode === 'fork' ? [REVIEW, AUTO, FORK] : [REVIEW, AUTO]
  const current = modes.find((choice) => choice.mode === mode.mode) ?? REVIEW
  // The model is chosen from once it and the user's models are known.
  const models = settings.state.status === 'ready' && modelId !== undefined && settings.state.models.length > 0 ? { all: settings.state.models, current: modelId } : undefined
  const modelName = models?.all.find(({ id }) => id === modelId)?.name ?? 'Model'
  const chooseModel = (id: string) => {
    if (id === modelId || connection?.blocked()) return
    settings.setPreferred(id).catch((error: unknown) => onProblem(`Couldn’t change the model: ${messageOf(error)}`))
  }
  const chooseMode = (next: ChatMode) => {
    if (next === mode.mode || connection?.blocked()) return
    mode.onChange?.(next)
  }
  const thinkingLabel = THINKING_OPTIONS.find(({ id }) => id === thinking)?.label

  // Named on the button only away from Review, as what the agent may then do without asking. Inter's
  // capitals sit low in their line, so the word is raised to meet the icon's middle.
  const shown = current.mode === 'review' ? undefined : <span className="-translate-y-[0.1em]">{current.label}</span>

  return (
    <DropdownMenu
      icon={PreferenceHorizontalIcon}
      label={shown}
      aria-label={`Chat settings: ${current.label}, ${modelName}`}
      triggerVariant="ghost"
      triggerClassName="h-(--composer-button) shrink-0 gap-1.5 font-normal text-kumo-subtle not-data-disabled:hover:text-kumo-default"
      side="top"
      align="end"
    >
      {(close) => (
        <>
          <DropdownMenu.Submenu label="Changes" detail={current.label}>
            <DropdownMenu.RadioGroup aria-label="Changes" value={mode.mode} onValueChange={chooseMode}>
              {modes.map(({ mode: value, label, description }) => {
                const refused = value === 'auto' && mode.restricted
                return (
                  <DropdownMenu.RadioItem key={value} value={value} disabled={refused || (!mode.onChange && value !== mode.mode)} description={refused ? RESTRICTED : description}>
                    {label}
                  </DropdownMenu.RadioItem>
                )
              })}
            </DropdownMenu.RadioGroup>
          </DropdownMenu.Submenu>
          {models && (models.all.length >= SEARCHED_FROM ? (
            <DropdownMenu.Submenu label="Model" detail={<span className="max-w-32 truncate">{modelName}</span>} picker>
              <OptionPicker
                single
                aria-label="Model"
                options={models.all.map(({ id, name: label }) => ({ id, label }))}
                value={models.current}
                onValueChange={(id) => {
                  close()
                  chooseModel(id)
                }}
              />
            </DropdownMenu.Submenu>
          ) : (
            <DropdownMenu.Submenu label="Model" detail={<span className="max-w-32 truncate">{modelName}</span>}>
              <DropdownMenu.RadioGroup aria-label="Model" value={models.current} onValueChange={chooseModel}>
                {models.all.map(({ id, name: label }) => <DropdownMenu.RadioItem key={id} value={id}>{label}</DropdownMenu.RadioItem>)}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Submenu>
          ))}
          <DropdownMenu.Submenu label="Thinking" detail={thinkingLabel}>
            <DropdownMenu.RadioGroup aria-label="Thinking" value={thinking} onValueChange={setThinking}>
              {THINKING_OPTIONS.map(({ id, label }) => <DropdownMenu.RadioItem key={id} value={id}>{label}</DropdownMenu.RadioItem>)}
            </DropdownMenu.RadioGroup>
          </DropdownMenu.Submenu>
        </>
      )}
    </DropdownMenu>
  )
}
