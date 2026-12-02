import { afterEach, describe, expect, it, vi } from 'vitest'
import { onceNoUnsentWork, unsentWork } from './unsentWork'

const releases: Array<() => void> = []
const hold = () => {
  const release = unsentWork.hold()
  releases.push(release)
  return release
}

afterEach(() => {
  for (const release of releases.splice(0)) release()
})

describe('onceNoUnsentWork', () => {
  it('runs at once where nothing is unsent', () => {
    const run = vi.fn<() => void>()
    onceNoUnsentWork(run)
    expect(run).toHaveBeenCalledOnce()
  })

  it('waits for every draft to have gone, then runs once', () => {
    const run = vi.fn<() => void>()
    const first = hold()
    const second = hold()
    onceNoUnsentWork(run)
    first()
    expect(run).not.toHaveBeenCalled()
    second()
    expect(run).toHaveBeenCalledOnce()
    hold()()
    expect(run).toHaveBeenCalledOnce()
  })

  it('does not run once called off', () => {
    const run = vi.fn<() => void>()
    const release = hold()
    const cancel = onceNoUnsentWork(run)
    cancel()
    release()
    expect(run).not.toHaveBeenCalled()
  })

  it('lets go of a hold only once', () => {
    const run = vi.fn<() => void>()
    const release = hold()
    hold()
    onceNoUnsentWork(run)
    release()
    release()
    expect(unsentWork.has()).toBe(true)
    expect(run).not.toHaveBeenCalled()
  })
})
