import { describe, expect, it } from 'vitest'
import type { UnreadThread } from '@gadgets/workshop-shared/api'
import { chatsWaitingOf, RECENT_FOR, recentChatsOf } from './recentChats'

const NOW = 10 * RECENT_FOR
const ago = (minutes: number) => new Date(NOW - minutes * 60_000)
const grace = { type: 'user' as const, id: 'grace', name: 'Grace' }
const WAITS = { waiting: { kind: 'action' as const } }

const thread = (chatId: number, minutesAgo: number, more: Partial<UnreadThread> = {}): UnreadThread => ({
  workspaceId: 'w', chatId, unreadMessageCount: 0, readThroughSequence: 3, notificationsEnabled: true,
  chatTitle: `Chat ${chatId}`, latestSequence: 3, latestMessagePreview: `Said in ${chatId}`, latestActivityAt: ago(minutesAgo), ...more,
})
const listed = (threads: UnreadThread[], hidden: Record<string, number> = {}, pinned: string[] = []) =>
  recentChatsOf(threads, new Map(Object.entries(hidden)), NOW, pinned.map((key) => ({ key, title: `Pinned ${key}` })))

describe('recentChatsOf', () => {
  it('never lists an agent’s run, read, waiting or pinned, as far as its chat is known to be one', () => {
    const threads = [thread(1, 30), thread(2, 5), thread(3, 1, WAITS)]
    const pinned = ['w:2', 'w:9'].map((key) => ({ key, title: `Pinned ${key}` }))
    expect(recentChatsOf(threads, new Map(), NOW, pinned, new Set(['w:2', 'w:3', 'w:9'])).map(({ key }) => key)).toEqual(['w:1'])
  })

  it('leaves out a run the account marks as one, which waits, but counts it among what waits', () => {
    const threads = [thread(1, 30), thread(4, 1, { ...WAITS, agentRun: true })]
    expect(listed(threads).map(({ key }) => key)).toEqual(['w:1'])
    expect(chatsWaitingOf(threads)).toEqual(new Map([['w', { chats: 0, runs: 1 }]]))
    // Nor is it drawn back from a pin this browser has not yet learned is a run's.
    expect(recentChatsOf(threads, new Map(), NOW, [{ key: 'w:4', title: 'Pinned' }]).map(({ key }) => key)).toEqual(['w:1'])
  })

  it('lists the chats the viewer has read, asked to hear of, or wrote in, the latest first', () => {
    const threads = [
      thread(1, 30),
      thread(2, 5, { readThroughSequence: -1, notificationsEnabledOverride: true }),
      thread(3, 10, { readThroughSequence: -1, participated: true }),
      // Never opened, written in or asked to hear of.
      thread(4, 1, { readThroughSequence: -1 }),
    ]
    expect(listed(threads).map(({ key }) => key)).toEqual(['w:2', 'w:3', 'w:1'])
  })

  it('lists what waits on a person among the rest, by when it was last active, whether or not the viewer takes part', () => {
    const threads = [thread(1, 1), thread(2, 10, WAITS), thread(3, 20, { readThroughSequence: -1, waiting: { kind: 'approval' } })]
    expect(listed(threads).map(({ key, waiting }) => [key, waiting]))
      .toEqual([['w:1', undefined], ['w:2', 'action'], ['w:3', 'approval']])
  })

  it('leaves out what was last active too long ago, unless it waits', () => {
    const old = RECENT_FOR / 60_000 + 1
    expect(listed([thread(1, old), thread(2, old, WAITS)]).map(({ key }) => key)).toEqual(['w:2'])
  })

  it('leaves out a chat taken out of the sidebar until it waits on a person after more happened in it', () => {
    const hidden = { 'w:1': ago(5).getTime(), 'w:2': ago(5).getTime() }
    expect(listed([thread(1, 5), thread(2, 5, WAITS)], hidden)).toEqual([])
    expect(listed([thread(1, 1), thread(2, 1, WAITS)], hidden).map(({ key }) => key)).toEqual(['w:2'])
  })

  it('lists the pinned first, the latest pinned first, then the rest by when they were last active', () => {
    const chats = listed([thread(1, 1), thread(2, 30), thread(3, 5), thread(4, 10)], {}, ['w:4', 'w:2'])
    expect(chats.map(({ key, pinned }) => [key, pinned])).toEqual([['w:4', true], ['w:2', true], ['w:1', false], ['w:3', false]])
  })

  it('keeps a pinned chat however long ago it was active, or whether the viewer takes part, but not once it is hidden', () => {
    const old = RECENT_FOR / 60_000 + 1
    expect(listed([thread(1, old), thread(2, 5, { readThroughSequence: -1 })], {}, ['w:1', 'w:2']).map(({ key }) => key)).toEqual(['w:1', 'w:2'])
    expect(listed([thread(1, 5)], { 'w:1': ago(5).getTime() }, ['w:1'])).toEqual([])
  })

  it('draws a pinned chat the threads do not have from its pin, in its place among the pinned', () => {
    const chats = listed([thread(1, 1), thread(2, 5)], {}, ['w:2', 'other:workspace:9', 'w:1'])
    expect(chats.map(({ key }) => key)).toEqual(['w:2', 'other:workspace:9', 'w:1'])
    expect(chats[1]).toMatchObject({ workspaceId: 'other:workspace', chatId: 9, title: 'Pinned other:workspace:9', pinned: true, unread: false, working: false })
    expect(chats[1].latest).toBeUndefined()
  })

  it('leaves out a pin the threads do not have once it is hidden, or that names no chat', () => {
    expect(listed([], { 'w:3': 0 }, ['w:3', 'nonsense'])).toEqual([])
  })

  it('does not count the pinned against the most it lists', () => {
    const threads = Array.from({ length: 32 }, (_, index) => thread(index + 1, index + 1))
    const chats = listed(threads, {}, ['w:31', 'w:32'])
    expect(chats).toHaveLength(32)
    expect(chats.slice(0, 2).map(({ key }) => key)).toEqual(['w:31', 'w:32'])
  })

  it('says it is unread only where the viewer hears of it, muted where they muted it, and working while its agent works', () => {
    const [first, second] = listed([
      thread(1, 1, { unreadMessageCount: 2 }),
      thread(2, 2, { unreadMessageCount: 2, notificationsEnabled: false, notificationsEnabledOverride: false, working: true }),
    ])
    expect(first).toMatchObject({ key: 'w:1', unread: true, muted: false, working: false })
    expect(second).toMatchObject({ key: 'w:2', unread: false, muted: true, working: true })
  })

  it('says what a chat last said and who said it, and what it asks while it waits', () => {
    const chats = listed([
      thread(1, 5, { latestAuthor: grace, latestMessagePreview: '**Done**' }),
      thread(2, 6, { latestMessagePreview: '' }),
      thread(3, 4, { waiting: { kind: 'action', ask: { type: 'connection', vendorName: 'Jira', reason: 'To read issues' } } }),
    ])
    expect(Object.fromEntries(chats.map(({ key, latest }) => [key, latest]))).toEqual({
      'w:3': { text: 'Connect Jira · To read issues' },
      'w:1': { text: 'Done', author: grace },
      'w:2': undefined,
    })
  })
})
