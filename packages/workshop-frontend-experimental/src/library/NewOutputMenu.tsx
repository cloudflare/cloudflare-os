import { FlashIcon, Layout01Icon, PlusSignIcon } from '@/components/icons'
import type { BlueprintOutput } from '@gadgets/workshop-shared/api'
import { Button, DropdownMenu } from '@gadgets/ui'
import { FormatIcon } from '@/components/FormatIcon'

export type NewOutputMenuProps = {
  /** The formats something new can be started as by asking for one (`startableFormats`). */
  formats: readonly BlueprintOutput[]
  /** Starts a chat to make one, as `format`, or as whatever is asked for where there is none. */
  onNew: (format?: BlueprintOutput) => void
  /** Starts a chat that asks for an automation. Left out where automations are created elsewhere. */
  onNewAutomation?: () => void
  /** Goes to the templates, to start from one of them. Left out, they are not offered. */
  onExplore?: () => void
}

/** What `NewOutputMenu` opens to: plain App, each format, automation where offered, then templates. */
export const NewOutputItems = ({ formats, onNew, onNewAutomation, onExplore }: NewOutputMenuProps) => (
  <>
    <DropdownMenu.Item label="App" onSelect={() => onNew()}>
      <FormatIcon name="appWindow" className="shrink-0" />
      App
    </DropdownMenu.Item>
    {formats.map((format) => (
      <DropdownMenu.Item key={format.id} label={format.noun} onSelect={() => onNew(format)}>
        <FormatIcon name={format.icon} className="shrink-0" />
        {format.noun}
      </DropdownMenu.Item>
    ))}
    {onNewAutomation && (
      <>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={FlashIcon} onSelect={onNewAutomation}>Automation</DropdownMenu.Item>
      </>
    )}
    {onExplore && (
      <>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={Layout01Icon} onSelect={onExplore}>From a blueprint…</DropdownMenu.Item>
      </>
    )}
  </>
)

/**
 * The primary New of what is made: a menu of the formats (plus automation where offered)
 * to start one as, its icon alone on a narrow screen. With nothing to choose between, it starts a
 * chat at once.
 */
export const NewOutputMenu = ({ narrow, ...props }: NewOutputMenuProps & { narrow: boolean }) => {
  const { formats, onNew, onNewAutomation } = props
  if (formats.length === 0 && !onNewAutomation) {
    return narrow
      ? <Button variant="primary" icon={PlusSignIcon} aria-label="New" title="New" onClick={() => onNew()} />
      : <Button variant="primary" icon={PlusSignIcon} onClick={() => onNew()}>New</Button>
  }
  const items = <NewOutputItems {...props} />
  return narrow
    ? <DropdownMenu icon={PlusSignIcon} aria-label="New" triggerVariant="primary" align="end" inPlace>{items}</DropdownMenu>
    : <DropdownMenu icon={PlusSignIcon} label="New" triggerVariant="primary" align="end" inPlace>{items}</DropdownMenu>
}
