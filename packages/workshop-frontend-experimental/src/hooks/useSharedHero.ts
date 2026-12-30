import { useLayoutEffect, useRef } from 'react'
import { animate } from 'motion/react'
import { isMotionOff, motionTransition } from '@gadgets/ui'

type LiveHero = { element: HTMLElement }
type HeroRect = { left: number; top: number; width: number }
type DepartedHero = HeroRect & { leftAt: number; timer: ReturnType<typeof setTimeout> }

// Live heroes on screen, and recently unmounted geometry-only snapshots for immediate cross-route handoffs.
const onScreen = new Map<string, LiveHero>()
const departed = new Map<string, DepartedHero>()
const HANDOFF_WINDOW_MS = 200
const FLIGHT = { type: 'spring', duration: 0.44, bounce: 0.12 } as const

const measureLive = (hero: LiveHero | undefined, exclude?: HTMLElement): HeroRect | undefined => {
  if (!hero || hero.element === exclude || !hero.element.isConnected) return undefined
  const box = hero.element.getBoundingClientRect()
  return box.width > 0 && box.height > 0 ? { left: box.left, top: box.top, width: box.width } : undefined
}

const takeDeparted = (name: string): HeroRect | undefined => {
  const saved = departed.get(name)
  if (!saved) return undefined
  clearTimeout(saved.timer)
  departed.delete(name)
  if (performance.now() - saved.leftAt > HANDOFF_WINDOW_MS) return undefined
  return { left: saved.left, top: saved.top, width: saved.width }
}

const saveDeparted = (name: string, rect: HeroRect) => {
  const previous = departed.get(name)
  if (previous) clearTimeout(previous.timer)
  const saved: DepartedHero = {
    ...rect,
    leftAt: performance.now(),
    timer: setTimeout(() => {
      if (departed.get(name) === saved) departed.delete(name)
    }, HANDOFF_WINDOW_MS),
  }
  departed.set(name, saved)
}

const hasPredecessor = (name: string | undefined) => {
  if (!name) return false
  if (onScreen.has(name)) return true
  const saved = departed.get(name)
  return saved !== undefined && performance.now() - saved.leftAt <= HANDOFF_WINDOW_MS
}

/**
 * Carries a hero block smoothly from one page to the next when both mount under the same `name`
 * (for example, a workspace's icon and title gliding from `/workspace/<id>` into `/?workspace=<id>`
 * and back). Returns a ref for the hero element and whether this mount arrived from a handoff.
 */
export const useSharedHero = <T extends HTMLElement = HTMLDivElement>(name: string | undefined) => {
  const ref = useRef<T>(null)
  // Check whether a predecessor exists during render (before commit unmounts the previous route).
  const tracked = useRef<{ name: string | undefined; carried: boolean }>({ name: undefined, carried: false })
  if (tracked.current.name !== name) {
    tracked.current = { name, carried: hasPredecessor(name) }
  }
  const carried = !isMotionOff() && tracked.current.carried

  useLayoutEffect(() => {
    const element = ref.current
    if (!name || !element) return

    const from = measureLive(onScreen.get(name), element) ?? takeDeparted(name)

    const entry: LiveHero = { element }
    onScreen.set(name, entry)

    let controls: ReturnType<typeof animate> | undefined
    if (from && !isMotionOff()) {
      const box = element.getBoundingClientRect()
      // Match horizontal centres so minor width differences between EditableTitle and a static title never drift.
      const dx = from.left + from.width / 2 - (box.left + box.width / 2)
      const dy = from.top - box.top
      if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) {
        element.style.translate = `${dx}px ${dy}px`
        controls = animate(1, 0, {
          ...motionTransition(FLIGHT),
          onUpdate: (remaining) => {
            element.style.translate = `${dx * remaining}px ${dy * remaining}px`
          },
          onComplete: () => {
            element.style.translate = ''
          },
        })
      }
    }

    return () => {
      controls?.stop()
      const box = element.getBoundingClientRect()
      element.style.translate = ''
      if (box.width > 0 && box.height > 0) {
        saveDeparted(name, { left: box.left, top: box.top, width: box.width })
      }
      if (onScreen.get(name) === entry) onScreen.delete(name)
    }
  }, [name])

  return { ref, carried }
}
