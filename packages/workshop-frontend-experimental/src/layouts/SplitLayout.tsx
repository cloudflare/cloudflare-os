import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, animate, motion, useMotionValue, useMotionValueEvent, usePresence, usePresenceData, useTransform, type MotionValue } from 'motion/react'
import { motionTransition, useReducedMotion } from '@gadgets/ui'
import { cn } from '@cloudflare/kumo/utils'
import { ResizeHandle } from '@/components/ResizeHandle'
import { clampSize, resistSize, settleSize } from '@/components/resizing'
import { focusRegion } from '@/hooks/focusHandoff'
import { CLOSING_DIM, OPENING_TIMING } from './paneMotion'
import { SCROLLBARS_AWAY, useScrollbarsAway } from './useScrollbarsAway'

export type SplitLayoutProps = {
  /** The page. */
  children: ReactNode
  /**
   * The room the layout is about to be given, in pixels, by what beside it is leaving as the aside
   * opens (`PageWithEnd`'s end column), so that what is in the aside is laid out at the width it
   * will have once that has gone.
   */
  roomToCome?: () => number
  /**
   * What is beside the layout comes back into the room the aside leaves, in the same step
   * (`PageWithEnd`'s end column): the aside then fades where it is as it goes, rather than sliding
   * against what is coming the other way.
   */
  asideHandsOver?: boolean
  /**
   * What is beside the page last came or went as another page was gone to (`useArrivedWith`): it
   * is there or gone at once, as is what is beside the layout (`PageWithEnd`'s end column).
   */
  withPage?: boolean
  /** What is open beside the page, if anything. */
  aside?: ReactNode
  /**
   * Said over the content, at the top of the window, without moving it: e.g. that the app is
   * reconnecting. Centred over all of the layout, the page and the aside together, and over the
   * window while the aside fills it.
   */
  status?: ReactNode
  /**
   * The aside takes all of the room, and the page none: it is the page. Going there and back, the
   * aside grows over to it and the page goes, without the aside moving in the document.
   */
  asideAlone?: boolean
  /** The aside fills the window, over the page and everything else. */
  asideFullScreen?: boolean
  /** The aside's share of the room to start with, such as the one it was left at. Kept within its limits once moved. */
  initialAsideShare?: number
  /** The divider came to rest elsewhere, to be kept for the next time: the aside's share of the room. */
  onAsideShareChange?: (share: number) => void
  /**
   * The divider was let go far past the aside's narrowest, which asks for the aside to be put
   * away. Left out, the aside only resists there.
   */
  onCloseAside?: () => void
  /**
   * The divider was let go with the page all but gone, which asks for the aside to take all of the
   * room, as its Expand does. Left out, the aside only resists there.
   */
  onExpandAside?: () => void
}

const GAP = 12
// Neither pane is dragged narrower than this, or than half the room when there is less than twice it.
const MIN_PANE_WIDTH = 320
const EVEN = 0.5
// What an arrow key moves the divider by, as a share of the room.
const STEP = 0.02
// Dragged narrower than this share of its narrowest, the aside closes when let go, and is dimmed
// meanwhile to say so.
const CLOSES_AT = 0.6
// Dragged so that the page is narrower than this share of its narrowest, the aside expands when
// let go, and the page is dimmed meanwhile to say so.
const EXPANDS_AT = 0.6
// A scroller marked `data-scroll-focus` shows that it has the keyboard's focus on the card, in the browser's own focus ring as the rest of the app's are, which follows the card's corners.
const PANE = 'flex min-w-0 basis-0 flex-col overflow-hidden rounded-3xl bg-kumo-base ring ring-kumo-line has-[[data-scroll-focus]:focus-visible]:[outline:auto_1px_-webkit-focus-ring-color]'
// The card's corners beside the page (`rounded-3xl`). Filling the window it has none, nor any
// room around it: its ring is then past the window's edges.
const CORNER = 24
const FULL_SCREEN_TIMING = { type: 'spring', duration: 0.4, bounce: 0.08 } as const

/**
 * Where the card is from each edge of the window while it is out of its place, and how round its
 * corners are: filling the window, edge to edge, or on its way there or back. By the edges rather than a scale, so that what is in it
 * is laid out at each size on the way instead of stretched.
 */
const useFullScreen = (fullScreen: boolean, reduceMotion: boolean) => {
  const slot = useRef<HTMLDivElement>(null)
  const top = useMotionValue(0)
  const right = useMotionValue(0)
  const bottom = useMotionValue(0)
  const left = useMotionValue(0)
  const corner = useMotionValue(CORNER)
  const [lifted, setLifted] = useState(fullScreen)

  // Before paint, so the card is never seen anywhere but where it was and where it is going.
  useLayoutEffect(() => {
    const box = slot.current!.getBoundingClientRect()
    const inPlace = [box.top, window.innerWidth - box.right, window.innerHeight - box.bottom, box.left]
    const edges = [top, right, bottom, left, corner]
    if (fullScreen) {
      edges.forEach((edge, index) => edge.jump([...inPlace, CORNER][index]))
      setLifted(true)
    }
    const to = fullScreen ? edges.map(() => 0) : [...inPlace, CORNER]
    if (reduceMotion) {
      edges.forEach((edge, index) => edge.jump(to[index]))
      if (!fullScreen) setLifted(false)
      return
    }
    const moves = edges.map((edge, index) => animate(edge, to[index], motionTransition(FULL_SCREEN_TIMING)))
    if (!fullScreen) void Promise.all(moves).then(() => setLifted(false))
    return () => moves.forEach((move) => move.stop())
  }, [fullScreen, reduceMotion, top, right, bottom, left, corner])

  return { slot, style: lifted ? { position: 'fixed' as const, top, right, bottom, left, borderRadius: corner, zIndex: 50 } : undefined }
}

/** The second card, which stays for as long as closing takes. */
// What the aside, coming or going, is told of the step it does so in.
type AsidePresence = { handsOver: boolean; arrived: boolean }

const AsideCard = ({ share, open, alone, isPage, dim, fullScreen, settledWidth, onGone, focusPage, children }: {
  share: MotionValue<number>
  open: MotionValue<number>
  /** How far it has taken all of the room, 0 to 1. */
  alone: MotionValue<number>
  /**
   * It is the page. Arriving or going as the page, it is there or gone at once, as a page is: it
   * only grows in and out beside one.
   */
  isPage: boolean
  dim: MotionValue<number>
  fullScreen: boolean
  /** How wide it will be once it is open. */
  settledWidth: () => number
  /** It has gone, all the way. */
  onGone: () => void
  /** Focuses the page beside it, where it goes with focus in it and nothing to hand that back to. */
  focusPage: () => void
  children: ReactNode
}) => {
  const [isPresent, safeToRemove] = usePresence()
  const reduceMotion = useReducedMotion() ?? false
  const grow = useTransform(() => open.get() * (share.get() * (1 - alone.get()) + alone.get()))
  // Faded in over its first few pixels, and with what is in it all along: that is laid out at the
  // width it will have and uncovered by the card, so it is never a smear, and fading it in after
  // the card would leave the card an empty slab on its way in.
  // Dragged shut, it is already small and dimmed where it is; handing its room over to what comes
  // back beside the layout (`asideHandsOver`), it would slide against that coming the other way.
  // Either way it fades out where it is over the first of its going, the page's edge moving alone.
  const presence = usePresenceData() as AsidePresence | undefined
  const handsOver = presence?.handsOver ?? false
  // Come or gone with the page, which is laid out as it is from the first.
  const withPage = useEffectEvent(() => presence?.arrived ?? false)
  const fadesAway = useMotionValue(0)
  const cardOpacity = useTransform(() => {
    const going = fadesAway.get() === 1 ? clampSize((open.get() - 0.6) / 0.4, 0, 1) : 1
    return clampSize(open.get() / 0.4, 0, 1) * (1 - CLOSING_DIM * dim.get()) * going
  })
  // Coming, what is in it is laid out at the width it will have, which the card uncovers; going, it
  // keeps the width it had, so it slides out under the edge. Either way it is never laid out again
  // at every step, as narrow as the card is then: what it lays out by its own width, such as a code
  // view's file tree, would come and go on the way, and a document drawn to fit would be drawn
  // again at each width, then jump.
  const content = useRef<HTMLDivElement>(null)
  const contentWidth = useMotionValue<number | 'auto'>('auto')

  const closed = useEffectEvent(() => {
    if (isPresent) return
    onGone()
    safeToRemove?.()
  })
  // As it was when it arrived or went, not as it is later.
  const asPage = useEffectEvent(() => isPage)
  const [arrivedAsPage] = useState(isPage)
  const widthOpen = useEffectEvent(() => settledWidth())
  // Before paint, so what is in it is never laid out at the width it starts from.
  useLayoutEffect(() => {
    const to = isPresent ? 1 : 0
    // Shown again before it had gone, it is not about to close any more.
    if (isPresent) dim.jump(0)
    fadesAway.jump(!isPresent && (handsOver || dim.get() > 0) ? 1 : 0)
    // At once, but still as an animation: what follows the value is updated on the next frame, and
    // a value only jumped to would be lost when development runs this twice.
    const instant = reduceMotion || asPage() || withPage()
    // With the page gone to, it is as it will be in the page's first frame, alongside what is
    // beside the layout (`PageWithEnd`'s column), rather than a frame after it; still animated to,
    // so that it is done with as ever, and is again where development runs this twice.
    if (withPage()) open.jump(to)
    // Open already, as on arriving with it shown, it has nowhere to come from: nor is the layout's
    // own width to be had yet, as this runs before the layout around it is attached.
    const coming = isPresent && !instant && open.get() < 1
    contentWidth.jump(isPresent ? (coming ? widthOpen() : 'auto') : content.current!.offsetWidth)
    // Open, or stopped on the way, as by the divider taken hold of, it follows its card again.
    const settled = () => isPresent && contentWidth.jump('auto')
    const opening = animate(open, to, {
      ...(instant ? { duration: 0 } : OPENING_TIMING),
      onComplete: () => {
        settled()
        closed()
      },
    })
    // Heard only once it has started: starting it stops whatever was animating it before.
    const stopped = open.on('animationCancel', settled)
    return () => {
      stopped()
      opening.stop()
    }
  }, [isPresent, reduceMotion, open, dim, contentWidth, fadesAway, handsOver])

  // What had focus when it came, as what opened it: a card in the conversation, a row of a list.
  // Going, it hands focus back there, as a dialog does, rather than leave it on the page's body
  // once what had it in here is gone.
  // Coming, where what opened it went as it came (a row of a list that makes way for it), focus
  // comes into it instead. Going, with what opened it gone too, focus goes to the page beside it.
  const [opener] = useState(() => (typeof document === 'undefined' ? null : document.activeElement))
  const toPage = useEffectEvent(focusPage)
  useEffect(() => {
    const usable = (element: Element | null): element is HTMLElement => element instanceof HTMLElement && element.isConnected && !element.closest('[inert]')
    // On the body, or on what is going: in here, or in what makes way for it (made inert as it goes).
    const lost = () => {
      const active = document.activeElement
      return active === null || active === document.body || !usable(active) || (!isPresent && (content.current?.contains(active) ?? false))
    }
    if (isPresent) {
      // Once what makes way for it is on its way, after this frame's changes.
      const frame = requestAnimationFrame(() => {
        if (lost() && !usable(opener)) focusRegion(content.current)
      })
      return () => cancelAnimationFrame(frame)
    }
    if (!lost()) return
    if (usable(opener)) opener.focus({ preventScroll: true })
    else toPage()
  }, [isPresent, opener])

  const lift = useFullScreen(fullScreen, reduceMotion)

  return (
    // Its place beside the page, which it keeps while it fills the window, to go back to. Faded
    // in, for when it arrives into room that was pulled open for it.
    // Leaving, it is done with: nothing in it is used again, and what goes with it, such as its
    // header's bubbles, goes with it rather than on its own (`HeaderBubble`).
    <motion.div ref={lift.slot} inert={!isPresent || undefined} style={{ flexGrow: grow, opacity: cardOpacity }} className={cn(!arrivedAsPage && 'appears', 'flex min-w-0 basis-0 flex-col')}>
      <motion.div style={lift.style} className={cn(PANE, 'flex-1')}>
        <motion.div ref={content} style={{ width: contentWidth }} className="flex min-h-0 flex-1 flex-col outline-none">{children}</motion.div>
      </motion.div>
    </motion.div>
  )
}

/**
 * The page as a card, and beside it a second card for whatever is open there. The second grows
 * in from the side as the page makes room, and goes the same way. The gap between the two is
 * dragged to divide the room between them (see `ResizeHandle`); the division is kept for the next
 * time. Dragged well past the second card's narrowest, the card dims, and closes when let go.
 */
export const SplitLayout = ({
  children, roomToCome = () => 0, asideHandsOver = false, withPage = false, aside, status, asideAlone = false, asideFullScreen = false, initialAsideShare, onAsideShareChange, onCloseAside, onExpandAside,
}: SplitLayoutProps) => {
  const reduceMotion = useReducedMotion() ?? false
  const root = useRef<HTMLDivElement>(null)
  const shown = Boolean(aside)
  // The aside's share of the room the two cards have between them, how far open it is, and how far
  // the aside has taken all of the room, each 0 to 1. Motion values, so that neither dragging nor opening renders the page again.
  const [initialShare] = useState(() => clampSize(initialAsideShare ?? EVEN, 0.1, 0.9))
  const share = useMotionValue(initialShare)
  const open = useMotionValue(shown ? 1 : 0)
  const alone = useMotionValue(asideAlone ? 1 : 0)
  const pageGrow = useTransform(() => (1 - share.get() * open.get()) * (1 - alone.get()))
  // How far the page has dimmed, and whether letting go of the handle now would expand the aside.
  const pageDim = useMotionValue(0)
  const expands = useRef(false)
  const pageOpacity = useTransform(() => (1 - alone.get()) * (1 - CLOSING_DIM * pageDim.get()))
  const page = useRef<HTMLElement>(null)
  const pageWidth = useMotionValue<number | 'auto'>('auto')
  // The gap between the cards, which opens with the aside and goes with the page.
  const gap = useTransform(() => GAP * open.get() * (1 - alone.get()))
  // Whatever resizes the cards: dragging the divider, the aside coming or going.
  // By what is laid out, since not all that goes on moves anything: the pointer coming near
  // the divider between two cards does not.
  const scrollbars = useScrollbarsAway(root)
  useMotionValueEvent(pageGrow, 'change', scrollbars.moved)
  useMotionValueEvent(gap, 'change', scrollbars.moved)
  // How far the aside has dimmed, and whether letting go of the handle now would close it.
  const dim = useMotionValue(0)
  const closes = useRef(false)
  // Where the divider rests, for assistive technology. Not followed while it is dragged.
  const [rest, setRest] = useState(initialShare)
  // The drag under way: the aside's width and share when the handle was taken hold of.
  const drag = useRef({ width: 0, share: initialShare })
  // The share the aside had before it was dragged shut: it goes at the width it was dragged to,
  // and has this again once it has gone, or as soon as it is back.
  const reopensAt = useRef<number>(undefined)
  const reopened = () => {
    if (reopensAt.current === undefined) return
    share.jump(reopensAt.current)
    reopensAt.current = undefined
  }

  /** The room the two cards have between them, and the aside's limits within it. */
  const room = (more = 0) => {
    const width = root.current!.clientWidth + more - GAP
    const min = Math.min(MIN_PANE_WIDTH, width / 2)
    return { width, min, max: width - min }
  }
  const within = (wanted: number, more = 0) => {
    const { width, min, max } = room(more)
    return clampSize(wanted * width, min, max) / width
  }
  const rested = (to: number) => {
    setRest(to)
    onAsideShareChange?.(to)
  }
  const settle = (to: number) => {
    rested(to)
    settleSize(share, to, reduceMotion)
  }
  const setExpands = (value: boolean) => {
    if (expands.current === value) return
    expands.current = value
    if (reduceMotion) pageDim.jump(value ? 1 : 0)
    else animate(pageDim, value ? 1 : 0, { duration: 0.15 })
  }
  const setCloses = (value: boolean) => {
    if (closes.current === value) return
    closes.current = value
    if (reduceMotion) dim.jump(value ? 1 : 0)
    else animate(dim, value ? 1 : 0, { duration: 0.15 })
  }

  const dragTo = (offset: number) => {
    const { width, min, max } = room()
    const wanted = drag.current.width - offset
    share.set(resistSize(wanted, min, max) / width)
    setCloses(onCloseAside !== undefined && wanted < min * CLOSES_AT)
    setExpands(onExpandAside !== undefined && width - wanted < min * EXPANDS_AT)
  }

  const dragEnd = () => {
    scrollbars.release()
    if (expands.current) {
      // The aside is as wide as before it was dragged over, for when it is back beside the page.
      setExpands(false)
      settle(within(drag.current.share))
      return onExpandAside?.()
    }
    if (!closes.current) return settle(within(share.get()))
    // It goes as it is, dimmed, and is as wide the next time as before it was dragged shut.
    closes.current = false
    reopensAt.current = within(drag.current.share)
    setRest(reopensAt.current)
    onCloseAside?.()
  }

  // Coming, it keeps to its limits, which the share it was left at, in a window that was wider, may
  // be outside of: as wide as what is in it is laid out at (`settledWidth`), so it is never laid out
  // again once open. The share it was left at is still the one kept.
  const keepWithin = useEffectEvent(() => {
    if (reopensAt.current === undefined) share.jump(within(share.get()))
  })
  useLayoutEffect(() => {
    if (shown) keepWithin()
  }, [shown])

  // Back before it had gone.
  useEffect(() => {
    if (!shown || reopensAt.current === undefined) return
    settleSize(share, reopensAt.current, reduceMotion)
    reopensAt.current = undefined
  }, [shown, share, reduceMotion])

  // The aside grows over the page, or gives the room back, only when it is there before and after:
  // arriving or going as the page, it takes the page's place at once, as another page would.
  // Meanwhile what is in the page keeps the width it has beside the aside, and is cut off by the
  // page's edge, rather than being laid out at every width down to nothing: a page coming back
  // would be measured at a few pixels wide, such as a conversation's rows, at thousands tall.
  // Before paint, so it is never laid out at the width the page arrives at.
  const wasShown = useRef(shown)
  useLayoutEffect(() => {
    const to = asideAlone ? 1 : 0
    if (reduceMotion || !shown || !wasShown.current) {
      pageWidth.jump('auto')
      return alone.jump(to)
    }
    pageWidth.jump(to === 1 ? page.current!.clientWidth : (root.current!.clientWidth - GAP) * (1 - share.get()))
    const going = animate(alone, to, { ...OPENING_TIMING, onComplete: () => to === 0 && pageWidth.jump('auto') })
    return () => going.stop()
  }, [asideAlone, alone, reduceMotion, pageWidth, share])
  useEffect(() => {
    wasShown.current = shown
  }, [shown])

  return (
    <div ref={root} className={cn('relative flex min-w-0 flex-1', SCROLLBARS_AWAY)}>
      {/* Out of reach under an aside that fills the window, or the room. */}
      <motion.main ref={page} style={{ flexGrow: pageGrow, opacity: pageOpacity }} inert={asideFullScreen || asideAlone} className={cn(PANE, 'outline-none')}>
        <motion.div style={{ width: pageWidth }} className="flex min-h-0 flex-1 flex-col">{children}</motion.div>
      </motion.main>
      <motion.div
        style={{ width: gap }}
        inert={asideFullScreen || asideAlone}
        className="relative z-20 shrink-0"
        onPointerEnter={() => scrollbars.pointerInGap(true)}
        onPointerLeave={() => scrollbars.pointerInGap(false)}
      >
        <div className="absolute inset-y-0 left-1/2 w-0">
          {!asideAlone && shown && (
            <ResizeHandle
              aria-label="Resize panes"
              // The divider's place, as the page's share of the room.
              value={Math.round((1 - rest) * 100)}
              min={0}
              max={100}
              onDragStart={() => {
                scrollbars.hold()
                share.stop()
                open.stop()
                drag.current = { width: share.get() * room().width, share: share.get() }
              }}
              onDrag={dragTo}
              onDragEnd={dragEnd}
              onStep={(direction) => {
                const to = within(share.get() - direction * STEP)
                // A step narrower than its narrowest puts it away, to open again as wide as it was.
                if (direction === 1 && onCloseAside && to >= share.get()) {
                  reopensAt.current = to
                  return onCloseAside()
                }
                // A step wider than its widest expands it.
                if (direction === -1 && onExpandAside && to <= share.get()) return onExpandAside()
                share.jump(to)
                rested(to)
              }}
              onReset={() => settle(EVEN)}
            />
          )}
        </div>
      </motion.div>
      <AnimatePresence initial={false} custom={{ handsOver: asideHandsOver, arrived: withPage } satisfies AsidePresence}>
        {shown ? (
          <AsideCard
            key="aside"
            share={share}
            open={open}
            alone={alone}
            isPage={asideAlone}
            dim={dim}
            fullScreen={asideFullScreen}
            // Its share of the room, or the one it was dragged shut at, which it opens to again, as
            // the room will be once what is leaving beside the layout has given it its own.
            settledWidth={() => {
              const more = roomToCome()
              return asideAlone ? root.current!.clientWidth + more : room(more).width * within(reopensAt.current ?? share.get(), more)
            }}
            onGone={reopened}
            focusPage={() => focusRegion(page.current)}
          >
            {aside}
          </AsideCard>
        ) : null}
      </AnimatePresence>
      {/* Over the whole layout, at the window's `top-4`; over the window when the aside fills it.
          The same element either way, so that what is in it carries on. */}
      {status && (
        <div className={cn('pointer-events-none inset-x-0 z-50 flex justify-center', asideFullScreen ? 'fixed top-4' : 'absolute top-2')}>
          {status}
        </div>
      )}
    </div>
  )
}
