import { useRef, useState, type ReactNode } from 'react'
import { Popover } from '@cloudflare/kumo/primitives/popover'
import { cn } from '@cloudflare/kumo/utils'
import { Button, Tooltip } from '@gadgets/ui'
import { LibrariesIcon } from '@/components/icons'
import { passFocus, useTakesFocus } from '@/hooks/focusHandoff'

export type LibraryButtonProps = {
  /** How many things the page's workspace has, which the button says. */
  count: number
  /** The library is still being read. */
  reading?: boolean
  /** Shows the list of them: along the window's far edge, or on a narrow screen over the page. */
  onShow?: () => void
  /**
   * The list itself, to open over what is there rather than beside it, as while something is shown
   * beside the page, which keeps its room: anchored to the button, closed by choosing from it
   * (`close`), clicking away or Escape. It is kept while closed, so that it opens again searched,
   * filtered and scrolled as it was left.
   */
  list?: (close: () => void) => ReactNode
}

/**
 * The header bubble the library's button is in (`HeaderBubble`'s `name`), wherever it is: from
 * the end of the chat's header to the end of the side pane's as the pane comes out, and back as
 * it is put away, it slides from the one to the other.
 */
export const LIBRARY_PICKER = 'library-picker'

/**
 * Where focus goes as the library is put away or brought out (`passFocus`): to this button, which
 * brings it back, or to the library's own button that puts it away, so that it is never left on
 * the page's body.
 */
export const LIBRARY_BUTTON_FOCUS = 'library-button'
export const LIBRARY_FOCUS = 'library'

const TRIGGER = 'bg-kumo-tint text-kumo-subtle ring-1 ring-kumo-line'

/**
 * The library's button: its icon and how many things the page's workspace has, which shows the
 * list of them (`LibrarySidebar`) while it is put away. It is at the end of the chat's header, or
 * of the side pane's while that is out, nearest where the list comes. With nothing to list, once
 * the library is read, the button is drawn disabled, and pointing at it, focusing it or clicking
 * it says why.
 */
export const LibraryButton = ({ count, reading = false, onShow, list }: LibraryButtonProps) => {
  const button = useRef<HTMLButtonElement>(null)
  useTakesFocus(LIBRARY_BUTTON_FOCUS, button)
  if (count === 0 && !reading) return <EmptyLibraryButton />
  if (list) return <LibraryPopover count={count} list={list} />
  const label = 'Show the library'
  return (
    <Button
      ref={button}
      variant="ghost"
      aria-label={count > 0 ? `${label}, ${count} in it` : label}
      title={label}
      onClick={() => {
        passFocus(LIBRARY_FOCUS)
        onShow?.()
      }}
      className={`${TRIGGER} gap-1.5 px-3 hover:text-kumo-default`}
    >
      <LibrariesIcon aria-hidden="true" />
      {count > 0 && <span className="tabular-nums">{count}</span>}
    </Button>
  )
}

/**
 * The library's button that opens its list over what is there, anchored below it at its far end,
 * from where it grows, as the app's other cards do (`HoverCard`). It is pressed while open.
 */
const LibraryPopover = ({ count, list }: { count: number; list: (close: () => void) => ReactNode }) => {
  const [open, setOpen] = useState(false)
  // Not there until it is first opened, as it is drawn again with the page meanwhile.
  const [opened, setOpened] = useState(false)
  if (open && !opened) setOpened(true)
  const close = () => setOpen(false)
  const label = 'Library'
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={(
          <Button
            variant="ghost"
            aria-label={count > 0 ? `${label}, ${count} in it` : label}
            title="Show the library"
            className={cn(TRIGGER, 'gap-1.5 px-3 hover:text-kumo-default', open && 'bg-kumo-contrast/10 text-kumo-default')}
          >
            <LibrariesIcon aria-hidden="true" />
            {count > 0 && <span className="tabular-nums">{count}</span>}
          </Button>
        )}
      />
      {/* Kept while closed once opened, so that it is opened again as it was left. */}
      {opened && <Popover.Portal keepMounted>
        <Popover.Positioner side="bottom" align="end" sideOffset={8} collisionPadding={12} className="z-50">
          <Popover.Popup
            aria-label={label}
            className="flex max-h-[min(var(--available-height),36rem)] w-72 max-w-(--available-width) origin-[var(--transform-origin)] flex-col rounded-[21px] bg-kumo-base p-2 text-kumo-default ring-1 ring-kumo-contrast/6 shadow-[0_4px_16px_rgb(0_0_0/0.04)] outline-none transition-[opacity,scale] duration-150 ease-out data-closed:pointer-events-none data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0 motion-reduce:transition-none"
          >
            {list(close)}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>}
    </Popover.Root>
  )
}

/**
 * The library's button with nothing to show, drawn as disabled: its icon alone. It stays focusable
 * and is not really disabled, so that it can still be pointed at, focused and clicked to show why.
 */
const EmptyLibraryButton = () => {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  useTakesFocus(LIBRARY_BUTTON_FOCUS, button)
  return (
    <Tooltip content="Nothing in the library yet" delay={200} open={open} onOpenChange={setOpen} closeOnClick={false}>
      <Button
        ref={button}
        icon={LibrariesIcon}
        variant="ghost"
        aria-label="Library, nothing in it yet"
        aria-disabled="true"
        onClick={() => setOpen(true)}
        className={`${TRIGGER} cursor-default opacity-50 hover:bg-kumo-tint`}
      />
    </Tooltip>
  )
}
