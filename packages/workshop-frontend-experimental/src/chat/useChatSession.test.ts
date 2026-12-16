import { describe, expect, it } from 'vitest'
import type { ChatSnapshot } from './ChatSession'
import { chatOutline, type ChatOutline } from './useChatSession'

const LOADING: ChatOutline = { status: 'loading' }
const ready = (parts: Partial<Extract<ChatSnapshot, { status: 'ready' }>> = {}) =>
  ({ status: 'ready', title: 'Notes', items: [], pinned: [], mode: 'review', agentActive: true, activity: 'Typing', work: [], gatekeepersSeen: '', ...parts }) as Extract<ChatSnapshot, { status: 'ready' }>

describe('chatOutline', () => {
  it('is the same for every word of a reply, and new when a message arrives', () => {
    const first = ready()
    const outline = chatOutline(LOADING, first)
    expect(outline).toEqual({ status: 'ready', title: 'Notes', items: first.items, pinned: first.pinned, mode: 'review', agentActive: true, gatekeepersSeen: '' })

    // What is being written moves: the rows do not.
    const next = ready({ items: first.items, pinned: first.pinned, activity: 'Floating ideas', work: [{ type: 'writing', key: 'live:writing', text: 'It is' }] })
    expect(chatOutline(outline, next)).toBe(outline)

    const arrived = chatOutline(outline, ready({ items: [], pinned: first.pinned }))
    expect(arrived).not.toBe(outline)
  })

  it('is new when the chat is renamed, changes mode, its agent stops, or it shows signs of another connection', () => {
    const first = ready()
    const outline = chatOutline(LOADING, first)
    for (const change of [{ title: 'Plans' }, { mode: 'auto' as const }, { agentActive: false }, { gatekeepersSeen: 'o7' }]) {
      expect(chatOutline(outline, { ...first, ...change })).toMatchObject(change)
    }
  })

  it('is the chat itself while it is not ready', () => {
    const failed: ChatSnapshot = { status: 'failed', message: 'Gone.' }
    expect(chatOutline(chatOutline(LOADING, ready()), failed)).toBe(failed)
  })
})
