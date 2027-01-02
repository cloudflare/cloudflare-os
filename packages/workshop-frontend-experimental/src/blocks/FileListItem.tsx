import { useState, type ReactElement, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { EditableTitle, LinkButton } from '@gadgets/ui'
import { ArrowUpRight01Icon } from '@/components/icons'
import { ContextMenu } from '@/components/ContextMenu'
import { LibraryMoreItems, type LibraryMoreActions } from './LibraryMoreMenu'
import { PinTrigger, type PinSource } from './pinDrag'
import type { SidebarPinning } from './SidebarPinning'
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
  /** It is the one shown beside the list, which is marked as a sidebar marks where the user is. */
  current?: boolean
  /**
   * It opens in a new tab, away from the app, rather than beside the list: an arrow at its end says
   * so, nudged towards where it goes as it is pointed at, and its name says so to a screen reader.
   */
  external?: boolean
  /**
   * Set as a sidebar's lines are, for a narrow list beside the page (the Settings sidebar's
   * size, weight and spacing) rather than a page's own list.
   */
  dense?: boolean
}

const ROW = 'flex min-w-0 flex-1 items-center rounded-2xl px-3 text-left'
const rowSize = (dense: boolean) => (dense ? 'gap-2.5 py-2 text-(length:--control-text)' : 'gap-3 py-3 text-base')
/** Its icon's size, as the rows' text is: a page's list's, or a sidebar's (`dense`). */
export const fileListIconSize = (dense: boolean) => (dense ? '[&>svg]:size-[1.125em] [&>span]:size-[1.125em]' : '[&>svg]:size-5')

/**
 * A file or an output in a list of them, on one line: what it is, its name, how many things it
 * asks of the user where it asks any, and when it was. With `more`, it has its more menu where it
 * is right-clicked, or pressed and held on a touch screen; renamed from there, its name is typed
 * where it is, and the row opens nothing until that is done.
 */
export const FileListItem = ({ title, icon, time, href, onSelect, more, waiting = 0, sidebar, pin, current = false, external = false, dense = false }: FileListItemProps) => {
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const { onRename } = more ?? {}
  const content = (name: ReactNode) => (
    <>
      <span data-pin-icon className={cn('flex shrink-0 text-kumo-default', fileListIconSize(dense))}>{icon}</span>
      {name}
      {waiting > 0 && <WaitingBadge count={waiting} />}
      {time && <span className={cn('shrink-0 text-kumo-subtle', waiting > 0 && 'max-md:hidden')}>{time}</span>}
      {external && (
        <>
          <ArrowUpRight01Icon aria-hidden="true" className="size-[1em] shrink-0 text-kumo-subtle transition-[translate,color] duration-150 ease-out group-hover/row:translate-x-px group-hover/row:-translate-y-px group-hover/row:text-kumo-default motion-reduce:transition-none" />
          <span className="sr-only">, opens in a new tab</span>
        </>
      )}
    </>
  )

  if (!more && !sidebar) {
    return (
      <PinTrigger source={pin}>
        <LinkButton href={href} onClick={onSelect} aria-current={current || undefined} className={cn(ROW, rowSize(dense), 'group/row w-full hover:bg-kumo-contrast/5', current && 'bg-kumo-contrast/10')}>
          {content(<span className="min-w-0 flex-1 truncate font-medium text-kumo-default">{title}</span>)}
        </LinkButton>
      </PinTrigger>
    )
  }
  const row = (
    <div className={cn('group relative flex items-center rounded-2xl [-webkit-touch-callout:none] hover:bg-kumo-contrast/5 has-focus-visible:bg-kumo-contrast/5 data-popup-open:bg-kumo-contrast/5', current && 'bg-kumo-contrast/10 hover:bg-kumo-contrast/10')}>
      {renaming && onRename ? (
        <div className={cn(ROW, rowSize(dense))}>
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
            aria-current={current || undefined}
            className={cn(ROW, rowSize(dense))}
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
      <LibraryMoreItems href={href} {...more} onRename={onRename && (() => setRenaming(true))} sidebar={sidebar} />
    </ContextMenu>
  )
}
