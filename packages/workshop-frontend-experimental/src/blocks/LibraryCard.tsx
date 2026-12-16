import { useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { EditableTitle, LinkButton } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import type { FormatIconName } from '@/components/FormatIcon'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { AppPinIcon } from './AppPinIcon'
import { LibraryMoreItems, type LibraryMoreActions } from './LibraryMoreMenu'
import { PinTrigger, type PinSource } from './pinDrag'
import type { SidebarPinning } from './SidebarPinning'

export type LibraryCardProps = {
  title: string
  /** What it is, in a word, for a reader: "Document". Its icon says it to the eye. */
  kind: string
  /** What it is drawn as, when its blueprint says; otherwise an app. */
  icon?: FormatIconName
  /**
   * The workspace it is in, as it is drawn and called where workspaces are listed, and the way to
   * it: its page (`href`), so that it can be opened in another tab, and going there (`onSelect`).
   */
  workspace: WorkspaceLook & { title: string; label: string; href?: string; onSelect: () => void }
  /** Whose it is: somebody else, who shared it, or the user (`you`). */
  owner?: { name: string; avatarUrl?: string; you?: boolean }
  /** When it was, as the list it is in puts it. */
  time?: string
  starred: boolean
  onStarredChange: (starred: boolean) => void
  /** Its page, so that it can be opened in another tab. */
  href?: string
  onSelect: () => void
  /** What else can be done to it from its more menu, for whoever may (`LibraryMoreItems`). */
  more?: LibraryMoreActions
  /** Whether it is pinned to the sidebar, which a mark says, and the way to pin or unpin it there from its more menu. */
  sidebar?: SidebarPinning
  /** How many things it asks that wait on the user, which it says at the end of its last line. */
  waiting?: number
  /** What dragging it to the sidebar pins (`appPinSource`): nothing, without it. */
  pin?: Omit<PinSource, 'from'>
}

const TILE = 'flex flex-1 flex-col items-center gap-2.5 rounded-2xl px-2 pt-4 pb-3 text-center transition-colors'

/**
 * One output on the Library page, as a tile matching the sidebar's pinned apps (`AppPinIcon`): its
 * icon (with a corner dot while asks wait on the viewer) over its title (two lines at most) and a
 * compact workspace caption so same-named outputs stay distinguishable. Right-clicked, or pressed
 * and held on a touch screen, it has its more menu (`LibraryMoreItems`).
 */
export const LibraryCard = ({ title, kind, icon, workspace, starred, onStarredChange, href, onSelect, more, waiting = 0, sidebar, pin }: LibraryCardProps) => {
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const { onRename } = more ?? {}
  const editing = renaming && onRename !== undefined
  const content = (name: ReactNode) => (
    <>
      <span data-pin-icon className="relative flex shrink-0">
        <AppPinIcon icon={icon} />
        {waiting > 0 && (
          <span aria-hidden="true" className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-kumo-warning ring-2 ring-kumo-tint" />
        )}
      </span>
      <span className="flex w-full min-w-0 flex-col items-center gap-0.5 leading-snug">
        {name}
        {workspace.title && (
          <span className="w-full truncate text-xs text-kumo-subtle">{workspace.title}</span>
        )}
      </span>
    </>
  )
  const accessibleName = [title, kind, workspace.title, waiting > 0 ? `${waiting} waiting` : undefined].filter(Boolean).join(', ')
  const menuItems = { href, ...more, onRename: onRename && (() => setRenaming(true)), sidebar, star: { starred, onStarredChange } }
  const card = (
    <div className="group relative flex flex-col rounded-2xl [-webkit-touch-callout:none] hover:bg-kumo-contrast/5 has-focus-visible:bg-kumo-contrast/5 data-popup-open:bg-kumo-contrast/5 has-data-popup-open:bg-kumo-contrast/5">
      {editing ? (
        <div className={TILE}>
          {content(
            <EditableTitle value={title} onRename={onRename} onEnd={() => setRenaming(false)} autoFocus aria-label="Title" className="w-full max-w-none text-center text-sm/snug font-medium text-kumo-default" />,
          )}
        </div>
      ) : (
        <PinTrigger source={pin}>
          <LinkButton
            href={href}
            onClick={onSelect}
            aria-label={accessibleName}
            title={workspace.title ? `${title} — ${workspace.title}` : title}
            data-result
            className={cn(TILE, 'cursor-pointer outline-none')}
          >
            {content(<span className="line-clamp-2 w-full text-sm/snug font-medium wrap-anywhere text-kumo-default">{title}</span>)}
          </LinkButton>
        </PinTrigger>
      )}
    </div>
  )
  return (
    // Not while it is being renamed, when a right-click is the field's own.
    <ContextMenu trigger={card} aria-label={workspace.title ? `${title} (${workspace.title}), options` : `${title}, options`} open={menuOpen} onOpenChange={(open) => setMenuOpen(open && !editing)}>
      <LibraryMoreItems {...menuItems} />
    </ContextMenu>
  )
}
