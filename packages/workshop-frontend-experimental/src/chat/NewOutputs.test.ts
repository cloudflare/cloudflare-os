import { describe, expect, it } from 'vitest'
import type { ActionItem, ChatFeed, OutputItem } from './chatItems'
import { laterOf, NewChanges, NewOutputs, NewToShow } from './NewOutputs'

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
    expect(queuedNow.take(changes([queued(1, 7)]), always)).toBeUndefined()
    expect(queuedNow.take(changes([queued(1, 7), queued(2, 8)]), always)?.actionId).toBe(2)
    // Another change to the same thing is seen there already.
    expect(queuedNow.take(changes([queued(1, 7), queued(2, 8), queued(3, 8)]), always)).toBeUndefined()
    expect(queuedNow.take(changes([queued(4, 8, { location: { anchor: 'other', label: 'Other' } })]), always)?.actionId).toBe(4)
  })

  it('takes one whose connection says it draws it only once it does, and one that goes ahead by itself as any other', () => {
    const queuedNow = new NewChanges()
    queuedNow.take(changes([]), always)
    let draws = false
    expect(queuedNow.take(changes([queued(1, 7)]), () => draws)).toBeUndefined()
    draws = true
    expect(queuedNow.take(changes([queued(1, 7)]), () => draws)?.actionId).toBe(1)
    expect(queuedNow.take(changes([queued(1, 7), queued(2, 9, { goesAhead: true })]), always)?.actionId).toBe(2)
  })

  it('takes one applied before its connection said it draws it, and not one denied by then', () => {
    const queuedNow = new NewChanges()
    queuedNow.take(changes([]), always)
    let draws = false
    expect(queuedNow.take(changes([queued(1, 7), queued(2, 8)]), () => draws)).toBeUndefined()
    draws = true
    const since = changes([queued(1, 7, { state: 'approved', waitsForKeep: false }), queued(2, 8, { state: 'denied', waitsForKeep: false })])
    expect(queuedNow.take(since, () => draws)?.actionId).toBe(1)
    expect(queuedNow.take(since, () => draws)).toBeUndefined()
    // What the denied one would have changed is shown when something does change it.
    expect(queuedNow.take(changes([...since.pinned, queued(3, 8)]), () => draws)?.actionId).toBe(3)
  })

  it('takes no fresh change to what was changed before the chat was opened, as a gadget made before is not shown again', () => {
    const queuedNow = new NewChanges()
    expect(queuedNow.take(changes([queued(1, 7, { state: 'approved', waitsForKeep: false })]), always)).toBeUndefined()
    expect(queuedNow.take(changes([queued(1, 7, { state: 'approved', waitsForKeep: false }), queued(2, 7)]), always)).toBeUndefined()
  })

  it('takes a change to what the chat had only been denied changing by the time it was opened', () => {
    const queuedNow = new NewChanges()
    const denied = queued(1, 7, { state: 'denied', waitsForKeep: false })
    expect(queuedNow.take(changes([denied]), always)).toBeUndefined()
    expect(queuedNow.take(changes([denied, queued(2, 7)]), always)?.actionId).toBe(2)
  })

  it('takes no action the agent waits on, which its own card asks about', () => {
    const queuedNow = new NewChanges()
    queuedNow.take(changes([]), always)
    expect(queuedNow.take(changes([queued(1, 7, { waitsForKeep: false })]), always)).toBeUndefined()
  })
})

describe('laterOf', () => {
  it('is whichever there is, and of both the later in the conversation', () => {
    expect(laterOf(undefined, undefined)).toBeUndefined()
    expect(laterOf(output(3), undefined)?.kind).toBe('output')
    expect(laterOf(undefined, queued(3, 7))?.kind).toBe('action')
    expect(laterOf(output(5), queued(3, 7))?.kind).toBe('output')
    expect(laterOf(output(3), queued(5, 7))?.kind).toBe('action')
    // One message that made a gadget and changed a document: the change, which is asked about.
    expect(laterOf(output(4), queued(4, 7))?.kind).toBe('action')
  })
})

describe('NewToShow', () => {
  it('tells the later of what is made and what is changed, and no change from before it that is found to be drawn afterwards', () => {
    const arrivals = new NewToShow()
    arrivals.take({ items: [], pinned: [] }, always)
    let draws = false
    // A change whose connection has yet to answer, and then a gadget.
    expect(arrivals.take({ items: [], pinned: [queued(3, 7)] }, () => draws)).toBeUndefined()
    expect(arrivals.take({ items: [], pinned: [queued(3, 7), output(5)] }, () => draws)?.kind).toBe('output')
    draws = true
    expect(arrivals.take({ items: [], pinned: [queued(3, 7), output(5)] }, () => draws)).toBeUndefined()
    expect(arrivals.take({ items: [], pinned: [queued(3, 7), output(5), queued(8, 9)] }, () => draws)?.kind).toBe('action')
  })

  it('shows a thing once, so not for a later change to one that gave way to a gadget made after it', () => {
    const arrivals = new NewToShow()
    arrivals.take({ items: [], pinned: [] }, always)
    expect(arrivals.take({ items: [], pinned: [queued(3, 7), output(5)] }, always)?.kind).toBe('output')
    expect(arrivals.take({ items: [], pinned: [queued(3, 7), output(5), queued(8, 7)] }, always)).toBeUndefined()
  })
})
