import { useId, type ElementType, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { Menu } from '@cloudflare/kumo/primitives/menu'
import { cn } from '@cloudflare/kumo/utils'
import { Button, type ButtonProps } from '../Button'
import { DropdownMenu } from './DropdownMenu'

type TriggerContent =
  | { label: ReactNode; icon?: ElementType | ReactElement; 'aria-label'?: string }
  // Without visible text the trigger needs an accessible name.
  | { label?: undefined; icon: ElementType | ReactElement; 'aria-label': string }

export type ConfirmMenuProps = TriggerContent & {
  /** What is asked, such as "Disconnect Google?". */
  title: string
  /** What doing it will do. */
  description?: string
  /** The button that does it, which says what it does: "Disconnect". */
  confirmLabel: string
  onConfirm: () => void
  /** The trigger Button's variant, which the question's surface grows out of. */
  triggerVariant?: ButtonProps['variant']
  /** Sizes and styles the trigger Button. */
  triggerClassName?: string
  /** Which way the question grows from the trigger, and which of its corners it keeps. */
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  disabled?: boolean
}

/**
 * A menu's items take no Tab, which would close it, so the question could not be answered from
 * the keyboard other than by the arrow keys. Tab and Shift+Tab go between its two buttons instead,
 * round and round, as in a dialog, and so do the left and right arrows, in the order they are seen
 * in. Focusing an item is what makes it the menu's highlighted one. What it will do takes Tab
 * after them where it is too long to show whole, for the keys that scroll it to reach it: asked
 * as Tab is pressed, since a window made smaller can cut it short without anything being drawn again.
 */
const moveBetween = (event: KeyboardEvent<HTMLElement>, reversed: boolean) => {
  const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight'
  if (event.key !== 'Tab' && !horizontal) return
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  const description = horizontal ? null : event.currentTarget.querySelector<HTMLElement>('[data-description]')
  // Still one of them while it has the focus, though a window made larger now shows it whole:
  // Tab then goes on from it as it would have, not to wherever the page's own order leads.
  if (description && (description.scrollHeight > description.clientHeight || description === event.target)) items.push(description)
  const at = items.indexOf(event.target as HTMLElement)
  if (at === -1) return
  event.preventDefault()
  event.stopPropagation()
  const forward = horizontal ? (event.key === 'ArrowRight') !== reversed : !event.shiftKey
  items[(at + (forward ? 1 : items.length - 1)) % items.length].focus()
}

/**
 * A button for what cannot be taken back, which asks first: the question grows out of the
 * button in place, as a menu does (`DropdownMenu`), keeping the corner of it that `side` and
 * `align` say, with what it will do, and Cancel beside the button that does it, at that side. Cancel, Escape or a click
 * anywhere else puts the question away and does nothing. The question names its two buttons as a
 * group, and what it will do describes the button that does it, so that neither is only seen.
 */
export const ConfirmMenu = ({ title, description, confirmLabel, onConfirm, triggerVariant = 'danger', triggerClassName, side = 'top', align = 'end', disabled = false, ...trigger }: ConfirmMenuProps) => {
  const titleId = useId()
  const descriptionId = useId()
  return (
    <DropdownMenu
      {...trigger}
      triggerVariant={triggerVariant}
      // Not to be opened while what it would do is under way, or would not be let.
      triggerClassName={cn(triggerClassName, disabled && 'pointer-events-none opacity-50')}
      side={side}
      align={align}
      inPlace
      raised
    >
      <div className="flex w-80 max-w-full flex-col p-3 pt-2.5" onKeyDown={(event) => moveBetween(event, align === 'end')}>
        <p id={titleId} className="px-1.5 font-medium wrap-anywhere text-kumo-default">{title}</p>
        {/* A long one scrolls within itself, so that the question and the buttons stay in view on a short screen. */}
        {description && (
          <p
            id={descriptionId}
            // Focused, it scrolls by the keys that scroll, which the menu would otherwise take for
            // its items. Tab takes the focus to it (see moveBetween()), and nothing else: the
            // question still opens on Cancel.
            tabIndex={-1}
            data-description=""
            onKeyDown={(event) => {
              if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation()
            }}
            className="mt-1 max-h-[40dvh] overflow-y-auto overscroll-contain rounded-sm px-1.5 text-sm leading-normal wrap-anywhere text-kumo-subtle"
          >
            {description}
          </p>
        )}
        {/* At the side the question keeps the trigger's corner at, with Cancel nearest it, where the
            trigger was: a second click where the first was asks nothing. Cancel stays first all the
            same, for the keyboard, which starts at the first. */}
        <div role="group" aria-labelledby={titleId} className={cn('mt-5 flex gap-2', align === 'end' ? 'flex-row-reverse justify-start' : 'justify-start')}>
          {/* Items of the menu, so that the arrow keys go between them, and either closes it. */}
          <Menu.Item render={(props) => <Button {...props}>Cancel</Button>} />
          <Menu.Item
            onClick={onConfirm}
            render={(props) => (
              <Button {...props} variant="danger" aria-describedby={description ? `${titleId} ${descriptionId}` : titleId}>{confirmLabel}</Button>
            )}
          />
        </div>
      </div>
    </DropdownMenu>
  )
}
