import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { AnimatePresence, animate, motion, motionValue, useMotionValue, useMotionValueEvent, useTransform, type MotionStyle, type MotionValue } from 'motion/react'
import { Button, useMotionTransition, useReducedMotion } from '@gadgets/ui'
import { ArrowDown01Icon, Cancel01Icon, Tick02Icon } from '@/components/icons'
import './InteractionDock.css'

/** What swiping a waiting card to one side does: what its button on that side does. */
export type InteractionDockAction = {
  /** As the button says it: "Approve", "Deny". */
  label: string
  onAct: () => unknown
}

export type InteractionDockItem = {
  /** Stable identifier for this pending decision or confirmation. */
  key: string
  /** What swiping it right does: its yes (Approve, Keep, Set up). Left out, that way does nothing. */
  approve?: InteractionDockAction
  /** What swiping it left does: its no (Deny). */
  deny?: InteractionDockAction
  /** The interactive card (`KeepChangesCard`, `ActionCard`, `ConnectionRequestCard`, `WebFetchRequestCard`). */
  content: ReactNode
}

export type InteractionDockProps = {
  /** Waiting interactive cards, piled over the composer when several wait at once. */
  items: readonly InteractionDockItem[]
  /** Approves every directly approvable card waiting in the dock (actions, web fetches, changes). */
  approveAll?: { onApprove: () => void | Promise<unknown>; busy?: boolean }
}

const ENTER_SPRING = { type: 'spring', stiffness: 460, damping: 36 } as const
/** What the pile does by itself: a card answered, one arriving, the cards laid out or piled again. */
const CARD_SPRING = { type: 'spring', stiffness: 420, damping: 34 } as const
/** A flip, from one card to the next, with no overshoot. */
const FLIP_SPRING = { type: 'spring', stiffness: 260, damping: 32 } as const
/** How far the first and second card behind the front one show over its top edge. */
const PEEK = [0, 9, 16] as const
const SCALE = [1, 0.975, 0.95] as const
/** The room the pile takes over the front card. */
const PILE_ROOM = 18
/** The front card's bottom edge is this far into the composer's own top padding (`-mb-1`). */
const OVERLAP = 4
/** How far the front card comes down, and how much larger it gets, as it fades away. */
const GONE_DROP = 22
const GONE_SCALE = 1.03
/** How far a swipe or drag goes to flip one card, start to finish. */
const DRAG_TRAVEL = 120
/** A pointer that has moved less than this has pressed, not dragged. */
const DRAG_SLOP = 6
/** Let go of this far through a flip, the pile goes on to the next card rather than back. */
const GOES_ON_FROM = 0.4
/** How far a card is swiped sideways for letting go to answer it. */
const SWIPE_ANSWERS_AT = 96
/** Where a card that was answered goes off to, fading from a little short of it. */
const SWIPED_AWAY = 340
/** A card answered and still waiting this long after is back where it was. */
const BACK_AFTER = 600
/** Let go of faster than this (px/ms), the pile goes the way it was thrown. */
const THROWN_OVER = 0.35
/** How far a trackpad scrolls to ask for the next card. */
const WHEEL_FLIPS_AFTER = 24
/** A trackpad that has sent nothing for this long has ended its push. */
const PUSH_ENDS_AFTER = 100
/** As many events in a row, each no larger than the last, are a trackpad coasting. */
const COASTS_AFTER = 6
/** Notches of a mouse's wheel closer together than this are one card. */
const NOTCHES_APART = 140
/** How much further back each card behind the front one is shaded, in percent. */
const SHADE = 2

// Whether a wheel event is a notch of a mouse's wheel rather than part of a trackpad's stream.
// One that scrolls by lines is. Otherwise the legacy `wheelDelta` tells them apart where there
// is one: a notch is a whole multiple of 120 there whatever it scrolls by, while a trackpad's is
// three times what it scrolls by.
const notched = (event: WheelEvent) => {
  if (event.deltaMode !== 0) return true
  const legacy = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY
  return legacy !== undefined && legacy !== 0 && legacy % 120 === 0 && Math.abs(legacy + event.deltaY * 3) > 1
}

const ANSWER = 'inline-flex size-10 shrink-0 items-center justify-center rounded-full transition-colors'

const clamp = (value: number) => Math.max(0, Math.min(1, value))
const lerp = (from: number, to: number, amount: number) => from + (to - from) * amount
const wrap = (index: number, count: number) => ((index % count) + count) % count

type Pose = { x: number; y: number; rotate: number; scale: number }
const FRONT: Pose = { x: 0, y: 0, rotate: 0, scale: 1 }

// A neat pile: each card behind the front one square to it, a little smaller and a little higher.
const poseAt = (depth: number, raised: boolean): Pose => {
  if (depth === 0) return FRONT
  // Further back than shows: behind the others, out of sight.
  if (depth > 2) return { x: 0, y: -PEEK[2], rotate: 0, scale: SCALE[2] }
  return { x: 0, y: -(PEEK[depth] + (raised ? 3 * depth : 0)), rotate: 0, scale: SCALE[depth] }
}

const shadeAt = (depth: number) => SHADE * Math.min(depth, 2)
// Only the two cards behind the front one are drawn. The rest are in the same place as the last
// of those, where their outlines, each see-through, would add up to one much darker than the
// others.
const solidAt = (depth: number) => (depth > 2 ? 0 : 1)

const between = (from: Pose, to: Pose, amount: number): Pose => ({
  x: lerp(from.x, to.x, amount),
  y: lerp(from.y, to.y, amount),
  rotate: lerp(from.rotate, to.rotate, amount),
  scale: lerp(from.scale, to.scale, amount),
})

// Where a card is and how tall, as values of its own rather than as props, so that the wheel
// moves the pile without rendering it.
type Placed = {
  x: MotionValue<number>
  y: MotionValue<number>
  rotate: MotionValue<number>
  scale: MotionValue<number>
  z: MotionValue<number | string>
  height: MotionValue<number | string>
  /** How much of what it holds shows: all of it at the front, none of it behind. */
  shown: MotionValue<number>
  /** How much of the card itself is there: it fades away as it leaves the front. */
  solid: MotionValue<number>
  /** How far back it is shaded, in percent: none at the front. */
  shade: MotionValue<number>
  element: HTMLDivElement | null
  content: HTMLDivElement | null
  /** Placed before, so that it moves to where it goes rather than appearing there. */
  placed: boolean
}

const newPlaced = (): Placed => ({
  x: motionValue(0),
  y: motionValue(0),
  rotate: motionValue(0),
  scale: motionValue(1),
  z: motionValue<number | string>('auto'),
  height: motionValue<number | string>('auto'),
  shown: motionValue(1),
  solid: motionValue(1),
  shade: motionValue(0),
  element: null,
  content: null,
  placed: false,
})

type Playing = ReturnType<typeof animate>

/**
 * What waits on the user (action approvals, connection requests, web fetch approvals, Keep
 * changes), floating over the composer, oldest first. Several are a neat pile with the front card
 * whole, the rest made its size behind it. They are flipped through a card at a time: the front
 * card comes down a little towards whoever looks at it and fades away as the rest come forward a
 * place, and is the last sheet of the pile from the same moment, never carried round to it.
 * Dragged up or down, the flip is exactly as far along as the pointer has gone, and back again if
 * the pointer is; a push of the wheel plays it. Swiped sideways, the front card is answered: its
 * yes to the right and its no to the left, as its buttons are. Clicking the pile lays the cards out over the
 * conversation, which fades to the background behind them.
 */
export const InteractionDock = ({ items, approveAll }: InteractionDockProps) => {
  const reduced = useReducedMotion()
  const enterTransition = useMotionTransition(ENTER_SPRING)

  // First in, first out: a card keeps its place for as long as it waits, and a new one joins the end.
  const [order, setOrder] = useState<string[]>(() => items.map((item) => item.key))
  const nextOrder = useMemo(() => {
    const waiting = new Set(items.map((item) => item.key))
    const kept = order.filter((key) => waiting.has(key))
    const seen = new Set(kept)
    for (const item of items) {
      if (seen.has(item.key)) continue
      kept.push(item.key)
      seen.add(item.key)
    }
    return kept
  }, [items, order])
  if (nextOrder.length !== order.length || nextOrder.some((key, index) => key !== order[index])) setOrder(nextOrder)
  const ordered = useMemo(() => {
    const byKey = new Map(items.map((item) => [item.key, item]))
    return nextOrder.flatMap((key) => byKey.get(key) ?? [])
  }, [items, nextOrder])

  // The card at the front of the pile. Once it is answered, the one after it takes its place.
  const [front, setFront] = useState<{ key: string | undefined; index: number }>({ key: items[0]?.key, index: 0 })
  let frontIndex = front.key === undefined ? -1 : nextOrder.indexOf(front.key)
  if (frontIndex < 0 && nextOrder.length > 0) frontIndex = front.index < nextOrder.length ? front.index : 0
  const frontKey = nextOrder[frontIndex]
  if (frontKey !== front.key || (frontIndex >= 0 && frontIndex !== front.index)) setFront({ key: frontKey, index: Math.max(0, frontIndex) })

  const [expanded, setExpanded] = useState(false)
  const [raised, setRaised] = useState(false)
  // How far the front card is swiped sideways, right or left of where it rests, and which of
  // its answers letting go there gives.
  const swipe = useMotionValue(0)
  const [answering, setAnswering] = useState(0)
  useMotionValueEvent(swipe, 'change', (by) => setAnswering(by >= SWIPE_ANSWERS_AT ? 1 : by <= -SWIPE_ANSWERS_AT ? -1 : 0))
  // Each answer grows from nothing, where the card is swiped away from, to its size by the time
  // letting go gives it.
  const approveSize = useTransform(swipe, [8, SWIPE_ANSWERS_AT], [0, 1])
  const denySize = useTransform(swipe, [-SWIPE_ANSWERS_AT, -8], [1, 0])
  // In the middle of what the card has uncovered, however far that is.
  const approveRoom = useTransform(swipe, (by) => Math.max(0, by))
  const denyRoom = useTransform(swipe, (by) => Math.max(0, -by))
  const zoneRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const dockHeight = useMotionValue<number | string>('auto')

  const count = ordered.length
  const multiple = count > 1
  const laidOut = multiple && expanded
  const piled = multiple && !expanded
  // One card or a pile of them, the front one is answered by swiping it.
  const swipeable = count > 0 && !laidOut

  const cards = useRef(new Map<string, Placed>()).current
  const cardOf = (key: string) => {
    let card = cards.get(key)
    if (!card) {
      card = newPlaced()
      cards.set(key, card)
    }
    return card
  }

  // The pile as the wheel has it, ahead of what is rendered: which card is at the front, and how
  // far the flip from it has gone, towards the next (up to 1) or the one before (down to -1).
  const pile = useRef({
    at: 0,
    key: undefined as string | undefined,
    turned: 0,
    /** The front card on its way off, or back, once it is let go of; and which answer that was. */
    swiping: undefined as Playing | undefined,
    acts: 0,
    /** What it was last placed for, to tell a render that only follows the wheel from a change. */
    seen: '',
    /** The front card's height it rests at, or `NaN` while it is turned. */
    rest: Number.NaN,
    round: 0,
    /** Whether it was last placed laid out, and where its cards were before what is being rendered. */
    flat: false,
    before: undefined as Map<string, DOMRect> | undefined,
    playing: [] as Playing[],
    /** The flip playing by itself, and the card it is heading for: the next (1), the one before (-1), or back (0). */
    settling: undefined as Playing | undefined,
    heading: 0,
  }).current
  const frontItem = ordered[frontIndex]
  // What is drawn, for what places the pile between renders (a drag, the wheel, a flip playing).
  // Kept as of what is drawn, not of what is being rendered: a frame can come between the two,
  // and would place the cards to come by where the pile still is.
  const now = useRef({ keys: nextOrder, raised, laidOut, reduced, front: frontItem })
  useLayoutEffect(() => {
    now.current = { keys: nextOrder, raised, laidOut, reduced, front: frontItem }
  })

  const sheet = useRef(newPlaced()).current
  const heightOf = (key: string) => cards.get(key)?.content?.offsetHeight ?? 0
  const place = useRef<(how: 'now' | 'eased') => void>(() => {})
  place.current = (how) => {
    const { keys, raised: lifted, laidOut: flat, reduced: still } = now.current
    for (const playing of pile.playing) playing.stop()
    pile.playing = []
    const round = ++pile.round
    const size = keys.length
    if (size === 0) return
    // Between a card going from the front and the pile being placed again for that, what is
    // drawn is ahead of where the pile is: a frame of something still playing would put the
    // next card at the front at once, with nothing left for it to ease from.
    if (how === 'now' && !flat && keys[wrap(pile.at, size)] !== pile.key) return

    const move = (card: Placed, value: MotionValue<number>, to: number) => {
      if (how === 'now' || still || !card.placed) value.set(to)
      else pile.playing.push(animate(value, to, CARD_SPRING))
    }
    // `own` is the height of what it holds, which it is left to once it is there, so that it
    // grows with what opens in it.
    const resize = (value: MotionValue<number | string>, to: number, own: boolean, measured: number, placed: boolean) => {
      if (how === 'now' || still || !placed) {
        value.set(own ? 'auto' : to)
        return
      }
      if (typeof value.get() !== 'number') value.set(measured)
      const playing = animate(value as MotionValue<number>, to, CARD_SPRING)
      pile.playing.push(playing)
      if (own) void playing.then(() => {
        if (pile.round === round) value.set('auto')
      })
    }

    if (flat) {
      sheet.solid.set(0)
      dockHeight.set('auto')
      pile.rest = Number.NaN
      for (const key of keys) {
        const card = cards.get(key)
        if (!card) continue
        move(card, card.x, 0)
        move(card, card.y, 0)
        move(card, card.rotate, 0)
        move(card, card.scale, 1)
        move(card, card.shown, 1)
        move(card, card.solid, 1)
        move(card, card.shade, 0)
        card.z.set('auto')
        resize(card.height, heightOf(key), true, heightOf(key), card.placed)
        card.placed = true
      }
      return
    }

    // A flip is always from one card to the one after it: turned backwards, it is the flip from
    // the card before, part undone. `leaving` is the card that leaves the front for the back.
    const turned = size > 1 ? pile.turned : 0
    const at = wrap(pile.at, size)
    const from = turned >= 0 ? at : wrap(at - 1, size)
    const along = turned >= 0 ? turned : 1 + turned
    const leaving = keys[from]
    const leavingHeight = heightOf(leaving)
    const comingHeight = size > 1 ? heightOf(keys[wrap(from + 1, size)]) : leavingHeight
    // As the front card goes, the rest come forward a place, and the pile takes the size of the
    // card coming to the front.
    const pileHeight = lerp(leavingHeight, comingHeight, along)
    pile.rest = turned === 0 ? leavingHeight : Number.NaN
    resize(dockHeight, pileHeight, false, pileHeight, typeof dockHeight.get() === 'number')

    for (let depth = 0; depth < size; depth++) {
      const key = keys[wrap(from + depth, size)]
      const card = cards.get(key)
      if (!card) continue
      let pose: Pose
      let z: number
      let height: number
      // What a card holds shows only at the front.
      let shown = 0
      let solid = 1
      // Shaded by how far back it is, and by how far it has come on its way forward.
      let shade = 0
      if (depth === 0 && (along < 1 || size === 1)) {
        // The front card: down a little and a little larger, towards whoever looks at it, and
        // away. What it holds goes first, and the next card's comes only once that has, so
        // that the two are never read through one another.
        // Swiped sideways, it is where the pointer has it, and fades as it goes off.
        const swiped = key === pile.key ? swipe.get() : 0
        pose = { x: swiped, y: GONE_DROP * along, rotate: 0, scale: lerp(1, GONE_SCALE, along) }
        z = size + 1
        height = leavingHeight
        shown = 1 - clamp(along / 0.35)
        solid = (1 - clamp(along / 0.75)) * (1 - clamp((Math.abs(swiped) - SWIPED_AWAY / 2) / (SWIPED_AWAY / 2 - 20)))
      } else if (depth === 0) {
        pose = poseAt(size - 1, lifted)
        z = 0
        height = pileHeight
        shade = shadeAt(size - 1)
        solid = solidAt(size - 1)
      } else {
        pose = between(poseAt(depth, lifted), poseAt(depth - 1, lifted), along)
        z = size - depth
        height = pileHeight
        shade = lerp(shadeAt(depth), shadeAt(depth - 1), along)
        // The third one back comes into sight as it takes the second one's place.
        solid = lerp(solidAt(depth), solidAt(depth - 1), along)
        if (depth === 1) shown = clamp((along - 0.35) / 0.5)
      }
      move(card, card.x, pose.x)
      move(card, card.y, pose.y)
      move(card, card.rotate, pose.rotate)
      move(card, card.scale, pose.scale)
      move(card, card.shown, shown)
      move(card, card.solid, solid)
      move(card, card.shade, shade)
      card.z.set(z)
      resize(card.height, height, depth === 0 && along === 0, heightOf(key), card.placed)
      card.placed = true
    }

    // The card that leaves the front is at the back of the pile from the same moment: a sheet
    // like those behind, which show nothing of what they hold, fades in where it will be, and
    // the card takes its place once it is gone from the front.
    const last = size > 1 ? poseAt(size - 1, lifted) : FRONT
    sheet.x.set(last.x)
    sheet.y.set(last.y)
    sheet.rotate.set(last.rotate)
    sheet.scale.set(last.scale)
    sheet.height.set(pileHeight)
    sheet.shade.set(shadeAt(size - 1))
    sheet.solid.set(size > 1 && along < 1 ? along * solidAt(size - 1) : 0)
  }

  useEffect(() => {
    if (!multiple && expanded) setExpanded(false)
  }, [multiple, expanded])

  // Where the cards are before they are laid out or piled again, read while what is drawn is
  // still as it was.
  const seen = `${nextOrder.join('\n')}\n\n${laidOut}`
  if (laidOut !== pile.flat && !pile.before) {
    const before = new Map<string, DOMRect>()
    for (const [key, card] of cards) if (card.element) before.set(key, card.element.getBoundingClientRect())
    pile.before = before
  }

  // The pile is placed again for what changed by itself: a card answered or arriving, the cards
  // laid out or piled again. A render that only follows a flip changes nothing.
  useLayoutEffect(() => {
    const followsFlip = pile.key === frontKey && pile.seen === seen
    if (!followsFlip) {
      pile.settling?.stop()
      pile.settling = undefined
      pile.heading = 0
      if (pile.key !== frontKey) {
        // The card that was at the front is gone. Swiped away, it goes on off the way it was
        // going as it fades, rather than stopping where it had got to, which reads as the card
        // coming back with the next one's words on it.
        const gone = pile.key === undefined ? undefined : cards.get(pile.key)
        const swiped = swipe.get()
        pile.swiping?.stop()
        pile.acts++
        swipe.jump(0)
        if (gone && Math.abs(swiped) >= SWIPE_ANSWERS_AT && !now.current.reduced) {
          void animate(gone.x, Math.sign(swiped) * SWIPED_AWAY, { duration: 0.24, ease: 'easeOut' })
          void animate(gone.solid, 0, { duration: 0.2, ease: 'easeOut' })
        }
      }
      pile.at = Math.max(0, frontIndex)
      pile.key = frontKey
      pile.turned = 0
    }
    const before = pile.before
    pile.before = undefined
    pile.seen = seen
    pile.flat = laidOut
    // Laid out or piled again, each card starts from where it was and eases to where it goes,
    // rather than being there at once: it is moved back, from where it is now laid out, by how
    // far that is from where it was, and let go. Where it is laid out is read with nothing
    // moving it and the list already the height it is going to be, neither of which is drawn
    // yet, as the values that say so are only drawn with the next frame.
    if (before && !now.current.reduced) {
      const list = listRef.current
      if (list) list.style.height = laidOut || frontKey === undefined ? 'auto' : `${heightOf(frontKey)}px`
      for (const [key, was] of before) {
        const card = cards.get(key)
        const element = card?.element
        if (!card || !element) continue
        const moved = element.style.transform
        element.style.transform = 'none'
        const is = element.getBoundingClientRect()
        element.style.transform = moved
        if (is.width === 0 || was.width === 0) continue
        // Jumped there, with no speed of its own: set, the leap would count as how fast it was
        // going, and throw it past where it starts from.
        card.x.jump(was.left + was.width / 2 - (is.left + is.width / 2))
        card.y.jump(was.top - is.top)
        card.scale.jump(was.width / is.width)
        card.rotate.jump(0)
      }
    }
    place.current(followsFlip && pile.turned !== 0 ? 'now' : 'eased')
  }, [seen, frontKey, frontIndex, laidOut, raised, pile, cards, swipe])

  // How tall the pile is, as it is flipped through and as it settles, for the conversation to
  // fade out against (`ChatLayout`): told as it changes, not as a prop, so that the fade and what
  // is over it go with the pile rather than after it.
  const tell = (height: number | string) => {
    if (typeof height === 'number' && zoneRef.current) zoneRef.current.dataset.dockCard = String(Math.round(height * 10) / 10)
  }
  useMotionValueEvent(dockHeight, 'change', tell)
  useLayoutEffect(() => tell(dockHeight.get()))

  // The cards behind the front one are made its size as it opens what is in it.
  useLayoutEffect(() => {
    const content = frontKey === undefined ? undefined : cards.get(frontKey)?.content
    if (!content || laidOut) return
    const measure = () => {
      const height = content.offsetHeight
      if (height <= 0) return
      if (pile.turned === 0 && !pile.settling && pile.rest !== height) place.current('now')
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(content)
    return () => observer.disconnect()
  }, [frontKey, laidOut, cards, pile])

  useEffect(() => {
    for (const key of cards.keys()) if (!nextOrder.includes(key)) cards.delete(key)
  }, [nextOrder, cards])

  // Answering the front card, and flipping through the pile, a card at a time. Swiped or dragged,
  // by a finger or the mouse, sideways answers the front card as its buttons do, the yes to the
  // right and the no to the left, where they are: it goes with the pointer, and is answered
  // only where it is let go of far enough over. Up and down flips through the pile, which is
  // exactly as far through the flip as the pointer has gone, down for the next card and up for
  // the one before, and goes on to the nearer card only once the pointer lets go. A push of the wheel only asks for the next card or the one before, and the
  // flip plays by itself: a trackpad goes on scrolling after the finger has left it, and nothing
  // says when that was, so the wheel cannot be followed the same way.
  useEffect(() => {
    const zone = zoneRef.current
    if (!zone || !swipeable) return
    const step = (by: number) => {
      const { keys } = now.current
      pile.at = wrap(pile.at + by, keys.length)
      pile.key = keys[pile.at]
      setFront({ key: pile.key, index: pile.at })
    }
    // On, from wherever the flip is, to the next card (1), the one before (-1) or back (0).
    const settle = (to: number) => {
      if (now.current.reduced) {
        if (to !== 0) step(to)
        pile.turned = 0
        place.current('now')
        return
      }
      pile.heading = to
      pile.settling = animate(pile.turned, to, {
        ...FLIP_SPRING,
        onUpdate: (turned) => {
          pile.turned = Math.max(-1, Math.min(1, turned))
          place.current('now')
        },
        onComplete: () => {
          pile.settling = undefined
          pile.heading = 0
          if (to !== 0) step(to)
          pile.turned = 0
          place.current('now')
        },
      })
    }
    // What a flip under way was heading for is where the pile is, at once.
    const finish = () => {
      if (!pile.settling) return
      pile.settling.stop()
      pile.settling = undefined
      if (pile.heading !== 0) step(pile.heading)
      pile.heading = 0
      pile.turned = 0
    }

    // The front card back where it rests, from wherever it was swiped to.
    const rest = () => {
      pile.swiping?.stop()
      pile.swiping = animate(swipe, 0, { ...CARD_SPRING, onUpdate: () => place.current('now') })
    }
    // Swiped far enough and let go of: the card goes on off the way it was going, and what that
    // way stands for is done. It is back where it was a moment after that has settled if it is
    // still waiting then, as when what it asked for did not go through, or only opened
    // something to finish in.
    const act = (side: number, action: InteractionDockAction) => {
      const mine = ++pile.acts
      pile.swiping?.stop()
      pile.swiping = animate(swipe, side * SWIPED_AWAY, { duration: 0.2, ease: 'easeIn', onUpdate: () => place.current('now') })
      void Promise.resolve()
        .then(() => action.onAct())
        .catch(() => {})
        .then(() => setTimeout(() => {
          if (pile.acts === mine) rest()
        }, BACK_AFTER))
    }

    // `start` is where the pointer would be with the card at rest, along the way it is dragged.
    let drag: { id: number; x: number; y: number; start: number; acts: boolean; moved: boolean; trail: Array<{ turned: number; at: number }> } | undefined
    let dragged = false
    const onPointerDown = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, start: 0, acts: false, moved: false, trail: [] }
    }
    const onPointerMove = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return
      if (!drag.moved) {
        const across = event.clientX - drag.x
        const down = event.clientY - drag.y
        // A pointer that has barely moved has only pressed.
        if (Math.max(Math.abs(across), Math.abs(down)) < DRAG_SLOP) return
        // It goes the way it first moves, and keeps to that: sideways answers the front card,
        // and up and down flips through the pile. A flip under way is taken hold of as one,
        // whichever way the pointer moves. Without motion a card is answered by its buttons.
        const acts = Math.abs(across) > Math.abs(down) && pile.turned === 0 && !pile.settling
        if (acts ? now.current.reduced : now.current.keys.length < 2) {
          drag = undefined
          return
        }
        // Taken hold of where it is, and from where the pointer is now, so that it does not
        // jump by the slop.
        pile.settling?.stop()
        pile.settling = undefined
        pile.heading = 0
        pile.swiping?.stop()
        pile.acts++
        drag.acts = acts
        drag.moved = true
        drag.start = acts ? event.clientX - swipe.get() : event.clientY - pile.turned * DRAG_TRAVEL
        zone.setPointerCapture(event.pointerId)
        zone.style.userSelect = 'none'
        zone.style.cursor = 'grabbing'
        document.getSelection()?.removeAllRanges()
      }
      if (drag.acts) {
        // With the pointer as far as letting go answers it and a little past, and resisting
        // beyond; barely at all the way that answers nothing.
        const by = event.clientX - drag.start
        const far = Math.abs(by)
        const answers = by > 0 ? now.current.front?.approve : now.current.front?.deny
        const free = SWIPE_ANSWERS_AT * 1.25
        swipe.set(Math.sign(by) * (!answers ? far / (1 + far / 12) : far <= free ? far : free + (far - free) / (1 + (far - free) / 80)))
        place.current('now')
        return
      }
      // Down is on to the next card, and up is back to the one before.
      pile.turned = Math.max(-1, Math.min(1, (event.clientY - drag.start) / DRAG_TRAVEL))
      drag.trail.push({ turned: pile.turned, at: event.timeStamp })
      if (drag.trail.length > 5) drag.trail.shift()
      if (!now.current.reduced) place.current('now')
    }
    const onPointerUp = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return
      const { moved, acts, trail } = drag
      drag = undefined
      if (!moved) return
      // What was under the pointer was dragged by, not pressed.
      dragged = true
      setTimeout(() => {
        dragged = false
      })
      if (zone.hasPointerCapture(event.pointerId)) zone.releasePointerCapture(event.pointerId)
      zone.style.userSelect = ''
      zone.style.cursor = ''
      if (acts) {
        // Only where it is let go of counts, not how fast it was going: an answer is not
        // thrown.
        const at = swipe.get()
        const action = at > 0 ? now.current.front?.approve : now.current.front?.deny
        if (action && Math.abs(at) >= SWIPE_ANSWERS_AT && event.type === 'pointerup') act(Math.sign(at), action)
        else rest()
        return
      }
      // Let go of while moving, it goes the way it was going; held still first, to whichever
      // card is nearer.
      const first = trail[0]
      const last = trail.at(-1)
      const moving = first && last && last.at > first.at && event.timeStamp - last.at < 60
      const speed = moving ? ((last.turned - first.turned) * DRAG_TRAVEL) / (last.at - first.at) : 0
      const thrown = Math.abs(speed) > THROWN_OVER ? Math.sign(speed) : 0
      const side = Math.sign(pile.turned)
      settle(thrown !== 0 ? (side === 0 || side === thrown ? thrown : 0) : Math.abs(pile.turned) >= GOES_ON_FROM ? side : 0)
    }

    // One push of the wheel is one card, and each push after it another.
    //
    // A mouse's wheel says so itself: it turns a notch at a time, an event to a notch, however
    // little that scrolls (on a Mac a slow notch is a few pixels), so each is a card, no faster
    // than they can be told apart.
    //
    // A trackpad sends a stream, and goes on sending it after the fingers have left, coasting,
    // with nothing to say when that was. So a push is told from what it sends: it has flipped
    // its card once it has gone far enough, and everything after that is the same push still,
    // however long the fingers keep going, until one of these says the next has begun. The
    // stream stopped for a moment. It turned the other way, which coasting never does. Or it was
    // coasting, which is a long run of events each no larger than the last, and now grows: by a
    // clear step at once, or three times running.
    let travelled = 0
    let lastAt = 0
    let lastSize = 0
    let lastWay = 0
    let lastFlipAt = 0
    let spent = false
    let falling = 0
    let rising = 0
    let coasting = false
    // The wheel is the pile's for as long as the pointer stays where it scrolled it from: a flip
    // makes the pile shorter or taller, which can leave a pointer that has not moved beside it.
    let held: { x: number; y: number } | undefined
    const flip = (way: number, at: number) => {
      lastFlipAt = at
      finish()
      settle(way)
    }
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
      event.preventDefault()
      held = { x: event.clientX, y: event.clientY }
      if (drag?.moved || now.current.keys.length < 2 || event.deltaY === 0) return
      const way = Math.sign(event.deltaY)
      if (notched(event)) {
        if (event.timeStamp - lastFlipAt > NOTCHES_APART) flip(way, event.timeStamp)
        return
      }
      const size = Math.abs(event.deltaY)
      if (event.timeStamp - lastAt > PUSH_ENDS_AFTER || way !== lastWay) {
        travelled = 0
        spent = false
      } else if (spent) {
        falling = size <= lastSize ? falling + 1 : 0
        rising = size > lastSize ? rising + 1 : 0
        if (falling >= COASTS_AFTER) coasting = true
        if (coasting && (rising >= 3 || (size >= lastSize + 3 && size > lastSize * 1.2))) {
          travelled = 0
          spent = false
        }
      }
      lastAt = event.timeStamp
      lastSize = size
      lastWay = way
      if (spent) return
      travelled += event.deltaY
      if (Math.abs(travelled) < WHEEL_FLIPS_AFTER) return
      spent = true
      coasting = false
      falling = 0
      rising = 0
      flip(way, event.timeStamp)
    }
    const onWheelBeside = (event: WheelEvent) => {
      if (held && !zone.contains(event.target as Node)) onWheel(event)
    }
    const onPointerMoveBeside = (event: PointerEvent) => {
      if (!held || zone.contains(event.target as Node)) return
      if (Math.abs(event.clientX - held.x) + Math.abs(event.clientY - held.y) > 4) held = undefined
    }

    const onClick = (event: MouseEvent) => {
      if (!dragged) return
      event.preventDefault()
      event.stopPropagation()
    }

    zone.addEventListener('wheel', onWheel, { passive: false })
    document.addEventListener('wheel', onWheelBeside, { passive: false, capture: true })
    document.addEventListener('pointermove', onPointerMoveBeside, { passive: true, capture: true })
    zone.addEventListener('pointerdown', onPointerDown)
    zone.addEventListener('pointermove', onPointerMove)
    zone.addEventListener('pointerup', onPointerUp)
    zone.addEventListener('pointercancel', onPointerUp)
    zone.addEventListener('click', onClick, true)
    return () => {
      zone.removeEventListener('wheel', onWheel)
      document.removeEventListener('wheel', onWheelBeside, { capture: true })
      document.removeEventListener('pointermove', onPointerMoveBeside, { capture: true })
      zone.removeEventListener('pointerdown', onPointerDown)
      zone.removeEventListener('pointermove', onPointerMove)
      zone.removeEventListener('pointerup', onPointerUp)
      zone.removeEventListener('pointercancel', onPointerUp)
      zone.removeEventListener('click', onClick, true)
      zone.style.userSelect = ''
      zone.style.cursor = ''
      pile.settling?.stop()
      pile.settling = undefined
      pile.heading = 0
      pile.swiping?.stop()
    }
  }, [swipeable, pile, swipe])

  useEffect(() => {
    if (!laidOut) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      setExpanded(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [laidOut])

  return (
    <>
      {/* Over the whole pane (`ChatLayout`'s overlay), under the cards and the composer. */}
      {multiple && (
        <div
          aria-hidden="true"
          data-expanded={laidOut || undefined}
          onClick={laidOut ? () => setExpanded(false) : undefined}
          className={cn('interaction-dock-backdrop absolute inset-0 z-0 bg-kumo-base', laidOut ? 'pointer-events-auto' : 'pointer-events-none')}
        />
      )}
      <AnimatePresence initial={false}>
        {count > 0 && (
          <motion.div
            key="interaction-dock"
            ref={zoneRef}
            role="region"
            aria-label="Waiting on you"
            data-dock-below={-OVERLAP}
            data-dock-above={multiple ? PILE_ROOM : 0}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.985 }}
            transition={enterTransition}
            // A finger on the pile drags it, so the browser is not to take the touch for scrolling.
            className={cn('pointer-events-auto relative z-10 -mb-1 flex w-full origin-bottom flex-col px-3', swipeable && 'touch-none')}
          >
            {laidOut && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={enterTransition}
                className="mb-1 flex items-center justify-center gap-2"
              >
                {approveAll && (
                  <Button variant="secondary" icon={Tick02Icon} disabled={approveAll.busy} aria-busy={approveAll.busy || undefined} onClick={() => void approveAll.onApprove()}>
                    {approveAll.busy ? 'Approving…' : 'Approve all'}
                  </Button>
                )}
                <Button variant="secondary" icon={ArrowDown01Icon} aria-label="Collapse waiting items" title="Collapse" onClick={() => setExpanded(false)} />
              </motion.div>
            )}

            {/* As tall as the front card, with every card held to its foot: the front one at its
                own height, so that it grows with what opens in it, and the rest behind it. */}
            <motion.div
              ref={listRef}
              style={{ height: dockHeight }}
              className={cn('relative', laidOut ? 'interaction-dock-list flex flex-col gap-2' : 'interaction-dock-pile')}
            >
              {/* What shows of the pile over the front card: clicking it lays the cards out. */}
              {piled && (
                <button
                  type="button"
                  aria-label={`Show all ${count} waiting items`}
                  onClick={() => setExpanded(true)}
                  onPointerEnter={() => setRaised(true)}
                  onPointerLeave={() => setRaised(false)}
                  className="absolute inset-x-0 bottom-full z-50 h-6 cursor-pointer rounded-t-3xl bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
                />
              )}
              {/* What swiping the front card answers, under it where it is swiped away from: it
                  grows as it is uncovered, and is filled once letting go gives that answer. */}
              {swipeable && frontItem?.approve && (
                <motion.div aria-hidden="true" style={{ zIndex: count, width: approveRoom }} className="pointer-events-none absolute inset-y-0 start-0 flex items-center justify-center">
                  <motion.span style={{ scale: approveSize }} className={cn(ANSWER, answering === 1 ? 'bg-kumo-contrast text-kumo-inverse' : 'bg-kumo-tint text-kumo-subtle')}>
                    <Tick02Icon weight="bold" className="size-4" />
                  </motion.span>
                </motion.div>
              )}
              {swipeable && frontItem?.deny && (
                <motion.div aria-hidden="true" style={{ zIndex: count, width: denyRoom }} className="pointer-events-none absolute inset-y-0 end-0 flex items-center justify-center">
                  <motion.span style={{ scale: denySize }} className={cn(ANSWER, answering === -1 ? 'bg-kumo-danger text-white' : 'bg-kumo-tint text-kumo-subtle')}>
                    <Cancel01Icon weight="bold" className="size-4" />
                  </motion.span>
                </motion.div>
              )}
              {/* The sheet a card leaving the front is at the back of the pile as (see `place`). */}
              {piled && (
                <motion.div
                  aria-hidden="true"
                  style={{ x: sheet.x, y: sheet.y, rotate: sheet.rotate, scale: sheet.scale }}
                  className="pointer-events-none absolute inset-x-0 bottom-0 z-0 origin-top"
                >
                  <motion.div
                    style={{ height: sheet.height, opacity: sheet.solid, '--dock-shade': sheet.shade } as MotionStyle}
                    className="interaction-dock-card rounded-[24px]"
                  />
                </motion.div>
              )}
              <AnimatePresence initial={false}>
                {ordered.map((item, index) => {
                  const depth = piled ? (index - frontIndex + count) % count : 0
                  const card = cardOf(item.key)
                  return (
                    <motion.div
                      key={item.key}
                      ref={(element) => {
                        card.element = element
                      }}
                      inert={depth > 0}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      // Laid out, the room it had closes as it goes, so that the cards over it
                      // come down to where it was rather than dropping there once it is gone.
                      exit={laidOut && !reduced ? { opacity: 0, height: 0, marginBottom: -8 } : { opacity: 0 }}
                      transition={enterTransition}
                      style={{ x: card.x, y: card.y, rotate: card.rotate, scale: card.scale, zIndex: card.z }}
                      className={cn('origin-top', laidOut || !multiple ? 'relative shrink-0' : 'absolute inset-x-0 bottom-0')}
                    >
                      <motion.div
                        style={{ height: card.height, opacity: card.solid, '--dock-shade': card.shade } as MotionStyle}
                        className="interaction-dock-card overflow-hidden rounded-[24px]"
                      >
                        <motion.div
                          ref={(element) => {
                            card.content = element
                          }}
                          style={{ opacity: card.shown }}
                        >
                          {item.content}
                        </motion.div>
                      </motion.div>
                    </motion.div>
                  )
                })}
              </AnimatePresence>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}
