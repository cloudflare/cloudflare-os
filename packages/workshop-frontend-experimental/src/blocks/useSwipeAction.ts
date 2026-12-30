import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { animate, useMotionValue, type AnimationPlaybackControls } from 'motion/react'
import { isMotionOff, motionTransition } from '@gadgets/ui'
import { gestureOf, SWIPE_COMMIT, swipeOffset } from './swipeGesture'

/** Where a swipe is: none, under way, past the point where letting go does it, or springing back. */
export type SwipeState = 'idle' | 'swiping' | 'armed' | 'settling'

// Back with a little overshoot, as a notification let go of on a phone.
const SETTLE = { type: 'spring', duration: 0.5, bounce: 0.28 } as const

const swallow = (click: MouseEvent) => {
  click.preventDefault()
  click.stopPropagation()
}

/**
 * Swiping a row leftward, by mouse, pen or finger: it follows the pointer (`x`) and resists past
 * the point where letting go does `onCommit` (`armed`), then springs back either way. A press that
 * moves any other way is left to whatever else takes it (`gestureOf`), such as dragging the row.
 * Escape, or the browser taking the touch back, lets go without doing it. The click a swipe ends
 * with is not the row's.
 */
export const useSwipeAction = (onCommit: (() => void) | undefined) => {
  const x = useMotionValue(0)
  const [state, setState] = useState<SwipeState>('idle')
  const latest = useRef(onCommit)
  useEffect(() => {
    latest.current = onCommit
  })
  const stop = useRef<() => void>(undefined)
  const settling = useRef<AnimationPlaybackControls>(undefined)
  useEffect(() => () => {
    stop.current?.()
    settling.current?.stop()
  }, [])

  const settle = () => {
    settling.current?.stop()
    if (isMotionOff()) {
      x.set(0)
      setState('idle')
      return
    }
    setState('settling')
    settling.current = animate(x, 0, {
      ...motionTransition(SETTLE),
      onComplete: () => {
        settling.current = undefined
        setState('idle')
      },
    })
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!latest.current || event.button !== 0 || stop.current) return
    const { pointerId, pointerType, clientX: startX, clientY: startY } = event
    const row = event.currentTarget
    // Taken from wherever a spring back had it, so that it does not jump.
    const from = x.get()
    let swiping = false
    let armed = false

    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return
      const dx = next.clientX - startX
      if (!swiping) {
        const gesture = gestureOf(dx, next.clientY - startY)
        if (gesture === undefined) return
        if (gesture === 'drag') return stop.current?.()
        swiping = true
        settling.current?.stop()
        document.getSelection()?.removeAllRanges()
        // A mouse keeps the swipe as it leaves the row; a finger's is the row's already.
        if (pointerType !== 'touch') row.setPointerCapture?.(pointerId)
        setState('swiping')
      }
      x.set(swipeOffset(from + dx))
      const nowArmed = -(from + dx) >= SWIPE_COMMIT
      if (nowArmed === armed) return
      armed = nowArmed
      // A tick under the finger as it crosses, where the device has one.
      if (armed && pointerType === 'touch') navigator.vibrate?.(8)
      setState(armed ? 'armed' : 'swiping')
    }

    const end = (commit: boolean) => (last: PointerEvent | KeyboardEvent) => {
      if ('pointerId' in last && last.pointerId !== pointerId) return
      if (last instanceof KeyboardEvent && last.key !== 'Escape') return
      const was = swiping
      stop.current?.()
      if (!was) return
      addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => removeEventListener('click', swallow, { capture: true }))
      if (commit && armed) latest.current?.()
      settle()
    }
    const up = end(true)
    const cancel = end(false)
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
    addEventListener('pointercancel', cancel)
    addEventListener('keydown', cancel)
    stop.current = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      removeEventListener('pointercancel', cancel)
      removeEventListener('keydown', cancel)
      if (row.hasPointerCapture?.(pointerId)) row.releasePointerCapture(pointerId)
      stop.current = undefined
    }
  }

  return { x, state, onPointerDown }
}
