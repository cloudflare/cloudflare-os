import { Layout01Icon, PlusSignIcon } from '@/components/icons'
import type { BlueprintOutput } from '@gadgets/workshop-shared/api'
import { Button, DropdownMenu } from '@gadgets/ui'
import { FormatIcon } from '@/components/FormatIcon'

export type NewOutputMenuProps = {
  /** The formats something new can be started as by asking for one (`startableFormats`). */
  formats: readonly BlueprintOutput[]
  /** Starts a chat to make one, as `format`, or as whatever is asked for where there is none. */
  onNew: (format?: BlueprintOutput) => void
  /** Goes to the templates, to start from one of them. Left out, they are not offered. */
  onExplore?: () => void
}

/** What `NewOutputMenu` opens to: each format, then the templates where they are offered. */
export const NewOutputItems = ({ formats, onNew, onExplore }: NewOutputMenuProps) => (
  <>
    {formats.map((format) => (
      <DropdownMenu.Item key={format.id} label={format.noun} onSelect={() => onNew(format)}>
        <FormatIcon name={format.icon} className="shrink-0" />
        {format.noun}
      </DropdownMenu.Item>
    ))}
    {onExplore && (
      <>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={Layout01Icon} onSelect={onExplore}>From a blueprint…</DropdownMenu.Item>
      </>
    )}
  </>
)

/**
 * The primary New of what is made: a menu of the formats to start one as, its icon alone on a
 * narrow screen. With no formats to choose between, or until they are known, it starts a chat at once.
 */
export const NewOutputMenu = ({ narrow, ...props }: NewOutputMenuProps & { narrow: boolean }) => {
  const { formats, onNew } = props
  if (formats.length === 0) {
    return narrow
      ? <Button variant="primary" icon={PlusSignIcon} aria-label="New" title="New" onClick={() => onNew()} />
      : <Button variant="primary" onClick={() => onNew()}>New</Button>
  }
  const items = <NewOutputItems {...props} />
  return narrow
    ? <DropdownMenu icon={PlusSignIcon} aria-label="New" triggerVariant="primary" align="end" inPlace>{items}</DropdownMenu>
    : <DropdownMenu label="New" caret triggerVariant="primary" align="end" inPlace>{items}</DropdownMenu>
}
