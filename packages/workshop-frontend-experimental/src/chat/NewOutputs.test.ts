import { describe, expect, it } from 'vitest'
import type { ActionItem, ChatFeed, OutputItem } from './chatItems'
import { NewChanges, NewOutputs } from './NewOutputs'

const output = (id: number, type: OutputItem['type'] = 'gadget') => ({ kind: 'output', key: `output:${id}`, id, workpieceId: id, title: `Output ${id}`, type, draft: true }) as OutputItem
const feed = (items: OutputItem[], pinned: OutputItem[]): Pick<ChatFeed, 'items' | 'pinned'> => ({ items, pinned })

describe('NewOutputs', () => {
  it('takes nothing the chat had made by the time it was opened', () => {
    const made = new NewOutputs()
    expect(made.take(feed([output(1)], [output(2)]))).toBeUndefined()
    expect(made.take(feed([output(1)], [output(2)]))).toBeUndefined()
  })

  it('takes what is made after, once', () => {
    const made = new NewOutputs()
    made.take(feed([], []))
    expect(made.take(feed([], [output(1)]))?.workpieceId).toBe(1)
    expect(made.take(feed([], [output(1)]))).toBeUndefined()
  })

  it('takes the latest of several made at once', () => {
    const made = new NewOutputs()
    made.take(feed([], []))
    expect(made.take(feed([], [output(1), output(2)]))?.workpieceId).toBe(2)
  })

  it('does not take one again when its turn ends and it joins the conversation', () => {
    const made = new NewOutputs()
    made.take(feed([], []))
    made.take(feed([], [output(1)]))
    expect(made.take(feed([output(1)], []))).toBeUndefined()
  })

  it('does not take a worktree, nor one made after it', () => {
    const made = new NewOutputs()
    made.take(feed([], []))
    expect(made.take(feed([], [output(1, 'worktree')]))).toBeUndefined()
    expect(made.take(feed([], [output(1, 'worktree'), output(2)]))?.workpieceId).toBe(2)
  })

  it('takes what was made before a worktree that came with it', () => {
    const made = new NewOutputs()
    made.take(feed([], []))
    expect(made.take(feed([], [output(1), output(2, 'worktree')]))?.workpieceId).toBe(1)
  })

  it('does not take what comes in with earlier history', () => {
    const made = new NewOutputs()
    made.take(feed([output(5)], []))
    expect(made.take(feed([output(1), output(5)], []))).toBeUndefined()
  })
})

const queued = (id: number, gatekeeperId: number, extra: Partial<ActionItem> = {}) =>
  ({ kind: 'action', key: `action:${id}`, id, actionId: id, title: '', description: '', fields: [], state: 'pending', incomplete: false, waitsForKeep: true, needsApproval: false, gatekeeperId, ...extra }) as ActionItem
const changes = (pinned: ActionItem[], items: ActionItem[] = []) => ({ items, pinned })
const always = () => true

describe('NewChanges', () => {
  it('takes nothing the chat had queued by the time it was opened, and what it queues after, once for what it changes', () => {
    const queuedNow = new NewChanges()
    expect(queuedNow.take(changes([queued(1, 7)]), always, always)).toBeUndefined()
    expect(queuedNow.take(changes([queued(1, 7), queued(2, 8)]), always, always)?.actionId).toBe(2)
    // Another change to the same thing is seen there already.
    expect(queuedNow.take(changes([queued(1, 7), queued(2, 8), queued(3, 8)]), always, always)).toBeUndefined()
    expect(queuedNow.take(changes([queued(4, 8, { location: { anchor: 'other', label: 'Other' } })]), always, always)?.actionId).toBe(4)
  })

  it('takes one whose connection says it draws it only once it does, and none the keep does not ask about', () => {
    const queuedNow = new NewChanges()
    queuedNow.take(changes([]), always, always)
    let draws = false
    expect(queuedNow.take(changes([queued(1, 7)]), always, () => draws)).toBeUndefined()
    draws = true
    expect(queuedNow.take(changes([queued(1, 7)]), always, () => draws)?.actionId).toBe(1)
    expect(queuedNow.take(changes([queued(2, 9)]), () => false, always)).toBeUndefined()
    expect(queuedNow.take(changes([queued(2, 9)]), always, always)).toBeUndefined()
  })

  it('takes no action the agent waits on, which its own card asks about', () => {
    const queuedNow = new NewChanges()
    queuedNow.take(changes([]), always, always)
    expect(queuedNow.take(changes([queued(1, 7, { waitsForKeep: false })]), always, always)).toBeUndefined()
  })
})
