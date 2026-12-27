import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chosenMotionLevel, writeMotionLevel } from './motion'

const system = vi.hoisted(() => ({ reduces: false }))

vi.mock('@gadgets/ui', () => ({
  MOTION_LEVELS: ['full', 'calm', 'off'],
  systemMotionLevel: { read: () => (system.reduces ? 'off' : 'full'), subscribe: () => () => {} },
}))

const keep = (kept?: string) => {
  const store = new Map<string, string>(kept ? [['workshop-app:motion', kept]] : [])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  })
}

describe('motion level', () => {
  beforeEach(() => {
    system.reduces = false
    vi.stubGlobal('addEventListener', () => {})
    vi.stubGlobal('removeEventListener', () => {})
  })
  afterEach(() => vi.unstubAllGlobals())

  it('is full until the system asks for less', () => {
    keep()
    expect(chosenMotionLevel.read()).toBe('full')
    system.reduces = true
    expect(chosenMotionLevel.read()).toBe('off')
  })

  it('is calm on a touch device, unless the system asks for less', () => {
    keep()
    const asked: string[] = []
    vi.stubGlobal('matchMedia', (query: string) => {
      asked.push(query)
      return { matches: true, addEventListener: () => {}, removeEventListener: () => {} }
    })
    expect(chosenMotionLevel.read()).toBe('calm')
    expect(asked).toEqual(['(hover: none) and (pointer: coarse)'])
    system.reduces = true
    expect(chosenMotionLevel.read()).toBe('off')
  })

  it('is what was chosen on a touch device too', () => {
    keep(JSON.stringify({ level: 'full' }))
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    expect(chosenMotionLevel.read()).toBe('full')
  })

  it('hears of a device that becomes a touch one, and stops hearing', () => {
    keep()
    const heard = new Set<() => void>()
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: (_: string, listener: () => void) => void heard.add(listener),
      removeEventListener: (_: string, listener: () => void) => void heard.delete(listener),
    }))
    const stop = chosenMotionLevel.subscribe(() => {})
    expect(heard.size).toBe(1)
    stop()
    expect(heard.size).toBe(0)
  })

  it('is what was chosen, whatever the system asks', () => {
    keep(JSON.stringify({ level: 'calm' }))
    system.reduces = true
    expect(chosenMotionLevel.read()).toBe('calm')
  })

  it('ignores a choice it does not know', () => {
    keep(JSON.stringify({ level: 'wild' }))
    expect(chosenMotionLevel.read()).toBe('full')
  })

  it('keeps a new choice and tells listeners', () => {
    keep()
    const heard = vi.fn<() => void>()
    const stop = chosenMotionLevel.subscribe(heard)
    writeMotionLevel('off')
    expect(chosenMotionLevel.read()).toBe('off')
    expect(heard).toHaveBeenCalledTimes(1)
    stop()
    writeMotionLevel('full')
    expect(heard).toHaveBeenCalledTimes(1)
  })
})
