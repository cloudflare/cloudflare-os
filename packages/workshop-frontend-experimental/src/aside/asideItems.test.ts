import { describe, expect, it } from 'vitest'
import type { ChatSnapshot } from '@/chat/ChatSession'
import type { ActionItem, ChatItem, OutputItem, UserItem } from '@/chat/chatItems'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { actedThrough, asideItemFor, carriedOpen, chatAsideItems, connectionsSeen, distinctConnections, formatAsideRef, itemPageId, keptVersion, parseAsideRef, parseItemPageId, spotFor, validateAsideParam, validateSpotParam, withConnections, workspaceAsideItems } from './asideItems'

const output = (id: number, workpieceId: number, title: string): OutputItem => ({
  kind: 'output', id, key: `output:${id}`, workpieceId, title, type: 'gadget', draft: false,
})
const user = (id: number, sentAt?: Date, files: string[] = []): UserItem => ({
  kind: 'user', id, key: `user:${id}`, text: '', parts: [], sentAt,
  attachments: files.map((name) => ({ id: name, name, mimeType: 'text/plain', size: 1 })),
})
const action = (id: number, gatekeeperId: number, location?: string): ActionItem => ({
  kind: 'action', id, key: `action:${id}`, actionId: id, title: `Action ${id}`, description: '', fields: [], state: 'pending', incomplete: false,
  waitsForKeep: true, needsApproval: false, goesAhead: false, inline: false, gatekeeperId, resource: { title: `Doc ${gatekeeperId}`, url: `https://docs.example.com/${gatekeeperId}` },
  location: location === undefined ? undefined : { anchor: location, label: `File ${location}` },
})
const ready = (items: ChatItem[], pinned: Array<OutputItem | ActionItem> = []): ChatSnapshot => ({
  status: 'ready', title: undefined, notificationsRequireParticipation: false, agent: undefined, usage: {}, items, pinned, activity: undefined, work: [], agentActive: false, waiting: [],
  sendError: undefined, keep: undefined, actionError: undefined, hasEarlier: false, loadingEarlier: false, historyError: undefined, mode: 'review',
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

  it('lists each that draws what it reaches, whether or not the chat changed it, after what has a time', () => {
    const items = withConnections('ws', chatAsideItems('ws', 3, ready([user(0, new Date(1)), output(1, 9, 'Report')])), [DOC, { id: 8, title: '' }])
    expect(items.map(({ key, title }) => [key, title])).toEqual([['9', 'Report'], ['connection-7', 'Decisions'], ['connection-8', 'Connection']])
    expect(items[1]).toMatchObject({ connection: { workspaceId: 'ws', gatekeeperId: 7, url: DOC.url, service: DOC.service, chatId: undefined } })
    expect(items[1].at).toBeUndefined()
    expect(workspaceAsideItems('ws', 3, [], items).map(({ key }) => key)).toEqual(['9', 'connection-7', 'connection-8'])
  })

  it('leaves one the chat changed as the chat has it, and still lists it as a whole beside an item of it', () => {
    const chat = chatAsideItems('ws', 3, ready([user(0, new Date(1)), action(1, 7), action(2, 8, 'doc-1')]), () => true)
    const items = withConnections('ws', chat, [DOC, { id: 8, title: 'Folder' }], 3)
    expect(items.map(({ key, title, at }) => [key, title, at])).toEqual([
      ['connection-8:doc-1', 'File doc-1', new Date(1)],
      ['connection-7', 'Doc 7', new Date(1)],
      ['connection-8', 'Folder', undefined],
    ])
    // On the chat's branch, where it has one.
    expect(items[2]).toMatchObject({ connection: { chatId: 3 } })
  })

  it('lists what several connections reach once: as the chat last changed it, or by the first made', () => {
    // Sent in three chats, a connection in each, and changed in this one through the last.
    const again = [DOC, { ...DOC, id: 11 }, { ...DOC, id: 12 }, { id: 13, title: 'No address' }, { id: 14, title: 'No address' }]
    expect(distinctConnections(again).map(({ id }) => id)).toEqual([7, 13, 14])
    expect(withConnections('ws', [], again).map(({ key }) => key)).toEqual(['connection-7', 'connection-13', 'connection-14'])
    const changed: ActionItem = { ...action(1, 12), resource: { title: 'Decisions', url: DOC.url } }
    const chat = chatAsideItems('ws', 3, ready([changed, { ...changed, id: 2, key: 'action:2', gatekeeperId: 11 }]), () => true)
    expect(withConnections('ws', chat, distinctConnections(again)).map(({ key }) => key)).toEqual(['connection-11', 'connection-13', 'connection-14'])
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
