import { useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { EditableTitle, LinkButton } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import type { FormatIconName } from '@/components/FormatIcon'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import type { GadgetLook } from '@/prefs/preferenceFields'
import { LibraryMoreItems, type LibraryMoreActions } from './LibraryMoreMenu'
import { PinTrigger, type PinSource } from './pinDrag'
import { SidebarPinMark, type SidebarPinning } from './SidebarPinning'
import { RowAction } from './RowAction'
import { StarButton } from './StarButton'
import { WaitingBadge } from './WaitingBadge'

export type LibraryRowProps = {
  title: string
  /** A line under the title: what it is, which workspace it is in, and whose that is. */
  detail?: string
  /** What it is drawn as, when its blueprint says; otherwise an app. */
  icon?: FormatIconName
  /** How its icon is drawn, where the gadget says, over what `icon` gives it. */
  look?: GadgetLook
  /** When it was, as the list it is in puts it. */
  time?: string
  starred: boolean
  onStarredChange: (starred: boolean) => void
  /** Its page, so that it can be opened in another tab. */
  href?: string
  onSelect: () => void
  /** What else can be done to it from its more menu, for whoever may (`LibraryMoreItems`). */
  more?: LibraryMoreActions
  /** How many things it asks that wait on the user, which it says before when it was. */
  waiting?: number
  /** Whether it is pinned to the sidebar, which a mark says, and the way to pin or unpin it there from its more menu. */
  sidebar?: SidebarPinning
  /** What dragging it to the sidebar pins (`appPinSource`): nothing, without it. */
  pin?: Omit<PinSource, 'from'>
}

const ROW = 'flex min-w-0 flex-1 items-center gap-3 rounded-2xl py-3 pr-2.5 pl-3 text-left text-base'

/**
 * One output on the Library page: what it is, its title over where it is from, and at the far end
 * a mark while it is pinned to the sidebar, how many of its asks wait on the user, if any, and
 * when it was. Pointed at, its star slides out at the end; a starred one keeps its star out.
 * Right-clicked, or pressed and held on a touch screen, it has its more menu (`LibraryMoreItems`).
 * Renamed from there, its title is typed where it is, and the row opens nothing until that is
 * done. On a narrow screen the line has room for less: what waits takes the place of when it was.
 */
export const LibraryRow = ({ title, detail, icon, look, time, starred, onStarredChange, href, onSelect, more, waiting = 0, sidebar, pin }: LibraryRowProps) => {
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const { onRename } = more ?? {}
  const content = (name: ReactNode) => (
    <>
      <span data-pin-icon className="grid size-10 shrink-0 place-items-center rounded-xl bg-kumo-fill text-kumo-subtle">
        <GadgetIcon {...gadgetLookOf(look, icon)} className="size-5" />
      </span>
      <span className="min-w-0 flex-1 leading-snug">
        {name}
        {detail && <span className="block truncate text-kumo-subtle">{detail}</span>}
      </span>
      {sidebar?.pinned && <SidebarPinMark />}
      {waiting > 0 && <WaitingBadge count={waiting} />}
      {/* On a narrow screen, what waits says more than when it was, and takes its place. */}
      {time && <span className={cn('shrink-0 text-end text-kumo-subtle', waiting > 0 && 'max-md:hidden')}>{time}</span>}
    </>
  )

  const row = (
    <div className="group relative flex items-center rounded-2xl pr-1.5 [-webkit-touch-callout:none] hover:bg-kumo-contrast/5 has-focus-visible:bg-kumo-contrast/5 data-popup-open:bg-kumo-contrast/5 has-data-popup-open:bg-kumo-contrast/5">
      {renaming && onRename ? (
        <div className={ROW}>
          {content(
            // Where the title was, as wide as the line: the field's own room is taken from its sides.
            <EditableTitle value={title} onRename={onRename} onEnd={() => setRenaming(false)} autoFocus aria-label="Title" className="-mx-2.5 -my-1 block w-[calc(100%+1.25rem)] max-w-none font-medium text-kumo-default" />,
          )}
        </div>
      ) : (
        <PinTrigger source={pin}>
          <LinkButton
            href={href}
            onClick={onSelect}
            data-result
            // The whole row opens the output, apart from the buttons over it.
            // Focused, it is drawn as pointed at, all of it, rather than ringed short of its star.
            className={cn(ROW, "outline-none after:absolute after:inset-0 after:content-['']")}
          >
            {content(<span className="block truncate font-medium text-kumo-default">{title}</span>)}
          </LinkButton>
        </PinTrigger>
      )}
      <RowAction shown={starred}>
        <StarButton title={title} starred={starred} onStarredChange={onStarredChange} className="relative" />
      </RowAction>
    </div>
  )
  return (
    // Not while it is being renamed, when a right-click is the field's own.
    <ContextMenu trigger={row} aria-label={`${title}, options`} open={menuOpen} onOpenChange={(open) => setMenuOpen(open && !renaming)}>
      <LibraryMoreItems href={href} onOpen={onSelect} {...more} onRename={onRename && (() => setRenaming(true))} sidebar={sidebar} />
    </ContextMenu>
  )
}
