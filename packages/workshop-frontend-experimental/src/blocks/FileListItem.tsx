import { useState, type ReactElement, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { EditableTitle, LinkButton } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import { LibraryMoreItems, type LibraryMoreActions } from './LibraryMoreMenu'
import { PinTrigger, type PinSource } from './pinDrag'
import { SidebarPinMark, type SidebarPinning } from './SidebarPinning'
import { WaitingBadge } from './WaitingBadge'

export type FileListItemProps = {
  /** A file's name, an output's title. */
  title: string
  /** What kind of thing it is. */
  icon: ReactElement
  /** When it was, as the list it is in puts it. */
  time?: string
  /** Where it opens, so that it can be opened in another tab. */
  href?: string
  onSelect: () => void
  /**
   * What else can be done to it from its more menu (`LibraryMoreItems`), for an output whoever looks
   * may change. Without it the row has no menu.
   */
  more?: LibraryMoreActions
  /** How many things it, a gadget, asks of the user, which its own pane asks when it is opened. */
  waiting?: number
  /** Whether it is pinned to the sidebar, which a mark says, and the way to pin or unpin it there from its more menu. */
  sidebar?: SidebarPinning
  /** What dragging it to the sidebar pins (`appPinSource`): nothing, without it. */
  pin?: Omit<PinSource, 'from'>
}

const ROW = 'flex min-w-0 flex-1 items-center gap-3 rounded-2xl px-3 py-3 text-left text-base'

/**
 * A file or an output in a list of them, on one line: what it is, its name, how many things it
 * asks of the user where it asks any, and when it was. With `more`, it has its more menu where it
 * is right-clicked, or pressed and held on a touch screen; renamed from there, its name is typed
 * where it is, and the row opens nothing until that is done.
 */
export const FileListItem = ({ title, icon, time, href, onSelect, more, waiting = 0, sidebar, pin }: FileListItemProps) => {
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const { onRename } = more ?? {}
  const content = (name: ReactNode) => (
    <>
      <span data-pin-icon className="flex shrink-0 text-kumo-default [&>svg]:size-5">{icon}</span>
      {name}
      {sidebar?.pinned && <SidebarPinMark />}
      {waiting > 0 && <WaitingBadge count={waiting} />}
      {time && <span className={cn('shrink-0 text-kumo-subtle', waiting > 0 && 'max-md:hidden')}>{time}</span>}
    </>
  )

  if (!more && !sidebar) {
    return (
      <PinTrigger source={pin}>
        <LinkButton href={href} onClick={onSelect} className={cn(ROW, 'w-full hover:bg-kumo-contrast/5')}>
          {content(<span className="min-w-0 flex-1 truncate font-medium text-kumo-default">{title}</span>)}
        </LinkButton>
      </PinTrigger>
    )
  }
  const row = (
    <div className="group relative flex items-center rounded-2xl [-webkit-touch-callout:none] hover:bg-kumo-contrast/5 has-focus-visible:bg-kumo-contrast/5 data-popup-open:bg-kumo-contrast/5">
      {renaming && onRename ? (
        <div className={ROW}>
          {content(
            // Where the name was, as wide as the line: the field's own room is taken from its sides.
            <span className="min-w-0 flex-1">
              <EditableTitle value={title} onRename={onRename} onEnd={() => setRenaming(false)} autoFocus aria-label="Title" className="-mx-2.5 -my-1 block w-[calc(100%+1.25rem)] max-w-none font-medium text-kumo-default" />
            </span>,
          )}
        </div>
      ) : (
        <PinTrigger source={pin}>
          <LinkButton
            href={href}
            onClick={onSelect}
            className={ROW}
          >
            {content(<span className="min-w-0 flex-1 truncate font-medium text-kumo-default">{title}</span>)}
          </LinkButton>
        </PinTrigger>
      )}
    </div>
  )
  return (
    // Not while it is being renamed, when a right-click is the field's own.
    <ContextMenu trigger={row} aria-label={`${title}, options`} open={menuOpen} onOpenChange={(open) => setMenuOpen(open && !renaming)}>
      <LibraryMoreItems href={href} onOpen={onSelect} {...more} onRename={onRename && (() => setRenaming(true))} sidebar={sidebar} />
    </ContextMenu>
  )
}
