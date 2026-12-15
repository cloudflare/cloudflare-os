import { useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { Avatar, CardAction, EditableTitle, LinkButton, Tooltip } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import { FormatIcon, type FormatIconName } from '@/components/FormatIcon'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { LibraryMoreItems, type LibraryMoreActions } from './LibraryMoreMenu'
import { PinTrigger, type PinSource } from './pinDrag'
import { SidebarPinMark, type SidebarPinning } from './SidebarPinning'
import { StarButton } from './StarButton'
import { TemplatePreview } from './TemplatePreview'
import { WaitingBadge } from './WaitingBadge'

export type LibraryCardProps = {
  title: string
  /** What it is, in a word, for a reader: "Document". Its icon says it to the eye. */
  kind: string
  /** What it is drawn as, when its blueprint says; otherwise an app. */
  icon?: FormatIconName
  /** Visual preview image URL when a captured thumbnail is available; falls back to the format sketch. */
  thumbnailUrl?: string
  /** Optional ref attached to the outer card element for shared viewport observation. */
  cardRef?: (element: HTMLElement | null) => void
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

const CARD = 'flex flex-1 flex-col rounded-3xl p-1.5 text-left text-base group-hover:bg-kumo-contrast/5 group-has-focus-visible:bg-kumo-contrast/5 group-data-popup-open:bg-kumo-contrast/5'

// A picture says nothing until its tooltip does, so it is not kept waiting.
const TOOLTIP_DELAY = 150

/**
 * One output on the Library page, as a card, as a template is one (`TemplateCard`): a picture of
 * what it is (`TemplatePreview`), with the icon of the workspace it is in in its corner, which goes
 * there, and its type's beside that, then its title, and at its end whose it is, as their picture,
 * and when it was, and a mark while it is pinned to the sidebar. Each of those says what it is
 * when pointed at. Pointed at, its star shows in its corner; a starred one keeps its star.
 * Right-clicked, or pressed and held on a touch screen, it has its more menu (`LibraryMoreItems`).
 * Renamed from there, its title is typed where it is, and the card opens nothing until that is done.
 */
export const LibraryCard = ({ title, kind, icon, thumbnailUrl, cardRef, workspace, owner, time, starred, onStarredChange, href, onSelect, more, waiting = 0, sidebar, pin }: LibraryCardProps) => {
  const whose = owner && (owner.you ? 'Yours' : `Shared by ${owner.name}`)
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const { onRename } = more ?? {}
  const editing = renaming && onRename !== undefined
  const content = (name: ReactNode) => (
    <>
      <span className="relative block">
        {/* As round as the card is, less the room around it. */}
        <TemplatePreview icon={icon} src={thumbnailUrl} mat className="rounded-[1.125rem]" />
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
          {sidebar?.pinned && <SidebarPinMark />}
          {waiting > 0 && <WaitingBadge count={waiting} className="ms-auto" />}
        </span>
      </span>
    </>
  )
  const card = (
    <div ref={cardRef} className="group relative flex flex-col rounded-3xl bg-kumo-tint [-webkit-touch-callout:none]">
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
            // The whole card opens the output, apart from the buttons over it.
            // Focused, it is drawn as pointed at, all of it, rather than ringed short of its star.
            className={cn(CARD, 'cursor-pointer outline-none')}
          >
            {content(<span className="line-clamp-2 font-medium wrap-anywhere text-kumo-default">{title}</span>)}
          </LinkButton>
        </PinTrigger>
      )}
      {/*
        Over the picture's corner, as large as the picture is, and outside the card's link, as a
        link in a link cannot be: the workspace it is in, which goes there. Only it takes the
        pointer; past it, the card's link has it.
      */}
      <span className="pointer-events-none absolute inset-x-1.5 top-1.5 aspect-16/10">
        <Tooltip delay={TOOLTIP_DELAY} content={workspace.title}>
          <LinkButton
            href={workspace.href}
            onClick={workspace.onSelect}
            aria-label={`Open ${workspace.title}`}
            // Darkened when pointed at, icon and all, as the icon leaves little of the tile to shade.
            className="pointer-events-auto absolute bottom-2 left-2 grid size-7 cursor-pointer place-items-center rounded-lg bg-kumo-base ring-1 ring-kumo-line transition-[filter] duration-75 hover:brightness-90 focus-visible:brightness-90"
          >
            <WorkspaceIcon label={workspace.label} shape={workspace.shape} color={workspace.color} small />
          </LinkButton>
        </Tooltip>
      </span>
      {/* Each on a surface of its own, as they are over a picture. */}
      <span className="absolute top-3 right-3 flex gap-1">
        <CardAction shown={starred}>
          <StarButton title={title} starred={starred} onStarredChange={onStarredChange} className="bg-kumo-base ring-1 ring-kumo-line not-data-disabled:hover:bg-kumo-tint" />
        </CardAction>
      </span>
    </div>
  )
  return (
    // Not while it is being renamed, when a right-click is the field's own.
    <ContextMenu trigger={card} aria-label={`${title}, options`} open={menuOpen} onOpenChange={(open) => setMenuOpen(open && !editing)}>
      <LibraryMoreItems href={href} onOpen={onSelect} {...more} onRename={onRename && (() => setRenaming(true))} sidebar={sidebar} />
    </ContextMenu>
  )
}
