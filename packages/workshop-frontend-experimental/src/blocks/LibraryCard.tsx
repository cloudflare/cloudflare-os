import { useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { Avatar, EditableTitle, LinkButton, Tooltip } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import { FormatIcon, type FormatIconName } from '@/components/FormatIcon'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { AppPinIcon } from './AppPinIcon'
import { LibraryMoreItems, type LibraryMoreActions } from './LibraryMoreMenu'
import { PinTrigger, type PinSource } from './pinDrag'
import type { SidebarPinning } from './SidebarPinning'
import { TemplatePreview } from './TemplatePreview'
import { WaitingBadge } from './WaitingBadge'

export type LibraryCardProps = {
  title: string
  /** What it is, in a word, for a reader: "Document". Its icon says it to the eye. */
  kind: string
  /** What it is drawn as, when its blueprint says; otherwise an app. */
  icon?: FormatIconName
  /**
   * How the item is drawn in a grid: a compact app tile (`AppPinIcon` over title, for Apps), or a
   * larger preview card (`TemplatePreview` with workspace, type, owner, and activity, for Outputs).
   */
  variant?: 'tile' | 'card'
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
const CARD = 'flex flex-1 flex-col rounded-3xl p-1.5 text-left text-base group-hover:bg-kumo-contrast/5 group-has-focus-visible:bg-kumo-contrast/5 group-data-popup-open:bg-kumo-contrast/5'
// A picture says nothing until its tooltip does, so it is not kept waiting.
const TOOLTIP_DELAY = 150

/**
 * One item on the Library page in grid view: either a compact icon tile (`variant="tile"`, for
 * Apps, matching the sidebar's pinned apps) or a larger preview card (`variant="card"`, for
 * formatted Outputs, opening with `TemplatePreview`, workspace and type badges, owner, and
 * activity). Right-clicked, or pressed and held on a touch screen, both open `LibraryMoreItems`.
 */
export const LibraryCard = ({ title, kind, icon, variant = 'tile', workspace, owner, time, starred, onStarredChange, href, onSelect, more, waiting = 0, sidebar, pin }: LibraryCardProps) => {
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const { onRename } = more ?? {}
  const editing = renaming && onRename !== undefined
  const menuItems = { href, ...more, onRename: onRename && (() => setRenaming(true)), sidebar, star: { starred, onStarredChange } }

  if (variant === 'card') {
    const whose = owner && (owner.you ? 'Yours' : `Shared by ${owner.name}`)
    const content = (name: ReactNode) => (
      <>
        <span className="relative block">
          {/* As round as the card is, less the room around it. */}
          <TemplatePreview icon={icon} className="rounded-[1.125rem]" />
          {/* After the workspace's, which is over it, outside the link. */}
          <Tooltip delay={TOOLTIP_DELAY} content={kind}>
            <span role="img" aria-label={kind} data-pin-icon className="absolute bottom-2 left-[2.625rem] grid size-7 place-items-center rounded-lg bg-kumo-base text-kumo-subtle ring-1 ring-kumo-line">
              <FormatIcon name={icon} className="size-4" />
            </span>
          </Tooltip>
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1 px-2.5 pt-3 pb-2.5 leading-snug">
          {name}
          {/* At the card's end, so that they line up along a line of cards that say more or less. */}
          <span className="mt-auto flex min-h-6 min-w-0 items-center gap-2 pt-2 text-sm text-kumo-subtle">
            {owner && (
              <Tooltip delay={TOOLTIP_DELAY} content={whose}>
                <span role="img" aria-label={whose} className="flex shrink-0 rounded-full">
                  <Avatar name={owner.name} src={owner.avatarUrl} className="size-6 bg-kumo-base text-[0.625rem]" />
                </span>
              </Tooltip>
            )}
            {time && <span className="truncate">{time}</span>}
            {waiting > 0 && <WaitingBadge count={waiting} className="ms-auto" />}
          </span>
        </span>
      </>
    )
    const card = (
      <div className="group relative flex flex-col rounded-3xl bg-kumo-tint [-webkit-touch-callout:none]">
        {editing ? (
          <div className={CARD}>
            {content(
              // Where the title was, as wide as the card: the field's own room is taken from its sides.
              <EditableTitle value={title} onRename={onRename} onEnd={() => setRenaming(false)} autoFocus aria-label="Title" className="-mx-2.5 -my-1 block w-[calc(100%+1.25rem)] max-w-none font-medium text-kumo-default" />,
            )}
          </div>
        ) : (
          <PinTrigger source={pin}>
            <LinkButton
              href={href}
              onClick={onSelect}
              data-result
              className={cn(CARD, 'cursor-pointer outline-none')}
            >
              {content(<span className="line-clamp-2 font-medium wrap-anywhere text-kumo-default">{title}</span>)}
            </LinkButton>
          </PinTrigger>
        )}
        {/*
          Over the picture's corner, as large as the picture is, and outside the card's link, as a
          link in a link cannot be: the workspace it is in, which goes there.
        */}
        <span className="pointer-events-none absolute inset-x-1.5 top-1.5 aspect-16/10">
          <Tooltip delay={TOOLTIP_DELAY} content={workspace.title}>
            <LinkButton
              href={workspace.href}
              onClick={workspace.onSelect}
              aria-label={`Open ${workspace.title}`}
              className="pointer-events-auto absolute bottom-2 left-2 grid size-7 cursor-pointer place-items-center rounded-lg bg-kumo-base ring-1 ring-kumo-line transition-[filter] duration-75 hover:brightness-90 focus-visible:brightness-90"
            >
              <WorkspaceIcon label={workspace.label} shape={workspace.shape} color={workspace.color} small />
            </LinkButton>
          </Tooltip>
        </span>
      </div>
    )
    return (
      <ContextMenu trigger={card} aria-label={workspace.title ? `${title} (${workspace.title}), options` : `${title}, options`} open={menuOpen} onOpenChange={(open) => setMenuOpen(open && !editing)}>
        <LibraryMoreItems {...menuItems} />
      </ContextMenu>
    )
  }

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
