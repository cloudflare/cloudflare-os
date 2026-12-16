import { useLayoutEffect, useRef } from 'react'
import { animate } from 'motion/react'
import { isMotionOff, motionTransition } from '@gadgets/ui'

type HeroEntry = { element: HTMLElement; left?: number; top?: number; width?: number; leftAt?: number }

// Live heroes on screen, and recently unmounted ones for immediate cross-route handoffs.
const onScreen = new Map<string, HeroEntry>()
const departed = new Map<string, HeroEntry>()
const HANDOFF_WINDOW_MS = 200
const FLIGHT = { type: 'spring', duration: 0.44, bounce: 0.12 } as const

const rectOf = (entry: HeroEntry | undefined) => {
  if (!entry) return undefined
  if (entry.left !== undefined && entry.top !== undefined && entry.width !== undefined) {
    if (entry.leftAt !== undefined && performance.now() - entry.leftAt > HANDOFF_WINDOW_MS) return undefined
    return { left: entry.left, top: entry.top, width: entry.width }
  }
  if (!entry.element.isConnected) return undefined
  const box = entry.element.getBoundingClientRect()
  return box.width > 0 && box.height > 0 ? { left: box.left, top: box.top, width: box.width } : undefined
}

const findPredecessor = (name: string | undefined) => {
  if (!name) return undefined
  const live = onScreen.get(name)
  if (live) return live
  const left = departed.get(name)
  if (left && (left.leftAt === undefined || performance.now() - left.leftAt <= HANDOFF_WINDOW_MS)) return left
  return undefined
}

/**
 * Carries a hero block smoothly from one page to the next when both mount under the same `name`
 * (for example, a workspace's icon and title gliding from `/workspace/<id>` into `/?workspace=<id>`
 * and back). Returns a ref for the hero element and whether this mount arrived from a handoff.
 */
export const useSharedHero = <T extends HTMLElement = HTMLDivElement>(name: string | undefined) => {
  const ref = useRef<T>(null)
  // Track the predecessor for the current `name` during render (before commit unmounts the previous route).
  const tracked = useRef<{ name: string | undefined; predecessor: HeroEntry | undefined }>({ name: undefined, predecessor: undefined })
  if (tracked.current.name !== name) {
    tracked.current = { name, predecessor: findPredecessor(name) }
  }
  const { predecessor } = tracked.current
  const carried = !isMotionOff() && predecessor !== undefined

  useLayoutEffect(() => {
    const element = ref.current
    if (!name || !element) return

    const from = rectOf(predecessor) ?? rectOf(departed.get(name))
    departed.delete(name)

    const entry: HeroEntry = { element }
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
        entry.left = box.left
        entry.top = box.top
        entry.width = box.width
        entry.leftAt = performance.now()
        departed.set(name, entry)
      }
      if (onScreen.get(name) === entry) onScreen.delete(name)
    }
  }, [name, predecessor])

  return { ref, carried }
}
