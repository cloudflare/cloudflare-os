import { useState, type ReactElement } from 'react'
import { Button, DropdownMenu, OptionPicker, Tooltip } from '@gadgets/ui'
import { LibrariesIcon } from '@/components/icons'

export type LibraryPickerItem = {
  key: string
  /** What it is: a file's name, an output's title. */
  title: string
  /** What kind of thing it is. */
  icon?: ReactElement
}

export type LibraryPickerProps = {
  /** What there is to pick from, in the order listed. */
  items: readonly LibraryPickerItem[]
  /** How many the library has, which the button says: as many as are listed, unless given. */
  count?: number
  /** The key of the one shown beside the page, which is ticked. */
  shown?: string
  /** The library is still being read. */
  reading?: boolean
  /** Shows another of them beside the page: never the one already shown. */
  onSelect: (key: string) => void
  /** The side of the button the menu lines up with: the start, unless it is at the end of its bar. */
  align?: 'start' | 'end'
}

/**
 * The header bubble the library's button is in (`HeaderBubble`'s `name`), wherever it is: going
 * from the chat's header to the side pane's as the pane opens, and back as it is put away, it
 * slides from the one to the other.
 */
export const LIBRARY_PICKER = 'library-picker'

const NOTE = 'px-[calc(var(--menu-pad-x)+0.375rem)] py-4 text-(length:--menu-text) leading-(--menu-line) text-kumo-subtle'
const TRIGGER = 'bg-kumo-tint text-kumo-subtle ring-1 ring-kumo-line'

/**
 * The library's button: its icon, how many it has and a caret, which opens to them, each with its
 * kind's icon, under a field to find one by (`OptionPicker`), the one shown ticked. Choosing
 * another shows it beside the page. It is with the library: in the side pane's header while the
 * pane is open, and in the chat's while it is not, so that there is only ever one. With nothing to
 * list, once the library is read, the button is disabled, and pointing at it, focusing it or
 * clicking it says why.
 */
export const LibraryPicker = ({ items, count = items.length, shown, reading = false, onSelect, align = 'start' }: LibraryPickerProps) =>
  items.length === 0 && !reading ? <EmptyLibraryButton /> : (
  <DropdownMenu
    aria-label={count > 0 ? `Library, ${count} to show here` : 'Library'}
    icon={LibrariesIcon}
    label={count > 0 ? <span className="tabular-nums">{count}</span> : undefined}
    caret
    picker="wide"
    triggerVariant="ghost"
    keepTrigger
    align={align}
    triggerClassName={`${TRIGGER} px-3 hover:text-kumo-default`}
  >
    {(close) => {
      if (items.length === 0) {
        if (reading) return <p role="status" className={NOTE}>Loading the library…</p>
        return <p className={NOTE}>Nothing made here yet. The apps, documents and files this workspace’s chats make show here.</p>
      }
      return (
        <OptionPicker
          single
          aria-label="Library"
          options={items.map(({ key, title, icon }) => ({ id: key, label: title, icon: icon && <span className="flex [&>svg]:size-(--menu-icon)">{icon}</span> }))}
          value={shown ?? ''}
          onValueChange={(key) => {
            if (key !== shown) onSelect(key)
            close()
          }}
        />
      )
    }}
  </DropdownMenu>
)

/**
 * The library's button with nothing to open, drawn as disabled: its icon alone, with no caret. It
 * stays focusable and is not really disabled, so that it can still be pointed at, focused and
 * clicked to show why.
 */
const EmptyLibraryButton = () => {
  const [open, setOpen] = useState(false)
  return (
    <Tooltip content="Nothing in the library yet" delay={200} open={open} onOpenChange={setOpen} closeOnClick={false}>
      <Button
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
