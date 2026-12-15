import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement, type Ref } from 'react'
import { animate, motion, useMotionValue } from 'motion/react'
import { cn } from '@cloudflare/kumo/utils'
import { LinkButton, motionTransition, Tooltip } from '@gadgets/ui'
import { nearestSlot } from '@/components/cardGridLayout'
import { CardGridMotion } from '@/components/cardGridMotion'
import type { FormatIconName } from '@/components/FormatIcon'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { FOCUS_RING } from '@/components/focusRing'
import { AppPinIcon } from './AppPinIcon'
import { ChatsPausedMark } from './ChatsPausedMark'
import { isAppPinKey, workspacePinKey } from '@/prefs/pinKeys'
import type { PinDrag } from './pinDrag'
import { useWorkspaceUnderlay } from './useWorkspaceUnderlay'
import type { WorkspaceListItemProps } from './WorkspaceListItem'
import { workspaceName } from './workspaceName'

/** A workspace pinned to the sidebar, as its tile shows it. */
export type PinnedWorkspace = Omit<WorkspaceListItemProps, 'selected' | 'onSelect' | 'subtitle' | 'menuOpen'> & { id: string }

/** An app, or anything else the library has, pinned to the sidebar, as its tile shows it. */
export type PinnedApp = {
  /** Its key among what is pinned (`appPinKey`). */
  id: string
  title: string
  /** What it was made as (`FormatIcon`). */
  icon?: FormatIconName
  /** Its own page, so that it can be opened in another tab. */
  href?: string
}

/** Something pinned to the sidebar, as its tile shows it: a workspace, or an app. */
export type PinnedTile = { kind: 'workspace'; workspace: PinnedWorkspace } | { kind: 'app'; app: PinnedApp }

/** What names a tile among what is pinned (`prefs/pinKeys.ts`, `PinSource.key`). */
export const tileKey = (tile: PinnedTile) => (tile.kind === 'workspace' ? workspacePinKey(tile.workspace.id) : tile.app.id)

export type PinnedWorkspacesProps = {
  /** What is pinned, workspaces and apps among each other, in the user's order. */
  tiles: PinnedTile[]
  /** The tile of what is open, by its key (`tileKey`). */
  selectedKey?: string
  /** The one whose menu is open, which keeps its hover while the pointer is in the menu. */
  menuOpenKey?: string
  onSelect: (tile: PinnedTile) => void
  /** Each tile is its icon alone, named in a tooltip at once, as on the rail, and as many to a line as fit. */
  compact?: boolean
  /** Lets the tiles be put in another order with Alt and an arrow key, giving their keys in the new one. */
  onReorder?: (keys: string[]) => void
  /** Something is held to be dragged, whether or not the area opens for it: a compact tile it passes over does not name itself. */
  dragging?: boolean
  /** Something being dragged to be pinned, or one of the tiles (`PinDragProvider`). */
  drag?: PinDrag
  /** The area what is pinned is dropped on. */
  dropRef?: Ref<HTMLDivElement>
}

/**
 * The place among the tiles of `area` nearest (`x`, `y`), if that is over it: among the places
 * as they are laid out, the one kept for what is dragged in included, so that it does not move for
 * having moved.
 */
export const placeAmongTiles = (area: HTMLElement | null, x: number, y: number) => {
  const box = area?.getBoundingClientRect()
  if (!area || !box || x < box.left || x > box.right || y < box.top || y > box.bottom) return undefined
  const cells = Array.from(area.querySelectorAll<HTMLElement>('[data-card]'))
  if (cells.length === 0) return 0
  const slots = cells.map((cell) => ({ left: cell.offsetLeft, top: cell.offsetTop, width: cell.offsetWidth, height: cell.offsetHeight }))
  const grid = cells[0].offsetParent?.getBoundingClientRect() ?? box
  return nearestSlot(slots, x - grid.left, y - grid.top)
}

/** The icon of the tile of `key` (`PinSource.key`) in `area`, once it is there. */
export const tileIconIn = (area: HTMLElement | null, key: string) =>
  area?.querySelector(`[data-pin-key="${CSS.escape(key)}"] [data-pin-icon]`) ?? null

// The place kept for what is dragged in, which is no tile's.
const INCOMING = 'pin:incoming'
const GROW = { type: 'spring', duration: 0.4, bounce: 0.15 } as const
const UNDERLAY = 'pointer-events-none absolute top-0 left-0 -z-10 h-0 rounded-2xl bg-kumo-fill'
const WIDTH = 'w-[calc(100%/min(var(--count),var(--most)))]'
const CELL = 'flex select-none *:flex-1 [-webkit-touch-callout:none]'
const WIDE_CELL = cn(WIDTH, 'min-w-0 flex-col rounded-2xl')
// As big as a button of the rail (`AppRailItem`).
const COMPACT_CELL = 'size-10 rounded-xl'

const TILE = 'flex min-w-0 flex-col items-center gap-2 rounded-2xl px-1.5 pt-3.5 pb-3'
const COMPACT_TILE = 'grid place-items-center rounded-xl'
const TILE_TITLE = 'line-clamp-2 w-full text-center text-xs/tight font-medium wrap-break-word hyphens-auto text-kumo-default'

type TileState = {
  selected: boolean
  menuOpen: boolean
  landing: boolean
  compact: boolean
  /** Something is held to be dragged, which the tiles it passes over do not name themselves under. */
  quiet: boolean
  onSelect: () => void
}

/**
 * A compact tile's title, which it does not show, in a tooltip at once, as the rail's is. One that
 * shows its title is wrapped all the same, and never told about, so that the tile stays the one it
 * was, with its focus, when the tiles are made compact or not.
 */
const Named = ({ title, compact, quiet, children }: Pick<TileState, 'compact' | 'quiet'> & { title: string; children: ReactElement }) => {
  const [open, setOpen] = useState(false)
  return (
    // It opens over the tile above, which is pointed at and clicked through it.
    <Tooltip delay={0} passive open={compact && open && !quiet} onOpenChange={setOpen} content={<span className="block font-medium">{title}</span>}>
      {children}
    </Tooltip>
  )
}

const Tile = ({ id, workspaceLabel, workspaceLook, title, unread, attention, chatsPaused, href, ...state }: PinnedWorkspace & TileState) => {
  const { selected, menuOpen, landing, compact, quiet, onSelect } = state
  return (
    <Named title={title} compact={compact} quiet={quiet}>
      <LinkButton
        href={href}
        data-workspace-id={id}
        data-pin-key={workspacePinKey(id)}
        data-menu-open={menuOpen || undefined}
        onClick={onSelect}
        aria-current={selected || undefined}
        aria-label={workspaceName({ title, attention, unread, chatsPaused })}
        className={cn(
          // Its hover and selection are the surfaces the tiles share (`useWorkspaceUnderlay`).
          compact ? COMPACT_TILE : TILE, FOCUS_RING,
        )}
      >
        {/* Out of sight while the icon dragged here flies into its place. */}
        <span data-pin-icon className={cn('relative flex', landing && 'invisible')}>
          <WorkspaceIcon label={workspaceLabel} {...workspaceLook} large={!compact} />
          {chatsPaused && <ChatsPausedMark unnamed className="absolute -top-1 -right-1 rounded-full bg-kumo-canvas" />}
          {(attention || unread) && <span aria-hidden="true" className={cn('absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-kumo-canvas', attention ? 'bg-kumo-warning' : 'bg-kumo-brand')} />}
        </span>
        {!compact && <span className={TILE_TITLE}>{title}</span>}
      </LinkButton>
    </Named>
  )
}

const AppTile = ({ id, title, icon, href, ...state }: PinnedApp & TileState) => {
  const { selected, menuOpen, landing, compact, quiet, onSelect } = state
  return (
    <Named title={title} compact={compact} quiet={quiet}>
      <LinkButton
        href={href}
        data-app-id={id}
        data-pin-key={id}
        data-menu-open={menuOpen || undefined}
        onClick={onSelect}
        aria-current={selected || undefined}
        aria-label={title}
        className={cn(compact ? COMPACT_TILE : TILE, FOCUS_RING)}
      >
        <span data-pin-icon className={cn('relative flex', landing && 'invisible')}>
          <AppPinIcon icon={icon} medium={compact} />
        </span>
        {!compact && <span className={TILE_TITLE}>{title}</span>}
      </LinkButton>
    </Named>
  )
}

const TileCell = ({ tile, ...state }: { tile: PinnedTile } & TileState) => (
  <div data-card={tileKey(tile)} className={cn(CELL, state.compact ? COMPACT_CELL : WIDE_CELL)}>
    {tile.kind === 'workspace' ? <Tile {...tile.workspace} {...state} /> : <AppTile {...tile.app} {...state} />}
  </div>
)

/**
 * The workspaces and apps pinned to the sidebar, in one order, as tiles in lines over everything
 * else in it: each its icon over its title, a workspace marked as its row would be. While something
 * is dragged to be pinned (`drag`), the area is tinted and opens out of nothing if it was empty,
 * saying "Pin workspace" or "Pin gadget"; over it, the others make way for the place it would take
 * (`CardGridMotion`, as the Library's cards do), and a tile being dragged leaves its own place.
 * Its height springs to what it holds. `compact`, each is its icon alone, as big as a button of the
 * rail and named as one is there, so that many more fit in a line.
 */
export const PinnedWorkspaces = ({ tiles, selectedKey, menuOpenKey, onSelect, compact = false, onReorder, drag, dragging = false, dropRef }: PinnedWorkspacesProps) => {
  // One hover, gliding from tile to tile along a line as it does from row to row in the list.
  const { listRef: gridRef, underlayRef, hoverUnderlayRef } = useWorkspaceUnderlay(`[data-card]:not([data-card="${INCOMING}"])`, 'x', compact)
  const innerRef = useRef<HTMLDivElement>(null)
  const motionRef = useRef<CardGridMotion>(undefined)
  const [announcement, setAnnouncement] = useState('')

  useLayoutEffect(() => {
    // The pointer's drags are `PinDragProvider`'s: this slides the tiles, and moves them by the keyboard.
    const slides = new CardGridMotion(gridRef.current!, setAnnouncement, { pointer: false, resize: true })
    motionRef.current = slides
    return () => slides.destroy()
  }, [])

  const keys = tiles.map(tileKey)
  useLayoutEffect(() => {
    motionRef.current?.sync([{ key: 'pinned', cards: keys, reorder: onReorder }])
  })

  const held = drag && !drag.result
  const shown = held && drag.pinned ? tiles.filter((tile) => tileKey(tile) !== drag.key) : tiles
  // Kept while the area closes again, after a drag that pinned nothing.
  const placeholder = drag && shown.length === 0 && (held || drag.result === 'back')
  const cells: Array<PinnedTile | typeof INCOMING> = [...shown]
  if (placeholder) cells.push(INCOMING)
  else if (held && drag.over) cells.splice(Math.min(drag.at, cells.length), 0, INCOMING)
  const open = tiles.length > 0 || (drag !== undefined && (held || drag.result === 'pinned'))
  // The tile that what was let go of flies into, out of sight until it is there.
  const landing = drag?.result !== undefined && drag.result !== 'gone' ? drag.key : undefined

  // Springs to what it holds, from nothing as a drag starts with none pinned, and back.
  const height = useMotionValue(open ? -1 : 0)
  const [clipped, setClipped] = useState(!open)
  // Only the latest growth lets go of the clip once it is done.
  const growth = useRef(0)
  useLayoutEffect(() => {
    const inner = innerRef.current!
    let first = height.get() < 0
    const resize = () => {
      const to = open ? inner.offsetHeight : 0
      if (first) {
        first = false
        height.set(to)
        return
      }
      if (to === height.get()) return
      setClipped(true)
      const mine = ++growth.current
      void animate(height, to, motionTransition(GROW)).then(() => {
        if (mine === growth.current && to > 0) setClipped(false)
      })
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [open, height])

  return (
    <motion.div style={{ height }} className={cn('shrink-0', clipped && 'overflow-hidden')}>
      <div ref={innerRef} className="pb-2">
        <div
          ref={dropRef}
          data-pin-drop
          className={cn('@container relative rounded-2xl transition-colors duration-200', held && 'bg-kumo-contrast/4')}
        >
          {/* Up to three to a line, four where the area is wide enough, as wide as they can be, a last line of fewer in its middle. Compact, as many as fit. */}
          <div ref={gridRef} style={{ '--count': Math.max(cells.length, 1) } as CSSProperties} className="relative isolate flex flex-wrap justify-center gap-y-0.5 [--most:3] [overflow-anchor:none] @min-[20rem]:[--most:4]">
            <div ref={underlayRef} aria-hidden="true" className={cn(UNDERLAY, compact && 'rounded-xl')} />
            <div ref={hoverUnderlayRef} aria-hidden="true" className={cn(UNDERLAY, compact && 'rounded-xl')} />
            {cells.map((cell) => cell === INCOMING
              ? (
                  <div key={INCOMING} data-card={INCOMING} aria-hidden="true" className={cn('grid place-items-center', compact && !placeholder ? 'size-10' : cn(WIDTH, 'px-1'), placeholder && (compact ? 'min-h-10' : 'min-h-[82.75px]'))}>
                    {placeholder && (
                      <span
                        className={cn(
                          'appears text-sm font-medium transition-[opacity,color] duration-200',
                          !held && 'opacity-0',
                          drag.over ? 'text-kumo-default' : 'text-kumo-subtle',
                        )}
                      >
                        {isAppPinKey(drag.key) ? 'Pin gadget' : 'Pin workspace'}
                      </span>
                    )}
                  </div>
                )
              : (
                  <TileCell
                    key={tileKey(cell)}
                    tile={cell}
                    selected={tileKey(cell) === selectedKey}
                    menuOpen={tileKey(cell) === menuOpenKey}
                    landing={tileKey(cell) === landing}
                    compact={compact}
                    quiet={dragging}
                    onSelect={() => onSelect(cell)}
                  />
                ))}
          </div>
          <span role="status" className="sr-only">{announcement}</span>
        </div>
      </div>
    </motion.div>
  )
}
