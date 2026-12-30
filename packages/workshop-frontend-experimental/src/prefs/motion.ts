import { MOTION_LEVELS, systemMotionLevel, type MotionLevel, type MotionLevelSource } from '@gadgets/ui'
import { isRecord, stored } from './stored'

const store = stored<{ level: MotionLevel } | undefined>(
  'workshop-app:motion',
  (value) => (isRecord(value) && MOTION_LEVELS.includes(value.level as MotionLevel) ? { level: value.level as MotionLevel } : undefined),
  undefined,
)

const listeners = new Set<() => void>()

// A touch device: a finger for a pointer, and nothing to hover with. Not a narrow screen, which
// a desktop's window may be, and which changes as it is resized.
const touchDevice = () => (typeof matchMedia === 'function' ? matchMedia('(hover: none) and (pointer: coarse)') : undefined)

// The level until the person chooses one: the system's, but calm rather than full on a touch
// device, where what is on screen is under a finger and overshoot is more than it needs.
const unchosenLevel = (): MotionLevel => {
  const system = systemMotionLevel.read()
  return system === 'full' && touchDevice()?.matches ? 'calm' : system
}

/**
 * The level the person chose on this device, for `provideMotionLevel`: until they choose, the
 * system's reduce-motion setting decides, and a touch device is calm where that asks for nothing
 * less. It may change with a new choice here, in another tab, or in the system.
 */
export const chosenMotionLevel: MotionLevelSource = {
  read: () => store.read()?.level ?? unchosenLevel(),
  subscribe: (onChange) => {
    listeners.add(onChange)
    const stopSystem = systemMotionLevel.subscribe(onChange)
    const touch = touchDevice()
    touch?.addEventListener('change', onChange)
    addEventListener('storage', onChange)
    return () => {
      listeners.delete(onChange)
      stopSystem()
      touch?.removeEventListener('change', onChange)
      removeEventListener('storage', onChange)
    }
  },
}

/** Keeps the level for this device and has the page take it on now. */
export const writeMotionLevel = (level: MotionLevel) => {
  store.write({ level })
  for (const listener of listeners) listener()
}
