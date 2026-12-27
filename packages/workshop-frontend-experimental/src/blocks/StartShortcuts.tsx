import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { DropdownMenu, LinkButton, OptionPicker } from '@gadgets/ui'
import { nearestSlot } from '@/components/cardGridLayout'
import { CardGridMotion } from '@/components/cardGridMotion'
import { ContextMenu } from '@/components/ContextMenu'
import { FOCUS_RING } from '@/components/focusRing'
import type { FormatIconName } from '@/components/FormatIcon'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import { Cancel01Icon, DashboardSquareAddIcon, Link04Icon, LinkSquare02Icon, PinIcon, PinOffIcon, PlusSignIcon } from '@/components/icons'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { isAppPinKey, workspacePinKey } from '@/prefs/pinKeys'
import type { GadgetLook, WorkspaceLook } from '@/prefs/preferenceFields'
import { AppPinIcon } from './AppPinIcon'
import { ChatsPausedMark } from './ChatsPausedMark'
import { PinDragScope, usePinDrag, usePinTrigger, usePinZone, type PinSource } from './pinDrag'
import { tileIconIn } from './PinnedWorkspaces'
import { workspaceName } from './workspaceName'

/** A workspace shown as a shortcut tile on the start page. */
export type StartShortcutWorkspace = {
  id: string
  title: string
  /** Two letters shown on the workspace icon. */
  workspaceLabel: string
  /** How the workspace icon is drawn, when not the default folder. */
  workspaceLook?: WorkspaceLook
  unread?: boolean
  attention?: string
  chatsPaused?: boolean
  href?: string
  /** Whether this workspace is also pinned to the sidebar dock. */
  pinned?: boolean
}

/** An app, or anything else the library has, shown as a shortcut tile on the start page. */
export type StartShortcutApp = {
  /** Its key (`appPinKey`). */
  id: string
  title: string
  /** What it was made as (`FormatIcon`). */
  icon?: FormatIconName
  /** Its own picture, which is drawn instead of what it was made as (`AppPinIcon`). */
  look?: GadgetLook
  /** How many things this app asks that wait on the viewer. */
  waiting?: number
  href?: string
  /** Whether this app is also pinned to the sidebar dock. */
  pinned?: boolean
}

/** One shortcut on the start page: a starred (or auto-suggested) workspace or library item. */
export type StartShortcut =
  | { kind: 'workspace'; workspace: StartShortcutWorkspace; /** Auto-populated from frecency rather than explicitly starred. */ suggested?: boolean }
  | { kind: 'app'; app: StartShortcutApp; /** Auto-populated from frecency rather than explicitly starred. */ suggested?: boolean }

/** What names a shortcut among the start page's tiles (`prefs/pinKeys.ts`). */
export const shortcutKey = (shortcut: StartShortcut) =>
  shortcut.kind === 'workspace' ? workspacePinKey(shortcut.workspace.id) : shortcut.app.id

/** One workspace or library item that can be added as a shortcut from the `+` tile. */
export type StartShortcutChoice =
  | { kind: 'workspace'; key: string; label: string; workspaceLabel: string; workspaceLook?: WorkspaceLook }
  | { kind: 'app'; key: string; label: string; icon?: FormatIconName; look?: GadgetLook; category?: 'app' | 'other' }

export type StartShortcutsProps = {
  /** The shortcuts on the start page, in the user's order. */
  shortcuts: StartShortcut[]
  /** Workspaces and library items not yet on the start page, offered by the `+` button. */
  addable?: StartShortcutChoice[]
  /**
   * How many slots auto-suggestions fill up to (default `4`). While full and ending in a
   * suggested tile, hovering an incoming drag lets that trailing suggestion step aside so the
   * preview matches the committed grid and the `+` tile stays in place.
   */
  autoSlots?: number
  onSelect: (shortcut: StartShortcut) => void
  /** Adds the chosen or dropped workspace or library item (by its `prefs/pinKeys.ts` key), optionally at slot `at`. */
  onAdd?: (key: string, at?: number) => void
  /** Removes a shortcut from the start page (unstars custom shortcuts, or hides auto-suggestions). */
  onRemove?: (shortcut: StartShortcut) => void
  /** Promotes an auto-suggested shortcut into an explicitly starred shortcut. */
  onKeep?: (shortcut: StartShortcut) => void
  /** Puts the shortcuts in another order, giving their keys in the new one and the key that moved. */
  onReorder?: (keys: string[], movedKey?: string) => void
  /** Pins or unpins a shortcut's workspace or app in the sidebar dock, from its context menu. */
  onPinChange?: (shortcut: StartShortcut, pinned: boolean) => void
}

const START_ZONE = 'start'
const INCOMING = 'shortcut:incoming'
const ADD_TILE = 'shortcut:add'
const TILE_WIDTH = 'w-1/5 max-sm:w-1/4'
const TILE_LINK = 'flex w-full flex-col items-center gap-2 rounded-2xl px-1.5 pt-3 pb-2.5 transition-colors hover:bg-kumo-fill data-menu-open:bg-kumo-fill'
const MEDALLION = 'relative grid size-12 shrink-0 place-items-center rounded-2xl bg-kumo-fill'
const TILE_TITLE = 'line-clamp-2 w-full text-center text-xs/tight font-medium wrap-break-word hyphens-auto text-kumo-default'

const visibleBoundsOf = (element: HTMLElement) => {
  let { left, top, right, bottom } = element.getBoundingClientRect()
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(parent)
    if (overflowX === 'visible' && overflowY === 'visible') continue
    const clip = parent.getBoundingClientRect()
    if (overflowX !== 'visible') {
      left = Math.max(left, clip.left)
      right = Math.min(right, clip.right)
    }
    if (overflowY !== 'visible') {
      top = Math.max(top, clip.top)
      bottom = Math.min(bottom, clip.bottom)
    }
  }
  return { left, top, right, bottom }
}

const placeAmongShortcuts = (area: HTMLElement | null, x: number, y: number, includeAppend = false) => {
  if (!area) return undefined
  const box = visibleBoundsOf(area)
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) return undefined
  // Also exclude parts covered by an overlay (such as a floating header or another pane).
  const hit = document.elementFromPoint(x, y)
  if (hit && !area.contains(hit)) return undefined
  // Before an incoming drag mounts its placeholder, include the trailing `+` tile as the append
  // slot (unless an auto-suggestion will step aside to keep the grid length unchanged).
  const hasIncoming = area.querySelector(`[data-card="${INCOMING}"]`) !== null
  const selector = includeAppend && !hasIncoming ? '[data-card]' : `[data-card]:not([data-card="${ADD_TILE}"])`
  const cells = Array.from(area.querySelectorAll<HTMLElement>(selector))
  if (cells.length === 0) return 0
  const slots = cells.map((cell) => ({ left: cell.offsetLeft, top: cell.offsetTop, width: cell.offsetWidth, height: cell.offsetHeight }))
  const grid = cells[0].offsetParent?.getBoundingClientRect() ?? area.getBoundingClientRect()
  return nearestSlot(slots, x - grid.left, y - grid.top)
}

const titleOf = (shortcut: StartShortcut) => (shortcut.kind === 'workspace' ? shortcut.workspace.title : shortcut.app.title)
const hrefOf = (shortcut: StartShortcut) => (shortcut.kind === 'workspace' ? shortcut.workspace.href : shortcut.app.href)
const pinnedOf = (shortcut: StartShortcut) => (shortcut.kind === 'workspace' ? shortcut.workspace.pinned : shortcut.app.pinned)

const ShortcutTile = ({
  shortcut,
  landing,
  ghost,
  onSelect,
  onKeep,
  onRemove,
  onPinChange,
}: {
  shortcut: StartShortcut
  landing: boolean
  ghost: boolean
  onSelect: () => void
  onKeep?: () => void
  onRemove?: () => void
  onPinChange?: (pinned: boolean) => void
}) => {
  const [menuOpen, setMenuOpen] = useState(false)
  const key = shortcutKey(shortcut)
  const title = titleOf(shortcut)
  const href = hrefOf(shortcut)
  const pinned = pinnedOf(shortcut) === true
  const suggested = shortcut.suggested === true

  const accessibleName = shortcut.kind === 'workspace'
    ? workspaceName(shortcut.workspace)
    : shortcut.app.waiting ? `${title}, needs your attention` : title

  const trigger = (
    <LinkButton
      href={href}
      data-pin-key={key}
      data-menu-open={menuOpen || undefined}
      onClick={onSelect}
      aria-label={accessibleName}
      className={cn(TILE_LINK, 'transition-[background-color,opacity] duration-150', ghost && 'opacity-45', FOCUS_RING)}
    >
      <span data-pin-icon className={cn(MEDALLION, suggested && 'bg-kumo-fill/60', landing && 'invisible')}>
        {shortcut.kind === 'workspace'
          ? (
              <>
                <WorkspaceIcon label={shortcut.workspace.workspaceLabel} {...shortcut.workspace.workspaceLook} />
                {shortcut.workspace.chatsPaused && <ChatsPausedMark unnamed className="absolute -top-1 -right-1 rounded-full bg-kumo-base" />}
                {(shortcut.workspace.attention || shortcut.workspace.unread) && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-kumo-base',
                      shortcut.workspace.attention ? 'bg-kumo-warning' : 'bg-kumo-brand',
                    )}
                  />
                )}
              </>
            )
          : (
              <>
                <GadgetIcon {...gadgetLookOf(shortcut.app.look, shortcut.app.icon)} className="size-5 text-kumo-default" />
                {(shortcut.app.waiting ?? 0) > 0 && (
                  <span aria-hidden="true" className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-kumo-warning ring-2 ring-kumo-base" />
                )}
              </>
            )}
      </span>
      <span className={TILE_TITLE}>{title}</span>
    </LinkButton>
  )

  return (
    <div
      data-card={key}
      data-pin-ghost={ghost || undefined}
      data-suggested={suggested || undefined}
      aria-hidden={ghost || undefined}
      className={cn(
        'group/tile relative self-start rounded-2xl select-none [-webkit-touch-callout:none]',
        TILE_WIDTH,
        ghost && 'pointer-events-none',
      )}
    >
      <ContextMenu trigger={trigger} aria-label={`${title}, options`} open={menuOpen} onOpenChange={setMenuOpen}>
        {href && (
          <DropdownMenu.Item icon={LinkSquare02Icon} onSelect={() => window.open(href, '_blank', 'noopener')}>
            Open in new tab
          </DropdownMenu.Item>
        )}
        {href && (
          <DropdownMenu.Item
            icon={Link04Icon}
            onSelect={() => {
              void navigator.clipboard?.writeText(new URL(href, window.location.href).href)
            }}
          >
            Copy link
          </DropdownMenu.Item>
        )}
        {suggested && onKeep && (
          <DropdownMenu.Item icon={DashboardSquareAddIcon} onSelect={onKeep}>Keep as shortcut</DropdownMenu.Item>
        )}
        {onPinChange && (
          <DropdownMenu.Item icon={pinned ? PinOffIcon : PinIcon} onSelect={() => onPinChange(!pinned)}>
            {pinned ? 'Unpin from sidebar' : 'Pin to sidebar'}
          </DropdownMenu.Item>
        )}
        {onRemove && (
          <>
            {(href || onPinChange || (suggested && onKeep)) && <DropdownMenu.Separator />}
            <DropdownMenu.Item icon={Cancel01Icon} onSelect={onRemove}>
              {suggested ? 'Hide suggestion' : 'Remove shortcut'}
            </DropdownMenu.Item>
          </>
        )}
      </ContextMenu>
    </div>
  )
}

type AddFilter = 'all' | 'workspace' | 'app' | 'other'

const ADD_FILTERS: Array<{ id: AddFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'workspace', label: 'Workspaces' },
  { id: 'app', label: 'Apps' },
  { id: 'other', label: 'Other' },
]

const categoryOfChoice = (choice: StartShortcutChoice): Exclude<AddFilter, 'all'> => {
  if (choice.kind === 'workspace') return 'workspace'
  if (choice.category) return choice.category
  return choice.icon === undefined || choice.icon === 'appWindow' ? 'app' : 'other'
}

const AddShortcutPicker = ({ addable, onChoose }: { addable: StartShortcutChoice[]; onChoose: (key: string) => void }) => {
  const [filter, setFilter] = useState<AddFilter>('all')
  const visible = filter === 'all' ? addable : addable.filter((choice) => categoryOfChoice(choice) === filter)
  return (
    <OptionPicker
      single
      aria-label="Add shortcut"
      placeholder="Search"
      belowField={(
        <div role="group" aria-label="Filter shortcut type" className="flex shrink-0 flex-wrap gap-1 px-2 pt-2 pb-0.5">
          {ADD_FILTERS.map(({ id, label }) => {
            const active = filter === id
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setFilter(id)}
                className={cn(
                  'cursor-pointer rounded-full px-2.5 py-1 text-sm font-medium transition-colors',
                  active ? 'bg-kumo-tint text-kumo-default' : 'text-kumo-subtle hover:bg-kumo-fill hover:text-kumo-default',
                  FOCUS_RING,
                )}
              >
                {label}
              </button>
            )
          })}
        </div>
      )}
      options={visible.map((choice) => ({
        id: choice.key,
        label: choice.label,
        icon: choice.kind === 'workspace'
          ? <WorkspaceIcon label={choice.workspaceLabel} {...choice.workspaceLook} small />
          : <GadgetIcon {...gadgetLookOf(choice.look, choice.icon)} className="size-4 shrink-0 text-kumo-default" />,
      }))}
      value=""
      onValueChange={onChoose}
    />
  )
}

const StartShortcutsInner = ({ shortcuts, addable = [], autoSlots = 4, onSelect, onAdd, onKeep, onRemove, onReorder, onPinChange }: StartShortcutsProps) => {
  const dropRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const motionRef = useRef<CardGridMotion>(undefined)
  // Remember the drop zone's idle height so replacing a tall two-line tile with the placeholder
  // during a drag never shrinks the drop bounds above the pointer and triggers accidental removal.
  const idleHeightRef = useRef<number>(undefined)
  // Remember the index of a tile removed from its context menu so keyboard focus lands on the
  // next/previous surviving tile (or `+`) instead of falling back to `document.body`.
  const removedFocusRef = useRef<{ key: string; index: number }>(undefined)
  const [announcement, setAnnouncement] = useState('')

  const keys = shortcuts.map(shortcutKey)

  const pinSourceOf = (element: Element): PinSource | undefined => {
    if (!onReorder && !onRemove && !onPinChange) return undefined
    const card = element.closest('[data-start-drop] [data-pin-key]')
    const key = card?.getAttribute('data-pin-key')
    if (!key) return undefined
    const shortcut = shortcuts.find((each) => shortcutKey(each) === key)
    if (!shortcut) return undefined
    const from = card?.querySelector('[data-pin-icon]')
    if (shortcut.kind === 'workspace') {
      return {
        key,
        ghost: <WorkspaceIcon label={shortcut.workspace.workspaceLabel} {...shortcut.workspace.workspaceLook} large />,
        pinned: true,
        sourceZone: START_ZONE,
        from,
      }
    }
    return {
      key,
      ghost: <AppPinIcon icon={shortcut.app.icon} look={shortcut.app.look} />,
      pinned: true,
      sourceZone: START_ZONE,
      from,
      app: { title: shortcut.app.title, icon: shortcut.app.icon, look: shortcut.app.look },
    }
  }
  const pinTrigger = usePinTrigger(pinSourceOf)

  usePinZone({
    id: START_ZONE,
    has: (key) => keys.includes(key),
    place: (source, x, y) => {
      const willStepAside = shortcuts.length >= autoSlots && Boolean(shortcuts[shortcuts.length - 1]?.suggested)
      const at = placeAmongShortcuts(dropRef.current, x, y, source.sourceZone !== START_ZONE && !willStepAside)
      return at === undefined ? { over: false, at: 0 } : { over: true, at }
    },
    drop: (source, at) => {
      if (source.sourceZone === START_ZONE) {
        const moved = keys.filter((key) => key !== source.key)
        moved.splice(at, 0, source.key)
        onReorder?.(moved, source.key)
        return
      }
      onAdd?.(source.key, at)
    },
    unpin: (source) => {
      const shortcut = shortcuts.find((each) => shortcutKey(each) === source.key)
      if (shortcut) onRemove?.(shortcut)
    },
    tileIcon: (key) => tileIconIn(dropRef.current, key),
  })

  const drag = usePinDrag()
  const startDrag = drag && (drag.sourceZone === START_ZONE || drag.landedZone === START_ZONE || (!keys.includes(drag.key) && !drag.result))
    ? { ...drag, over: drag.overZone === START_ZONE, pinned: drag.sourceZone === START_ZONE }
    : undefined

  const held = startDrag && !startDrag.result
  // Hovering over another drop zone (e.g. the sidebar dock) copies the tile rather than moving it
  // off the start page, so keep a translucent ghost in its original slot to show it stays here.
  const copyingAway = Boolean(held && startDrag.pinned && ((startDrag.overZone !== undefined && startDrag.overZone !== START_ZONE) || startDrag.occupiedZone !== undefined))
  // Dropping an incoming tile onto a full hybrid grid pushes the last auto-suggestion aside so the
  // grid keeps `autoSlots` tiles and `+` stays in place; preview the exact same layout during drag.
  const stepsAside = Boolean(held && !startDrag.pinned && startDrag.over && shortcuts.length >= autoSlots && shortcuts[shortcuts.length - 1]?.suggested)
  const shown = held && startDrag.pinned && !copyingAway
    ? shortcuts.filter((shortcut) => shortcutKey(shortcut) !== startDrag.key)
    : stepsAside
      ? shortcuts.slice(0, -1)
      : shortcuts
  const placeholder = startDrag !== undefined && shown.length === 0 && (held || startDrag.result === 'back')
  const cells: Array<StartShortcut | typeof INCOMING> = [...shown]
  if (placeholder) cells.push(INCOMING)
  else if (held && startDrag.over) cells.splice(Math.min(startDrag.at, cells.length), 0, INCOMING)
  const landsHere = startDrag?.result === 'back' || (startDrag?.result === 'pinned' && startDrag.landedZone === START_ZONE)
  const landing = landsHere ? startDrag?.key : undefined
  const ghostKey = copyingAway ? startDrag?.key : undefined

  const canAdd = onAdd !== undefined && addable.length > 0
  const visible = shortcuts.length > 0 || canAdd || startDrag !== undefined

  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!visible || !grid) return
    // Pointer drags are owned by `PinDragProvider`; `CardGridMotion` handles FLIP sliding and Alt+Arrow keyboard reordering.
    const motion = new CardGridMotion(grid, setAnnouncement, { pointer: false })
    motionRef.current = motion
    return () => {
      motion.destroy()
      motionRef.current = undefined
    }
  }, [visible])

  const keysSignature = keys.join('\0')
  useEffect(() => {
    const removed = removedFocusRef.current
    if (!removed || keys.includes(removed.key)) return
    removedFocusRef.current = undefined
    const restore = () => {
      const grid = gridRef.current
      if (!grid) return
      const active = document.activeElement
      if (active && active !== document.body && !active.closest('[role="menu"], [role="menuitem"]') && !grid.contains(active)) return
      const tiles = Array.from(grid.querySelectorAll<HTMLElement>('[data-pin-key]'))
      const target = tiles.length > 0
        ? tiles[Math.min(removed.index, tiles.length - 1)]
        : grid.querySelector<HTMLElement>(`[data-card="${ADD_TILE}"] button`)
      target?.focus({ preventScroll: true })
    }
    restore()
    const frame = requestAnimationFrame(restore)
    return () => cancelAnimationFrame(frame)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by keysSignature so only list changes run focus restoration
  }, [keysSignature, canAdd])

  useLayoutEffect(() => {
    if (!held && dropRef.current) idleHeightRef.current = dropRef.current.offsetHeight
    motionRef.current?.sync([{ key: 'shortcuts', cards: keys, reorder: onReorder }])
  })

  if (!visible) return null

  return (
    <section aria-label="Shortcuts" className="w-full max-w-lg">
      <div
        ref={dropRef}
        data-start-drop
        {...pinTrigger}
        style={held && idleHeightRef.current ? { minHeight: idleHeightRef.current } : undefined}
        className={cn(
          '-mx-2 rounded-3xl p-2 transition-colors duration-200',
          held && 'bg-kumo-contrast/4',
        )}
      >
        <div ref={gridRef} className="relative flex flex-wrap items-start justify-center gap-y-2 [overflow-anchor:none]">
          {cells.map((cell) => cell === INCOMING
            ? (
                <div
                  key={INCOMING}
                  data-card={INCOMING}
                  aria-hidden="true"
                  className={cn(
                    'grid place-items-center rounded-2xl',
                    placeholder ? 'min-h-24 w-full px-4' : cn('h-24', TILE_WIDTH),
                  )}
                >
                  {placeholder && (
                    <span
                      className={cn(
                        'appears text-sm font-medium transition-[opacity,color] duration-200',
                        !held && 'opacity-0',
                        startDrag.over ? 'text-kumo-default' : 'text-kumo-subtle',
                      )}
                    >
                      {isAppPinKey(startDrag.key) ? 'Add gadget to start page' : 'Add workspace to start page'}
                    </span>
                  )}
                </div>
              )
            : (
                <ShortcutTile
                  key={shortcutKey(cell)}
                  shortcut={cell}
                  landing={shortcutKey(cell) === landing}
                  ghost={shortcutKey(cell) === ghostKey}
                  onSelect={() => onSelect(cell)}
                  onKeep={onKeep ? () => onKeep(cell) : undefined}
                  onRemove={onRemove
                    ? () => {
                        const key = shortcutKey(cell)
                        removedFocusRef.current = { key, index: keys.indexOf(key) }
                        onRemove(cell)
                      }
                    : undefined}
                  onPinChange={onPinChange ? (pinned) => onPinChange(cell, pinned) : undefined}
                />
              ))}
          {canAdd && !placeholder && (
            <div
              data-card={ADD_TILE}
              className={cn(
                'flex justify-center pt-3 transition-opacity duration-150',
                TILE_WIDTH,
                held && 'pointer-events-none opacity-30',
              )}
            >
              <DropdownMenu
                triggerVariant="ghost"
                aria-label="Add shortcut"
                label={(
                  // Kept on the label rather than the trigger button so the in-place morph's ghost
                  // copy retains the medallion fill as the menu surface fades out on close.
                  <span className="grid size-full place-items-center rounded-[inherit] bg-kumo-fill/60 text-kumo-subtle transition-colors group-hover/add:bg-kumo-fill group-hover/add:text-kumo-default">
                    <PlusSignIcon aria-hidden="true" className="size-5" />
                  </span>
                )}
                triggerClassName="group/add size-12 rounded-2xl p-0 not-data-disabled:hover:bg-transparent"
                picker="wide"
                align="center"
                inPlace
              >
                {(close) => (
                  <AddShortcutPicker
                    addable={addable}
                    onChoose={(key) => {
                      onAdd(key)
                      close()
                    }}
                  />
                )}
              </DropdownMenu>
            </div>
          )}
        </div>
        <span role="status" className="sr-only">{announcement}</span>
      </div>
    </section>
  )
}

/**
 * The start page's shortcut grid: starred workspaces and library items as rounded tiles under the
 * composer, draggable into and out of the grid (`PinDragProvider`) or reorderable with Alt and the
 * arrow keys, ending in a subtle `+` button that stars another from a searchable picker.
 */
export const StartShortcuts = (props: StartShortcutsProps) => (
  <PinDragScope>
    <StartShortcutsInner {...props} />
  </PinDragScope>
)
