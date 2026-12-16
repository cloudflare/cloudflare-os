import { describe, expect, it } from 'vitest'
import type { ActionItem, ChatFeed, ChatItem, OutputItem, PreviewItem } from './chatItems'
import { NewOutputs } from './NewOutputs'

const output = (id: number, type: OutputItem['type'] = 'gadget') => ({ kind: 'output', key: `output:${id}`, id, workpieceId: id, title: `Output ${id}`, type, draft: true }) as OutputItem
const feed = (items: ChatItem[], pinned: ChatFeed['pinned']): Pick<ChatFeed, 'items' | 'pinned'> => ({ items, pinned })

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

  it('does not take an older output of the open turn paged in after a newer one was taken', () => {
    const made = new NewOutputs()
    made.take(feed([], []))
    expect(made.take(feed([], [output(5)]))?.workpieceId).toBe(5)
    expect(made.take(feed([], [output(3), output(5)]))).toBeUndefined()
    expect(made.take(feed([], [output(3), output(5), output(8)]))?.workpieceId).toBe(8)
  })

  it('does not take an older output of the open turn paged in after newer messages, though no output was among them', () => {
    const made = new NewOutputs()
    const reply = { kind: 'assistant', key: 'assistant:120', id: 120 } as ChatItem
    const action = { kind: 'action', key: 'action:121', id: 121 } as ActionItem
    made.take(feed([reply], [action]))
    expect(made.take(feed([reply], [output(30), action]))).toBeUndefined()
    expect(made.take(feed([reply], [output(30), action, output(122)]))?.workpieceId).toBe(122)
  })

  it('never takes what a connection draws or an action changes, which open only from their cards', () => {
    const made = new NewOutputs()
    made.take(feed([], []))
    const preview = { kind: 'preview', key: 'preview:1:7', id: 2, gatekeeperId: 7, title: 'Doc', hasPending: true } as PreviewItem
    const action = { kind: 'action', key: 'action:3', id: 3, actionId: 3, gatekeeperId: 7, state: 'pending', waitsForKeep: true } as ActionItem
    expect(made.take(feed([], [preview, action]))).toBeUndefined()
    expect(made.take(feed([], [preview, action, output(4)]))?.workpieceId).toBe(4)
  })
})
