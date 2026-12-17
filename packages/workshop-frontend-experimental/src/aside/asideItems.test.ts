import { describe, expect, it } from 'vitest'
import type { ChatSnapshot } from '@/chat/ChatSession'
import type { ActionItem, ChatItem, OutputItem, UserItem } from '@/chat/chatItems'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { actedThrough, asideItemFor, carriedOpen, chatAsideItems, connectionItems, drawnWith, connectionsSeen, formatAsideRef, itemPageId, keptVersion, listedBesideChat, parseAsideRef, parseItemPageId, spotFor, validateAsideParam, validateSpotParam, workspaceAsideItems } from './asideItems'

const output = (id: number, workpieceId: number, title: string): OutputItem => ({
  kind: 'output', id, key: `output:${id}`, workpieceId, title, type: 'gadget', draft: false,
})
const user = (id: number, sentAt?: Date, files: string[] = []): UserItem => ({
  kind: 'user', id, key: `user:${id}`, text: '', parts: [], sentAt,
  attachments: files.map((name) => ({ id: name, name, mimeType: 'text/plain', size: 1 })),
})
const action = (id: number, gatekeeperId: number, location?: string): ActionItem => ({
  kind: 'action', id, key: `action:${id}`, actionId: id, title: `Action ${id}`, description: '', fields: [], state: 'pending', incomplete: false,
  waitsForKeep: true, kept: false, needsApproval: false, goesAhead: false, inline: false, gatekeeperId, resource: { title: `Doc ${gatekeeperId}`, url: `https://docs.example.com/${gatekeeperId}` },
  location: location === undefined ? undefined : { anchor: location, label: `File ${location}` },
  turnId: '0',
})
const ready = (
  items: ChatItem[],
  pinned: Array<OutputItem | ActionItem> = [],
  workpieceLooks: ReadonlyMap<number, OutputItem['look']> = new Map(),
): ChatSnapshot => ({
  status: 'ready', title: undefined, notificationsRequireParticipation: false, agent: undefined, usage: {}, items, pinned, activity: undefined, work: [], agentActive: false, waiting: [],
  sendError: undefined, keep: undefined, actionError: undefined, workpieceLooks, workpieceTitles: new Map(), hasEarlier: false, loadingEarlier: false, historyError: undefined, mode: 'review',
})

describe('aside refs', () => {
  it('reads back what it writes', () => {
    expect(parseAsideRef(formatAsideRef({ kind: 'output', workpieceId: 0 }))).toEqual({ kind: 'output', workpieceId: 0 })
    expect(parseAsideRef(formatAsideRef({ kind: 'file', fileId: 'a-b:c' }))).toEqual({ kind: 'file', fileId: 'a-b:c' })
    expect(parseAsideRef(formatAsideRef({ kind: 'connection', gatekeeperId: 7 }))).toEqual({ kind: 'connection', gatekeeperId: 7 })
    expect(parseAsideRef(formatAsideRef({ kind: 'connection', gatekeeperId: 7, item: 'file:a b/c:d' }))).toEqual({ kind: 'connection', gatekeeperId: 7, item: 'file:a b/c:d' })
  })

  it('names no item longer than a gadget’s page could be sent to', () => {
    expect(parseAsideRef(`connection-7:${'a'.repeat(256)}`)).toMatchObject({ item: 'a'.repeat(256) })
    expect(parseAsideRef(`connection-7:${'a'.repeat(257)}`)).toBeUndefined()
    expect(parseAsideRef('connection-x')).toBeUndefined()
  })

  it('takes a spot only as a gadget’s page could have said it', () => {
    expect(validateSpotParam('sheet/q3/cell/B7')).toBe('sheet/q3/cell/B7')
    expect(validateSpotParam('')).toBe('')
    expect(validateSpotParam('a'.repeat(256))).toHaveLength(256)
    for (const value of [undefined, null, 12, true, { sheet: 'q3' }, 'a'.repeat(257)]) expect(validateSpotParam(value)).toBeUndefined()
  })

  it('keeps the spot the address names for as long as the same thing is shown, and takes one given', () => {
    const shown = { open: 12, at: 'cell/B7' }
    expect(spotFor(shown, '12')).toBe('cell/B7')
    expect(spotFor(shown, '12', 'cell/C1')).toBe('cell/C1')
    // A spot is one gadget's: it means nothing in another, nor with nothing shown.
    expect(spotFor(shown, '13')).toBeUndefined()
    expect(spotFor(shown, '13', 'slide/2')).toBe('slide/2')
    expect(spotFor(shown, undefined)).toBeUndefined()
    expect(spotFor(shown, undefined, 'cell/C1')).toBeUndefined()
    expect(spotFor({ open: '12', at: 7 }, '12')).toBeUndefined()
  })

  it('takes what made it into the URL as a number', () => {
    expect(validateAsideParam(12)).toBe('12')
  })

  it('names nothing for what is not a ref', () => {
    for (const value of [undefined, 1.5, -1, '', 'output', 'output:12', '-1', '1.5', 'abc', 'file-', 'chat-1']) {
      expect(validateAsideParam(value)).toBeUndefined()
    }
  })

  it('carries an output from one page of a workspace to another, and leaves a file with its chat', () => {
    expect(carriedOpen('12')).toBe('12')
    expect(carriedOpen(12)).toBe('12')
    expect(carriedOpen('file-a-b')).toBeUndefined()
    expect(carriedOpen(undefined)).toBeUndefined()
    expect(carriedOpen('abc')).toBeUndefined()
  })

  it('puts the workspace in front on an item’s own page, and reads it back', () => {
    const workspaceId = '3f9a0c2e'
    for (const ref of [{ kind: 'output', workpieceId: 12 }, { kind: 'file', fileId: 'a-b-1' }] as const) {
      expect(itemPageId(workspaceId, ref)).toBe(`${workspaceId}-${formatAsideRef(ref)}`)
      expect(parseItemPageId(itemPageId(workspaceId, ref))).toEqual({ workspaceId, ref })
    }
    for (const id of ['3f9a0c2e', '3f9a0c2e-', '3f9a0c2e-abc', '-12', '3f9a0c2e-file-']) expect(parseItemPageId(id)).toBeUndefined()
  })
})

describe('chatAsideItems', () => {

  it('opens a file made in the chat at its service once it is saved, though the changes made to it since have no address', () => {
    const made = { ...action(1, 7), state: 'approved' as const }
    const edit = { ...action(2, 7), resource: { title: 'Doc 7' } }
    const [item] = chatAsideItems('w', 3, ready([made, edit]), () => true)
    expect(item).toMatchObject({ title: 'Doc 7', connection: { gatekeeperId: 7, url: 'https://docs.example.com/7', waiting: true } })
    // One file of a folder is never opened at its folder's address.
    expect(chatAsideItems('w', 3, ready([action(1, 8), { ...action(2, 8, 'doc-1'), resource: { title: 'Folder' } }]), () => true).find(({ key }) => key.includes('doc-1'))).toMatchObject({ connection: { item: 'doc-1', url: undefined } })
  })

  it('lists what the chat made and was sent, as far as it is loaded, most recent first, each once with its latest title', () => {
    const chat = ready([output(0, 7, 'Report'), user(1, new Date(5), ['notes.txt']), user(2, new Date(10)), output(3, 8, 'App'), output(4, 7, 'Report v2')], [output(5, 9, 'Slides')])
    expect(chatAsideItems('w', 3, chat).map(({ key, title }) => [key, title])).toEqual([
      ['9', 'Slides'],
      ['7', 'Report v2'],
      ['8', 'App'],
      ['file-notes.txt', 'notes.txt'],
    ])
  })

  it('dates a file by its message, and an output by the last message before it', () => {
    const [monday, tuesday] = [new Date('2026-11-09T10:00'), new Date('2026-11-10T10:00')]
    const chat = ready([user(1, monday, ['notes.txt']), output(2, 7, 'Report'), user(3, tuesday), output(4, 8, 'App')], [output(5, 7, 'Report v2')])
    expect(chatAsideItems('w', 3, chat).map(({ key, at }) => [key, at])).toEqual([
      ['7', tuesday],
      ['8', tuesday],
      ['file-notes.txt', monday],
    ])
  })

  it('shows an output with the changes proposed in the chat', () => {
    const [item] = chatAsideItems('w', 3, ready([output(1, 7, 'Report')]))
    expect(item).toMatchObject({ kind: 'output', output: { workspaceId: 'w', workpieceId: 7, chatId: 3 } })
  })

  it('has nothing until the chat is loaded', () => {
    expect(chatAsideItems('w', 3, { status: 'loading' })).toEqual([])
  })
})

const summary = (workspaceId: string, workpieceId: number, title: string, created: Date, noun?: string): OutputSummary => ({
  workspaceId, workpieceId, title, created, workspaceTitle: '', lastActive: created,
  output: noun === undefined ? undefined : { id: noun, noun, plural: `${noun}s`, icon: 'fileText' },
})

describe('connections beside a chat', () => {
  it('lists what the chat’s actions change through connections that draw it, each once, opened at its service', () => {
    const items = chatAsideItems('ws', 3, ready([user(0, new Date(1)), action(1, 7), action(2, 7)], [action(3, 8, 'doc-1')]), (gatekeeperId, named) => named || gatekeeperId === 7)
    expect(items.map(({ key }) => key)).toEqual(['connection-8:doc-1', 'connection-7'])
    expect(items[0]).toMatchObject({ title: 'File doc-1', connection: { gatekeeperId: 8, item: 'doc-1', url: undefined } })
    expect(items[1]).toMatchObject({ title: 'Doc 7', connection: { gatekeeperId: 7, url: 'https://docs.example.com/7', chatId: undefined } })
  })

  it('leaves out a connection that has not said it draws what it reaches, but not an item an action names', () => {
    expect(chatAsideItems('ws', 3, ready([action(1, 7), action(2, 8, 'doc-1')])).map(({ key }) => key)).toEqual(['connection-8:doc-1'])
  })

  it('reads on the chat’s branch only where it holds one (Fork)', () => {
    const forked = { ...ready([action(1, 7, 'doc')]), mode: 'fork' as const }
    expect(chatAsideItems('ws', 3, forked)[0]).toMatchObject({ connection: { chatId: 3 } })
  })

  it('names the connections the chat’s actions go through, each once', () => {
    expect(actedThrough(ready([action(1, 8), action(2, 7)], [action(3, 8)]))).toEqual([7, 8])
  })

  it('has no page of its own, and is what the ref says where the chat does not have it', () => {
    expect(asideItemFor('ws', { kind: 'connection', gatekeeperId: 7, item: 'doc' }, 3)).toEqual({ key: 'connection-7:doc', title: 'Connection', kind: 'connection', connection: { workspaceId: 'ws', gatekeeperId: 7, item: 'doc' } })
    expect(carriedOpen('connection-7')).toBeUndefined()
  })
})

describe('a workspace’s connections beside a chat', () => {
  const DOC = { id: 7, title: 'Decisions', url: 'https://docs.example.com/7', service: { name: 'Google Docs' } }

  it('lists, of what the chat changed, only what a change still waits on, with what it made', () => {
    const kept: ActionItem = { ...action(2, 8), state: 'approved', waitsForKeep: false }
    const chat = chatAsideItems('ws', 3, ready([user(0, new Date(1), ['notes.txt']), output(1, 9, 'Report'), kept], [action(3, 7)]), () => true)
    expect(chat.map(({ key }) => key).toSorted()).toEqual(['9', 'connection-7', 'connection-8', 'file-notes.txt'])
    expect(listedBesideChat(chat).map(({ key }) => key).toSorted()).toEqual(['9', 'connection-7', 'file-notes.txt'])
    // Changed and kept, and changed again since: the change that waits lists it.
    const again = chatAsideItems('ws', 3, ready([action(1, 7), { ...kept, gatekeeperId: 7 }]), () => true)
    expect(listedBesideChat(again).map(({ key }) => key)).toEqual(['connection-7'])
    expect(listedBesideChat(chatAsideItems('ws', 3, ready([kept]), () => true))).toEqual([])
  })

  it('describes each of the workspace’s as a whole, on the chat’s branch where it has one, to be shown and not listed', () => {
    const items = connectionItems('ws', [DOC, { id: 8, title: '' }], 3)
    expect(items.map(({ key, title }) => [key, title])).toEqual([['connection-7', 'Decisions'], ['connection-8', 'Connection']])
    expect(items[0]).toMatchObject({ connection: { workspaceId: 'ws', gatekeeperId: 7, url: DOC.url, service: DOC.service, chatId: 3 } })
    // One opened from the message it was sent with is told by it.
    expect(asideItemFor('ws', { kind: 'connection', gatekeeperId: 7 }, 3, items)).toBe(items[0])
    expect(listedBesideChat(items)).toEqual([])
  })

  it('counts the connections a chat has seen made: sent with a message, or asked for and set up', () => {
    const sent: UserItem = { ...user(0), parts: [{ type: 'capsule', title: 'Decisions' }, { type: 'text', text: ' add a line' }] }
    const asked = (id: number, state: 'pending' | 'connected'): ChatItem => ({ kind: 'connection', id, key: `connection:${id}`, requestId: String(id), vendorId: 'google', vendorName: 'Google', reason: '', state })
    expect(connectionsSeen(ready([sent, asked(1, 'pending')]))).toBe(1)
    expect(connectionsSeen(ready([sent, asked(1, 'connected')]))).toBe(2)
    expect(connectionsSeen({ status: 'loading' })).toBe(0)
  })
})

describe('workspaceAsideItems', () => {
  const [monday, tuesday, wednesday] = [new Date('2026-11-09T10:00'), new Date('2026-11-10T10:00'), new Date('2026-11-11T10:00')]

  it('lists what the workspace made, most recent first, shown with the chat’s changes, and nothing of other workspaces', () => {
    const library = [summary('w', 7, 'Report', monday, 'Document'), summary('other', 8, 'Elsewhere', wednesday), summary('w', 9, '', tuesday)]
    expect(workspaceAsideItems('w', 3, library, []).map(({ key, title, at }) => [key, title, at])).toEqual([
      ['9', 'Untitled', tuesday],
      ['7', 'Report', monday],
    ])
    expect(workspaceAsideItems('w', 3, library, [])[1]).toMatchObject({
      kind: 'output', output: { workspaceId: 'w', workpieceId: 7, type: 'gadget', format: { noun: 'Document', icon: 'fileText' }, chatId: 3 },
    })
  })

  it('adds what the chat made that the library does not have yet, and dates by the chat’s latest work, but not its files', () => {
    const chat = chatAsideItems('w', 3, ready([user(1, wednesday, ['notes.txt']), output(2, 7, 'Old title'), output(3, 10, 'Pending')]))
    const items = workspaceAsideItems('w', 3, [summary('w', 7, 'Report', monday), summary('w', 9, 'App', tuesday)], chat)
    expect(items.map(({ key, title, at }) => [key, title, at])).toEqual([
      ['10', 'Pending', wednesday],
      ['7', 'Report', wednesday],
      ['9', 'App', tuesday],
    ])
  })

  it('prefers live chat workpiece looks over library presets for kept gadgets still drawing', () => {
    const library = [{ ...summary('w', 7, 'Budget', monday), look: { icon: 'wallet' } }]
    const live = new Map([[7, { icon: 'wallet', generating: true as const }]])
    expect(workspaceAsideItems('w', 3, library, [], live)[0]).toMatchObject({
      kind: 'output',
      output: { workpieceId: 7, look: { icon: 'wallet', generating: true } },
    })
    const custom = { paths: ['M4 4H20V20H4Z'] }
    expect(workspaceAsideItems('w', 3, library, [], new Map([[7, { icon: 'custom', custom }]]))[0]).toMatchObject({
      kind: 'output',
      output: { workpieceId: 7, look: { icon: 'custom', custom } },
    })
  })
})


describe('asideItemFor', () => {
  it('is what the chat has, when it has it', () => {
    const known = chatAsideItems('w', 3, ready([output(1, 7, 'Report')]))
    expect(asideItemFor('w', { kind: 'output', workpieceId: 7 }, 3, known)).toBe(known[0])
  })

  it('is as much as the ref says otherwise', () => {
    expect(asideItemFor('w', { kind: 'output', workpieceId: 7 }, undefined)).toMatchObject({
      key: '7', kind: 'output', output: { workspaceId: 'w', workpieceId: 7, chatId: undefined },
    })
  })

  it('respects a live workpiece whose look was cleared instead of falling back to the creation message', () => {
    const made: OutputItem = { ...output(1, 7, 'Board'), look: { icon: 'kanban' } }
    const cleared = chatAsideItems('w', 3, ready([made], [], new Map([[7, undefined]])))
    expect(cleared[0]).toMatchObject({ kind: 'output', output: { workpieceId: 7, look: undefined } })

    const unread = chatAsideItems('w', 3, ready([made], [], new Map()))
    expect(unread[0]).toMatchObject({ kind: 'output', output: { workpieceId: 7, look: { icon: 'kanban' } } })
  })
})

describe('keptVersion', () => {
  it('shows an output without the changes of the chat it came from', () => {
    const [shown] = chatAsideItems('w', 3, ready([output(1, 7, 'Report')]))
    expect(keptVersion(shown!)).toMatchObject({ key: '7', title: 'Report', output: { workpieceId: 7, chatId: undefined } })
  })

  it('leaves a file fetched through its chat', () => {
    const file = asideItemFor('w', { kind: 'file', fileId: 'f' }, 3)
    expect(keptVersion(file)).toBe(file)
  })
})

describe('drawnWith', () => {
  const SERVICE = { name: 'Google Docs' }

  it('gives what a chat changed its service, and a whole connection with no address its connection’s', () => {
    const edit = { ...action(2, 7), resource: { title: 'Doc 7' } }
    const [item] = drawnWith(chatAsideItems('w', 3, ready([edit]), () => true), [{ id: 7, url: 'https://docs.example.com/saved', service: SERVICE }])
    expect(item).toMatchObject({ connection: { gatekeeperId: 7, url: 'https://docs.example.com/saved', service: SERVICE } })
  })

  it('keeps the address an action gave, and gives one file of a folder none', () => {
    const items = chatAsideItems('w', 3, ready([action(1, 7), action(2, 8, 'doc-1')]), () => true)
    const drawn = drawnWith(items, [{ id: 7, url: 'https://docs.example.com/other' }, { id: 8, url: 'https://drive.example.com/folder' }])
    expect(drawn.find(({ key }) => key.includes('doc-1'))).toMatchObject({ connection: { item: 'doc-1', url: undefined } })
    expect(drawn.find(({ key }) => !key.includes('doc-1'))).toMatchObject({ connection: { url: 'https://docs.example.com/7' } })
    expect(drawnWith(items)).toEqual(items)
  })
})
