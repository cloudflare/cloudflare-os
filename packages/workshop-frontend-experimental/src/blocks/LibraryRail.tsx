import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { motion, useMotionValue, useMotionValueEvent, useSpring, useTransform, type MotionValue } from 'motion/react'
import { useReducedMotion } from '@gadgets/ui'
import { cn } from '@cloudflare/kumo/utils'
import { SMOOTH } from '@/components/pill'

export type LibraryRailItem = {
  key: string
  /** What it is: a file's name, an output's title. */
  title: string
  /** What kind of thing it is. */
  icon?: ReactElement
}

export type LibraryRailProps = {
  /** What there is to show, top to bottom: all of it, as close together as the room needs. */
  items: readonly LibraryRailItem[]
  onSelect: (key: string) => void
  /** Out for as long as it is set, to show where the pane went as it is put away, as icons alone. */
  hint?: boolean
  /** It came out, or went back in, for whoever places it to make room for it. */
  onReach?: (out: boolean) => void
  /** How far past its box's far side the window's edge is, in pixels: the room past the page, which a pointer in brings it out. */
  edgeInset?: number
  /**
   * How much of its box, in pixels from its near side, the page is over, as the page moves in and
   * out of the room it makes for it: the icons go under the page's edge. Left out, it fades instead.
   */
  covered?: MotionValue<number>
}

// Once out, how far into the page it stays out for the pointer, past its own box, and how far
// above and below it.
const STAYS = { inward: 40, vertical: 24 }
// The room an icon has, at most, and the icon in it, at rest and at the pointer: closer and
// smaller where there are more than fit.
const MOST_PITCH = 32
const ICON = 24
const MAGNIFIED = 44
// How far from the pointer, in pixels, the icons grow by, as a dock's do, with them as far apart as
// they can be: closer together, as many of them grow, by less.
const REACH = 56
// Where there are more than fit, the room kept from them at rest for the ones the pointer grows to push into.
const SPARE = 100
// The widest a name is, at the pointer, and narrower with distance, cut short in its middle to fit.
const WIDEST_NAME = 240
// The room in a name's bubble around the name itself.
const NAME_PADDING = 20
// Cut shorter than this many characters either side of its ellipsis, a name is left out. It goes
// over the last this many pixels of room before that, fading, shrinking a little and tucking in
// towards its icon, rather than all at once.
const LEAST_KEPT = 2
const GOING_OVER = 28
const TUCKS_BY = 8

/** `name` with `kept` of its characters, half of them either side of an ellipsis. */
const cutMiddle = (name: string, kept: number) =>
  `${name.slice(0, Math.ceil(kept / 2)).trimEnd()}…${name.slice(name.length - Math.floor(kept / 2)).trimStart()}`

/** The least room `name` is shown in by `fitMiddle`: whole, or with `LEAST_KEPT` either side of its ellipsis. */
export const leastRoom = (name: string, measure: (text: string) => number) =>
  name.length <= LEAST_KEPT * 2 ? measure(name) : Math.min(measure(name), measure(cutMiddle(name, LEAST_KEPT * 2)))

/**
 * As much of `name` as fits in `width` as `measure` measures it, cut short in its middle as a
 * Mac's Finder does, the same number of characters kept either side of an ellipsis: whole where it
 * fits, and nothing where fewer than `LEAST_KEPT` either side would.
 */
export const fitMiddle = (name: string, width: number, measure: (text: string) => number) => {
  if (measure(name) <= width) return name
  const cut = (kept: number) => cutMiddle(name, kept)
  // The most characters kept that fit, by halves.
  let fits = 0
  let fitsNot = name.length
  while (fitsNot - fits > 1) {
    const kept = Math.floor((fits + fitsNot) / 2)
    if (measure(cut(kept)) <= width) fits = kept
    else fitsNot = kept
  }
  return fits < LEAST_KEPT * 2 ? '' : cut(fits)
}

// What measures text as a name is drawn, in the font it is drawn in.
let measuring: CanvasRenderingContext2D | null | undefined
const measureIn = (font: string) => (text: string) => {
  measuring ??= document.createElement('canvas').getContext('2d')
  if (!measuring) return 0
  measuring.font = font
  return measuring.measureText(text).width
}

/** 1 at the pointer, falling away to nothing about `reach` from it. */
const nearness = (distance: number, reach: number) => Math.exp(-((distance / reach) ** 2))

/** How the icons are laid out: how many, how far apart from where, how big at rest, and in how much room. */
type Dock = { count: number; pitch: number; top: number; icon: number; height: number; width: number }

type DockSlot = { middle: number; size: number; amount: number }
const EMPTY_SLOT: DockSlot = { middle: 0, size: ICON, amount: 0 }

/**
 * Where each icon is and how big, as a dock lays them out: each grows towards the pointer, the
 * nearer the more, and pushes the others away from it, so that the one under the pointer stays
 * under it. Measured from where they are at rest, so that growing moves nothing it is measured by.
 * They are pushed no further than the ends of the room they have: short of room, they
 * are pushed less, and overlap.
 */
const layOut = ({ count, pitch, top, icon, height }: Dock, pointer: number, near: number): DockSlot[] => {
  if (count === 0) return []
  const rest = (index: number) => top + pitch * (index + 0.5)
  const reach = (REACH * pitch) / MOST_PITCH
  const amounts = Array.from({ length: count }, (_, index) => near * nearness(Math.abs(pointer - rest(index)), reach))
  const growth = amounts.map((amount) => (MAGNIFIED - icon) * amount)
  const total = growth.reduce((sum, grown) => sum + grown, 0)
  // How much of the growth is above the pointer, which is what moves up, and the rest down.
  const above = growth.reduce((sum, grown, index) => sum + grown * Math.min(1, Math.max(0, (pointer - (rest(index) - pitch / 2)) / pitch)), 0)
  const below = total - above
  const upRoom = Math.max(0, rest(0) - (icon + growth[0]!) / 2)
  const downRoom = Math.max(0, height - rest(count - 1) - (icon + growth[count - 1]!) / 2)
  const up = above > upRoom ? upRoom / above : 1
  const down = below > downRoom ? downRoom / below : 1
  let before = 0
  return amounts.map((amount, index) => {
    const shift = before + growth[index]! / 2 - above
    before += growth[index]!
    return { middle: rest(index) + shift * (shift < 0 ? up : down), size: icon + growth[index]!, amount }
  })
}

const Entry = ({ index, dockWidth, layout, covered, item, tabbable, onSelect, onKeyDown }: {
  index: number
  dockWidth: number
  /** Shared layout for all entries, computed once per pointer update (`layOut`). */
  layout: MotionValue<DockSlot[]>
  /** How far into the rail's box the page's edge is, which the icons are cut off at (`LibraryRailProps`). */
  covered?: MotionValue<number>
  item: LibraryRailItem
  tabbable: boolean
  onSelect: () => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}) => {
  const at = () => layout.get()[index] ?? EMPTY_SLOT
  const size = useTransform(() => at().size)
  const y = useTransform(() => {
    const slot = at()
    return slot.middle - slot.size / 2
  })
  const nameWidth = useTransform(() => WIDEST_NAME * at().amount)
  // The name is written into its bubble as it is fitted, as often as the pointer moves, rather than
  // rendered. How far it is there, 0 to 1, is how much room it has past the least it is shown in.
  // Plain function (not `useEffectEvent`): `useTransform` synchronously sets `nameWidth` during
  // render when `dock` changes, which fires `'change'` listeners during render.
  const nameBox = useRef<HTMLSpanElement>(null)
  const nameThere = useMotionValue(0)
  const titleRef = useRef(item.title)
  titleRef.current = item.title
  const fitName = (width: number) => {
    const box = nameBox.current
    if (!box) return
    const title = titleRef.current
    const measure = measureIn(getComputedStyle(box).font)
    const room = width - NAME_PADDING
    const there = Math.min(1, Math.max(0, (room - leastRoom(title, measure)) / GOING_OVER))
    // Going, it keeps what it last said, rather than nothing.
    const fitted = there > 0 ? fitMiddle(title, room, measure) : ''
    if (fitted && box.textContent !== fitted) box.textContent = fitted
    nameThere.set(fitted ? there : 0)
  }
  useMotionValueEvent(nameWidth, 'change', fitName)
  useLayoutEffect(() => fitName(nameWidth.get()), [item.title, nameWidth])
  const nameScale = useTransform(() => (0.8 + 0.2 * at().amount) * (0.85 + 0.15 * nameThere.get()))
  const nameX = useTransform(() => TUCKS_BY * (1 - nameThere.get()))
  const nameShown = useTransform(() => (nameThere.get() > 0 ? 'block' : 'none'))
  // The nearest over the rest.
  const zIndex = useTransform(() => Math.round(at().amount * 100))
  // In the middle of the room, growing about its middle, with its name before it.
  const right = useTransform(() => (dockWidth - at().size) / 2)
  // Under the page's edge, as far as the page is over it.
  const iconClip = useTransform(() => {
    const under = (covered?.get() ?? 0) - right.get()
    return under > 0.5 ? `inset(0 0 0 ${under}px)` : 'none'
  })
  return (
    <motion.button
      type="button"
      aria-label={item.title}
      tabIndex={tabbable ? 0 : -1}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      data-rail-item
      className="group/entry pointer-events-auto absolute top-0 flex cursor-pointer items-center gap-1.5 outline-none"
      style={{ y, right, height: size, zIndex }}
    >
      {/* Its name, over the page and before its icon, as a tooltip is: as much of it as there is room for (`fitMiddle`). */}
      <motion.span
        ref={nameBox}
        aria-hidden="true"
        className="rounded-full bg-kumo-base px-2.5 py-1 text-sm whitespace-pre text-kumo-default shadow-sm ring-1 ring-kumo-line"
        style={{ scale: nameScale, originX: 1, x: nameX, opacity: nameThere, display: nameShown }}
      />
      <motion.span
        aria-hidden="true"
        className="flex shrink-0 items-center justify-center rounded-full bg-kumo-base text-kumo-subtle shadow-sm ring-1 ring-kumo-line group-hover/entry:text-kumo-default group-focus-visible/entry:ring-2 group-focus-visible/entry:ring-kumo-brand [&>svg]:size-[55%]"
        style={{ width: size, height: size, clipPath: iconClip }}
      >
        {item.icon}
      </motion.span>
    </motion.button>
  )
}

/**
 * What can be shown beside the page, along its far edge while the pane is away, as a contents
 * page's margin has its headings: an icon for each, all of them, as close together as the room
 * needs, in room the page makes for them. It comes out for a pointer past the page's edge, or the
 * keyboard's focus. The icons magnify towards the pointer, or the focus, as a dock's do, each with
 * its name beside it over the page, smaller and cut shorter with distance, until it is the icon
 * alone. Clicking one shows it. Up and down move the focus along them.
 */
export const LibraryRail = ({ items, onSelect, hint = false, onReach, edgeInset = 0, covered }: LibraryRailProps) => {
  const reduceMotion = useReducedMotion()
  const box = useRef<HTMLElement>(null)
  const [{ width, height }, setSize] = useState({ width: 0, height: 0 })
  const [near, setNear] = useState(false)
  const [over, setOver] = useState(false)
  const [focused, setFocused] = useState<number>()
  const [tabbableKey, setTabbableKey] = useState<string>()
  const pointerY = useMotionValue(-1000)
  const easedY = useSpring(pointerY, SMOOTH)
  const nearMotion = useMotionValue(0)
  const easedNear = useSpring(nearMotion, SMOOTH)
  const activeFocused = focused !== undefined && focused < items.length ? focused : undefined
  const activeTabbableKey = items.some(({ key }) => key === tabbableKey) ? tabbableKey : items[0]?.key
  const forPointer = near || over
  const out = forPointer || activeFocused !== undefined || hint

  const pitch = items.length === 0 ? 0 : Math.min(MOST_PITCH, Math.max(height - SPARE, height / 2) / items.length)
  const dock: Dock = { count: items.length, pitch, top: (height - pitch * items.length) / 2, icon: Math.min(ICON, pitch * 0.8), height, width }
  const activePointerY = reduceMotion ? pointerY : easedY
  // Computed once per pointer update and shared across all entries.
  const layout = useTransform(() => layOut(dock, activePointerY.get(), easedNear.get()))

  useEffect(() => {
    const element = box.current!
    const observer = new ResizeObserver(() => setSize({ width: element.clientWidth, height: element.clientHeight }))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const reached = useEffectEvent((isOut: boolean) => onReach?.(isOut))
  useEffect(() => reached(out), [out])
  useEffect(() => () => reached(false), [])
  useEffect(() => nearMotion.set(forPointer || activeFocused !== undefined ? 1 : 0), [forPointer, activeFocused, nearMotion])
  // Without the pointer by it, what is focused is magnified as if the pointer were there.
  const pointTo = useEffectEvent((y: number) => {
    if (reduceMotion) easedY.jump(y)
    pointerY.set(y)
  })
  useEffect(() => {
    if (activeFocused !== undefined && !forPointer) pointTo(dock.top + pitch * (activeFocused + 0.5))
  }, [activeFocused, forPointer, dock.top, pitch])

  const moved = useEffectEvent((event: PointerEvent) => {
    // A finger has nothing to bring it out with until it touches.
    if (event.pointerType === 'touch') return
    const rect = box.current!.getBoundingClientRect()
    const pageEdge = rect.right - edgeInset
    const within = event.clientY >= rect.top && event.clientY <= rect.bottom
    const stays = near && event.clientX >= rect.left - STAYS.inward && event.clientY >= rect.top - STAYS.vertical && event.clientY <= rect.bottom + STAYS.vertical
    // Only past the page's edge, not near it within the page: the last of the page is its scrollbar's,
    // which a pointer after it would otherwise move away from under it.
    const isNear = stays || (within && event.clientX >= pageEdge)
    setNear(isNear)
    if (isNear || over) pointTo(event.clientY - rect.top)
  })
  useEffect(() => {
    const listener = (event: PointerEvent) => moved(event)
    const left = () => setNear(false)
    window.addEventListener('pointermove', listener)
    document.documentElement.addEventListener('pointerleave', left)
    return () => {
      window.removeEventListener('pointermove', listener)
      document.documentElement.removeEventListener('pointerleave', left)
    }
  }, [])

  const keyed = (index: number) => (event: KeyboardEvent<HTMLButtonElement>) => {
    const to = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: items.length - 1 }[event.key]
    if (to === undefined) return
    event.preventDefault()
    box.current!.querySelectorAll<HTMLButtonElement>('[data-rail-item]')[Math.max(0, Math.min(items.length - 1, to))]?.focus()
  }

  return (
    <nav
      ref={box}
      aria-label="Library"
      onPointerEnter={() => setOver(true)}
      onPointerLeave={() => setOver(false)}
      onFocus={(event) => {
        const index = [...box.current!.querySelectorAll('[data-rail-item]')].indexOf(event.target)
        if (index < 0) return
        setFocused(index)
        setTabbableKey(items[index]?.key)
      }}
      onBlur={(event) => {
        if (!box.current!.contains(event.relatedTarget)) setFocused(undefined)
      }}
      // Only its icons and names take the pointer, and only while out, so that nothing is in the way otherwise.
      className={cn(
        'pointer-events-none absolute inset-0 transition-[opacity,translate] duration-200 ease-out motion-reduce:transition-none',
        !out && '[&_[data-rail-item]]:pointer-events-none',
        // With no page to go under, it fades.
        !covered && (out ? 'opacity-100' : 'translate-x-2 opacity-0'),
      )}
    >
      <div className="absolute inset-0">
        {items.map((item, index) => (
          <Entry
            key={item.key}
            index={index}
            dockWidth={width}
            layout={layout}
            covered={covered}
            item={item}
            tabbable={item.key === activeTabbableKey}
            onSelect={() => onSelect(item.key)}
            onKeyDown={keyed(index)}
          />
        ))}
      </div>
    </nav>
  )
}
