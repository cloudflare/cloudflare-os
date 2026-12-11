import { describe, expect, it } from 'vitest'
import type { ChatFeed, OutputItem } from './chatItems'
import { NewOutputs } from './NewOutputs'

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
