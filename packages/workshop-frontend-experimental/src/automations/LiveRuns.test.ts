import { describe, expect, it, vi } from 'vitest'
import type { RunChat } from './gadgetCrew'
import { LiveRuns, type RunSession } from './LiveRuns'

// A chat's session, as far as a run is watched through it: what it says, set by the test, and whether it is held.
class FakeSession implements RunSession {
  #snapshot: RunChat = { status: 'loading' }
  #listeners = new Set<() => void>()
  held = 0
  constructor(readonly chatId: number) {}
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }
  getSnapshot = () => this.#snapshot
  get listeners() {
    return this.#listeners.size
  }
  says(activity: string | undefined, labels: string[] = []) {
    this.#snapshot = { status: 'ready', activity, work: labels.map((label, index) => ({ type: 'call', key: String(index), label })) }
    for (const listener of this.#listeners) listener()
  }
}

const setup = () => {
  const made = new Map<number, FakeSession>()
  const asked: string[] = []
  const runs = new LiveRuns<FakeSession>({
    get: (workspaceId, chatId) => {
      asked.push(workspaceId)
      if (!made.has(chatId)) made.set(chatId, new FakeSession(chatId))
      return made.get(chatId)!
    },
    hold: (session) => {
      session.held += 1
      return () => void (session.held -= 1)
    },
  }, 'ws')
  return { runs, session: (chatId: number) => made.get(chatId)!, asked }
}

describe('LiveRuns', () => {
  it('holds the chat of each run it watches, in its workspace, and says what each is doing as it says so', () => {
    const { runs, session, asked } = setup()
    const changed = vi.fn<() => void>()
    runs.subscribe(changed)
    runs.watch([3, 4])
    expect([session(3).held, session(4).held, asked]).toEqual([1, 1, ['ws', 'ws']])
    expect(runs.getSnapshot().size).toBe(0)

    session(3).says('Reading the email', ['Read the email'])
    expect(runs.getSnapshot().get(3)).toEqual({ words: 'Reading the email', steps: [{ key: '0', label: 'Read the email' }] })
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('keeps the same map until what a run says changes', () => {
    const { runs, session } = setup()
    runs.watch([3])
    session(3).says('Typing')
    const before = runs.getSnapshot()
    session(3).says('Typing')
    expect(runs.getSnapshot()).toBe(before)
    session(3).says('Reading')
    expect(runs.getSnapshot()).not.toBe(before)
  })

  it('forgets a run whose agent is no longer at work', () => {
    const { runs, session } = setup()
    runs.watch([3])
    session(3).says('Typing')
    session(3).says(undefined)
    expect(runs.getSnapshot().size).toBe(0)
  })

  it('lets go of a run no longer wanted, keeping those that still are as they were', () => {
    const { runs, session } = setup()
    runs.watch([3, 4])
    session(3).says('Typing')
    session(4).says('Reading')
    runs.watch([4, 5])
    expect([session(3).held, session(3).listeners, session(4).held, session(4).listeners, session(5).held]).toEqual([0, 0, 1, 1, 1])
    expect([...runs.getSnapshot().keys()]).toEqual([4])
    // What one let go says is no longer heard.
    session(3).says('Reading')
    expect(runs.getSnapshot().has(3)).toBe(false)
  })

  it('lets every run go when stopped, and watches again after', () => {
    const { runs, session } = setup()
    runs.watch([3])
    session(3).says('Typing')
    runs.stop()
    expect([session(3).held, runs.getSnapshot().size]).toEqual([0, 0])
    runs.watch([3])
    expect([session(3).held, runs.getSnapshot().get(3)?.words]).toEqual([1, 'Typing'])
  })
})
