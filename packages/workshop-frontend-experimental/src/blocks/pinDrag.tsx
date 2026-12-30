import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { animate, motion, useMotionValue, type AnimationPlaybackControls, type MotionValue } from 'motion/react'
import { cn } from '@cloudflare/kumo/utils'
import { isMotionOff, motionTransition } from '@gadgets/ui'
import type { FormatIconName } from '@/components/FormatIcon'
import { Delete02Icon } from '@/components/icons'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { appPinKey, workspacePinKey } from '@/prefs/pinKeys'
import type { GadgetLook, OutputRef, WorkspaceLook } from '@/prefs/preferenceFields'
import { AppPinIcon } from './AppPinIcon'
import { gestureOf } from './swipeGesture'

/** What dragging a workspace pins (`PinTrigger`): its icon, as its tile draws it. */
export const workspacePinSource = ({ id, label, look }: { id: string; label: string; look?: WorkspaceLook }): Omit<PinSource, 'from'> => ({
  key: workspacePinKey(id),
  ghost: <WorkspaceIcon label={label} {...look} large />,
})

/** What dragging an app, or anything else the library has, pins (`PinTrigger`). */
export const appPinSource = (app: OutputRef & { title: string; icon?: FormatIconName; look?: GadgetLook }): Omit<PinSource, 'from'> => ({
  key: appPinKey(app),
  ghost: <AppPinIcon icon={app.icon} look={app.look} />,
  app: { title: app.title, icon: app.icon, look: app.look },
})

/** Something being dragged to be pinned to the sidebar, or a tile of what is pinned there, moved or unpinned. */
export type PinSource = {
  /** What it is, among everything pinned to the sidebar (`prefs/pinKeys.ts`). */
  key: string
  /** What follows the pointer: its icon, as its tile draws it. */
  ghost: ReactNode
  /** A tile of a drop zone: put in another place among them, moved to another zone, or removed outside them. */
  pinned?: boolean
  /** The zone (`PinZone.id`) this tile was picked up from, when dragging an existing tile. */
  sourceZone?: string
  /** Where it is taken from is swiped leftward too (`useSwipeAction`), so a press that moves that way is the swipe's (`gestureOf`). */
  swipes?: boolean
  /** The icon a copy of lifts off and flies back to: the pointer, where there is none. */
  from?: Element | null
  /** An app's title and what it was made as, kept with its pin to draw its tile until the library has it. */
  app?: { title: string; icon?: FormatIconName; look?: GadgetLook }
}

/**
 * How a drag ended, while its icon settles: `pinned` flies into its tile, `back` to where it was
 * taken from, and `gone`, unpinned, fades where it was let go of.
 */
export type PinDragResult = 'pinned' | 'back' | 'gone'

/**
 * Something being dragged: whether it is over a drop zone (`over`, `overZone`) and the place it
 * would take there, and once let go of, how it ended (`result`, `landedZone`). `alreadyPinned` is
 * true when every mounted zone already has it and it was not picked up from a tile.
 */
export type PinDrag = PinSource & {
  over: boolean
  overZone?: string
  /** Set while hovering over another drop zone that already holds `key`, so releasing preserves the source. */
  occupiedZone?: string
  at: number
  alreadyPinned: boolean
  result?: PinDragResult
  landedZone?: string
}

/** Where a drag is let go of to pin/shortcut what it drags: the sidebar's pinned area, the start page's shortcuts, or each of the gallery's (`usePinZone`). */
export type PinZone = {
  /** Identifies this zone among mounted drop zones (e.g. `'sidebar'`, `'start'`). */
  id?: string
  /** Whether the area has a tile of `key` (`PinSource.key`). */
  has: (key: string) => boolean
  /** Where `source` let go of at (`x`, `y`) would go: over the area, at a place among its tiles, or not over it. */
  place: (source: PinSource, x: number, y: number) => { over: boolean; at: number }
  /** Pins `source` at the place `at`, or moves the tile it is there. */
  drop: (source: PinSource, at: number) => void
  /** Unpins the tile `source` is, let go of outside every area. */
  unpin: (source: PinSource) => void
  /** The icon of the tile of `key`, once it is there, which a drop flies into. */
  tileIcon: (key: string) => Element | null
}

type RegisteredPinZone = PinZone & { id: string }
type PinHoverTarget = { contains: (x: number, y: number) => boolean; onHover: (hovering: boolean) => void }
type Start = (event: ReactPointerEvent, source: PinSource) => void
type PinDragState = { drag?: PinDrag; start: Start; zones: Set<RegisteredPinZone>; hoverTargets: Set<PinHoverTarget> }

const PinDragContext = createContext<PinDragState | undefined>(undefined)

type Point = { x: number; y: number }
type Ghost = { x: MotionValue<number>; y: MotionValue<number>; scale: MotionValue<number>; opacity: MotionValue<number> }

// As a card is picked up by a mouse (`CardGridMotion`): once it has moved this far.
const DRAG_START = 4
// The icon is this much larger while it is held.
const LIFT = 1.15
const FLIGHT = { type: 'spring', duration: 0.42, bounce: 0.22 } as const
const FADE = { duration: 0.2, ease: 'easeOut' } as const

const centreOf = (element: Element): Point => {
  const box = element.getBoundingClientRect()
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
}

const isFromZone = (source: PinSource) => source.sourceZone !== undefined || source.pinned === true

const swallow = (click: MouseEvent) => {
  click.preventDefault()
  click.stopPropagation()
}

/**
 * How a drag goes, from a press on what it is of (`start`): it moves `ghost`, says where it is by
 * `show`, and is let go of over one of `zones`.
 */
const dragging = (ghost: Ghost, zones: Set<RegisteredPinZone>, hoverTargets: Set<PinHoverTarget>, show: (drag: PinDrag | undefined) => void) => {
  const { x, y, scale, opacity } = ghost
  let flight: AnimationPlaybackControls | undefined
  let stop: (() => void) | undefined
  let settle: (() => void) | undefined

  /** Moves the icon from one point to another, both read again each frame as they may be moving, and its size between two. */
  const fly = (from: () => Point, to: () => Point, sizes: [number, number], done?: () => void) => {
    flight?.stop()
    const place = (progress: number) => {
      const a = from()
      const b = to()
      x.set(a.x + (b.x - a.x) * progress)
      y.set(a.y + (b.y - a.y) * progress)
      scale.set(sizes[0] + (sizes[1] - sizes[0]) * progress)
    }
    if (isMotionOff()) {
      place(1)
      done?.()
      return
    }
    place(0)
    flight = animate(0, 1, { ...motionTransition(FLIGHT), onUpdate: place, onComplete: done })
  }

  // The area a tile is in, by its explicit `sourceZone` or by finding whichever zone holds it.
  const homeOf = (source: PinSource) => {
    if (source.sourceZone) return [...zones].find((zone) => zone.id === source.sourceZone)
    return source.pinned ? [...zones].find((zone) => zone.has(source.key)) : undefined
  }

  // The area it is over, if any, and its place there. Hit-test every zone before checking
  // duplicates so dropping a tile on another zone that already holds it preserves the source
  // instead of treating the drop as outside every zone.
  const dropAt = (source: PinSource, point: Point) => {
    for (const zone of zones) {
      const place = zone.place(source, point.x, point.y)
      if (!place.over) continue
      const ownZone = source.sourceZone === zone.id || (source.sourceZone === undefined && source.pinned === true && zone.has(source.key))
      if (!ownZone && zone.has(source.key)) return { over: false, at: 0, zone: undefined, occupied: zone }
      return { ...place, zone, occupied: undefined }
    }
    return { over: false, at: 0, zone: undefined, occupied: undefined }
  }

  const updateHovers = (point?: Point) => {
    for (const target of hoverTargets) {
      target.onHover(point !== undefined && target.contains(point.x, point.y))
    }
  }

  const start: Start = (event, source) => {
    if (event.button !== 0 || event.pointerType === 'touch' || stop || settle) return
    const icon = source.from ?? null
    const fromZone = isFromZone(source)
    const home = homeOf(source)
    const normalized: PinSource = home && !source.sourceZone ? { ...source, sourceZone: home.id } : source
    const { pointerId, clientX: startX, clientY: startY } = event
    let moving = false
    let pointer: Point = { x: startX, y: startY }
    let lifting = true
    let current: PinDrag = { ...normalized, over: false, at: 0, alreadyPinned: false }
    const update = (next: PinDrag) => {
      if (
        next.over === current.over
        && next.overZone === current.overZone
        && next.occupiedZone === current.occupiedZone
        && next.at === current.at
        && next.result === current.result
        && next.landedZone === current.landedZone
      ) return
      current = next
      show(next)
    }

    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return
      pointer = { x: next.clientX, y: next.clientY }
      if (!moving) {
        const dx = pointer.x - startX
        const dy = pointer.y - startY
        if (normalized.swipes) {
          const gesture = gestureOf(dx, dy)
          if (gesture === undefined) return
          if (gesture === 'swipe') return stop?.()
        } else if (Math.hypot(dx, dy) < DRAG_START) return
        moving = true
        document.getSelection()?.removeAllRanges()
        document.documentElement.toggleAttribute('data-pin-dragging', true)
        // A copy of the icon lifts off it and floats to the pointer.
        const origin = icon ? centreOf(icon) : pointer
        opacity.set(1)
        const alreadyPinned = !fromZone && zones.size > 0 && [...zones].every((zone) => zone.has(normalized.key))
        const { over, at, zone, occupied } = dropAt(normalized, pointer)
        current = { ...normalized, over, overZone: zone?.id, occupiedZone: occupied?.id, at, alreadyPinned }
        show(current)
        updateHovers(pointer)
        fly(() => origin, () => pointer, [1, LIFT], () => {
          lifting = false
        })
        return
      }
      if (!lifting) {
        x.set(pointer.x)
        y.set(pointer.y)
      }
      updateHovers(pointer)
      const { over, at, zone, occupied } = dropAt(current, pointer)
      update({ ...current, over, overZone: zone?.id, occupiedZone: occupied?.id, at })
    }

    const end = (drop: boolean) => (last: PointerEvent | KeyboardEvent) => {
      if ('pointerId' in last && last.pointerId !== pointerId) return
      if (last instanceof KeyboardEvent && last.key !== 'Escape') return
      const was = moving
      stop?.()
      if (!was) return
      // The Escape that ends a drag is the drag's alone: the page under it does not take it too.
      if (last instanceof KeyboardEvent) last.preventDefault()
      // The click a drag ends with is not what it was taken from's.
      addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => removeEventListener('click', swallow, { capture: true }))

      const at = drop && last instanceof PointerEvent ? dropAt(current, { x: last.clientX, y: last.clientY }) : undefined
      const result: PinDragResult = at?.over ? 'pinned' : at && fromZone && !at.occupied ? 'gone' : 'back'
      // When releasing without moving after a preview shifted a centered row, commit the previewed
      // slot rather than the re-measured post-shift slot.
      const commitAt = at?.over && last instanceof PointerEvent && at.zone?.id === current.overZone && last.clientX === pointer.x && last.clientY === pointer.y
        ? current.at
        : at?.at ?? 0
      at?.zone?.drop(normalized, commitAt)
      if (result === 'gone') home?.unpin(normalized)
      // Into the area it was let go of over, or back to the one it was a tile of.
      const into = at?.zone ?? home
      update({ ...current, result, landedZone: at?.zone?.id, occupiedZone: at?.occupied?.id })

      const finish = () => {
        settle = undefined
        flight = undefined
        show(undefined)
      }
      settle = finish
      const from = { x: x.get(), y: y.get() }
      if (result === 'gone') {
        flight?.stop()
        if (isMotionOff()) return finish()
        animate(scale, scale.get() * 0.6, FADE)
        flight = animate(opacity, 0, { ...FADE, onComplete: finish })
        return
      }
      // Into its tile, which may only be there from the next frame, or back where it was taken from.
      const target = () => {
        const tile = result === 'pinned' || fromZone ? into?.tileIcon(normalized.key) : icon?.isConnected ? icon : null
        return tile ? centreOf(tile) : from
      }
      requestAnimationFrame(() => fly(() => from, target, [scale.get(), 1], finish))
    }
    const up = end(true)
    const cancel = end(false)
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
    addEventListener('pointercancel', cancel)
    // Before anything on the page hears it.
    addEventListener('keydown', cancel, { capture: true })
    stop = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      removeEventListener('pointercancel', cancel)
      removeEventListener('keydown', cancel, { capture: true })
      document.documentElement.removeAttribute('data-pin-dragging')
      updateHovers(undefined)
      stop = undefined
    }
  }

  const dispose = () => {
    stop?.()
    flight?.stop()
    settle?.()
  }
  return { start, dispose }
}

/**
 * Dragging to pin to the sidebar with a mouse, from wherever something can be pinned from: a
 * workspace's row or tile, a row or card of the library, the title of what is shown beside the
 * page. Past a few pixels a copy of its icon lifts off it and floats to the pointer, jiggling, which
 * it then follows. Let go of over the pinned area (`usePinZone`) it is pinned at the place nearest,
 * or a tile moved there, and the icon flies into its tile; a tile let go of outside it is unpinned,
 * and its icon fades. Escape, or a drop elsewhere, sends the icon back. A finger does not drag: a
 * long press is the row's menu. Start a drag from an element with `usePinTrigger`.
 */
export const PinDragProvider = ({ children }: { children: ReactNode }) => {
  const [drag, setDrag] = useState<PinDrag>()
  const [zones] = useState(() => new Set<RegisteredPinZone>())
  const [hoverTargets] = useState(() => new Set<PinHoverTarget>())
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const scale = useMotionValue(1)
  const opacity = useMotionValue(1)
  // Made once: what it moves and shows stays the same from one render to the next.
  const [drags] = useState(() => dragging({ x, y, scale, opacity }, zones, hoverTargets, setDrag))
  useEffect(() => drags.dispose, [drags])
  const value = useMemo<PinDragState>(() => ({ drag, start: drags.start, zones, hoverTargets }), [drag, drags, zones, hoverTargets])

  const willRemove = Boolean(drag && !drag.result && isFromZone(drag) && !drag.over && drag.occupiedZone === undefined)

  return (
    <PinDragContext.Provider value={value}>
      {children}
      {drag && createPortal(
        <motion.div aria-hidden="true" className="pointer-events-none fixed top-0 left-0 z-50" style={{ x, y, opacity }}>
          <motion.div className="relative -translate-x-1/2 -translate-y-1/2" style={{ scale }}>
            <span
              className={cn(
                'absolute -top-6 left-1/2 -translate-x-1/2 text-kumo-subtle transition-[opacity,transform] duration-150 motion-reduce:transition-none',
                willRemove ? 'translate-y-0 scale-100 opacity-100' : 'translate-y-1 scale-75 opacity-0',
              )}
            >
              <Delete02Icon className="size-3.5" />
            </span>
            <span className={cn('flex transition-[filter] duration-300', drag.result ? 'drop-shadow-none' : 'jiggle drop-shadow-lg')}>{drag.ghost}</span>
          </motion.div>
        </motion.div>,
        document.body,
      )}
    </PinDragContext.Provider>
  )
}

/** A `PinDragProvider` where there is none around it already, as in the gallery: otherwise only what is in it. */
export const PinDragScope = ({ children }: { children: ReactNode }) =>
  useContext(PinDragContext) ? children : <PinDragProvider>{children}</PinDragProvider>

/** What is being dragged to be pinned, if anything. */
export const usePinDrag = () => useContext(PinDragContext)?.drag

/**
 * What to spread on an element for what is in it to be dragged to the sidebar to be pinned:
 * `sourceOf` says what the element pressed (`target`) is of, if anything, `within` being the one
 * it is spread on. Nothing where there is no `PinDragProvider`.
 */
export const usePinTrigger = (sourceOf: (target: Element, within: Element) => PinSource | undefined) => {
  const start = useContext(PinDragContext)?.start
  const latest = useRef(sourceOf)
  useEffect(() => {
    latest.current = sourceOf
  })
  if (!start) return {}
  return {
    onPointerDown: (event: ReactPointerEvent) => {
      const source = event.target instanceof Element ? latest.current(event.target, event.currentTarget) : undefined
      if (source) start(event, source)
    },
    // A link is the browser's to drag otherwise, which would end this drag.
    onDragStart: (event: DragEvent) => {
      if (event.target instanceof Element && latest.current(event.target, event.currentTarget)) event.preventDefault()
    },
  }
}

/**
 * Has what is in it dragged to the sidebar to pin `source`, a copy of its icon (marked
 * `data-pin-icon`) lifting off it, as anywhere else something is pinned from. Not where it is a row
 * or a card that is dragged to put it in another order (`data-reorderable`), which a drag is
 * already, nor without a `source`. It is laid out as what is in it would be.
 */
export const PinTrigger = ({ source, children }: { source?: Omit<PinSource, 'from'>; children: ReactNode }) => {
  const trigger = usePinTrigger((_, within) =>
    source && !within.closest('[data-reorderable]') ? { ...source, from: within.querySelector('[data-pin-icon]') } : undefined)
  return <div className="contents" {...trigger}>{children}</div>
}

/** Makes `zone` where what is dragged to be pinned is let go of while it is mounted, as it was last given. */
export const usePinZone = (zone: PinZone) => {
  const zones = useContext(PinDragContext)?.zones
  const fallbackId = useId()
  const zoneId = zone.id ?? fallbackId
  const latest = useRef(zone)
  useEffect(() => {
    latest.current = zone
  })
  useEffect(() => {
    if (!zones) return
    const registered: RegisteredPinZone = {
      id: zoneId,
      has: (...args) => latest.current.has(...args),
      place: (...args) => latest.current.place(...args),
      drop: (...args) => latest.current.drop(...args),
      unpin: (...args) => latest.current.unpin(...args),
      tileIcon: (...args) => latest.current.tileIcon(...args),
    }
    zones.add(registered)
    return () => {
      zones.delete(registered)
    }
  }, [zones, zoneId])
}

/**
 * Spring-loaded hover action during a pin drag: hovering the dragged icon over the returned `ref`
 * for `delay` ms triggers `onTrigger` (for example, navigating to `/` when hovering the Home button)
 * without interrupting the drag.
 */
export const usePinHover = (onTrigger: (() => void) | undefined, delay = 380) => {
  const hoverTargets = useContext(PinDragContext)?.hoverTargets
  const ref = useRef<HTMLSpanElement>(null)
  const [hovering, setHovering] = useState(false)
  const latest = useRef(onTrigger)
  useEffect(() => {
    latest.current = onTrigger
  })
  useEffect(() => {
    if (!hoverTargets) return
    const target: PinHoverTarget = {
      contains: (x, y) => {
        const box = ref.current?.getBoundingClientRect()
        return box !== undefined && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
      },
      onHover: (next) => setHovering((current) => (current === next ? current : next)),
    }
    hoverTargets.add(target)
    return () => {
      hoverTargets.delete(target)
      setHovering(false)
    }
  }, [hoverTargets])
  useEffect(() => {
    if (!hovering || !latest.current) return
    const timer = setTimeout(() => {
      latest.current?.()
    }, delay)
    return () => clearTimeout(timer)
  }, [hovering, delay])
  return { ref, hovering }
}
