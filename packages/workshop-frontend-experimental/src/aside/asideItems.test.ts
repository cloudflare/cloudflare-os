import { describe, expect, it } from 'vitest'
import type { ChatSnapshot } from '@/chat/ChatSession'
import type { ActionItem, AssistantItem, ChatItem, OutputItem, PreviewItem, UserItem } from '@/chat/chatItems'
import { MAX_FOCUS_LABEL_LENGTH, type OutputSummary } from '@gadgets/workshop-shared/api'
import { asideItemFor, carriedOpen, chatAsideItems, chatConnectionItems, connectionFocusOf, connectionItems, formatAsideRef, gatekeepersSeen, itemFocusOf, itemPageId, keptVersion, parseAsideRef, parseItemPageId, spotFor, validateAsideParam, validateSpotParam, withChatConnections, workspaceAsideItems } from './asideItems'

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
})
const ready = (items: ChatItem[], pinned: Array<OutputItem | ActionItem | PreviewItem> = []): Extract<ChatSnapshot, { status: 'ready' }> => ({
  status: 'ready', title: undefined, notificationsRequireParticipation: false, agent: undefined, usage: {}, items, pinned, activity: undefined, work: [], agentActive: false, waiting: [],
  sendError: undefined, keep: undefined, actionError: undefined, hasEarlier: false, loadingEarlier: false, historyError: undefined, mode: 'review', gatekeepersSeen: '',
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

  it('lists what a turn read through a connection that draws it, as its card offers it, and the item a change names under its folder’s title', () => {
    const read: PreviewItem = { kind: 'preview', id: 2, key: 'preview:1:9', gatekeeperId: 9, title: 'Roadmap', url: 'https://docs.example.com/9', hasPending: false }
    const items = chatAsideItems('ws', 3, ready([user(1, new Date(1)), read, action(3, 8, 'doc-1')]))
    expect(items.find(({ key }) => key === 'connection-9')).toMatchObject({ title: 'Roadmap', at: new Date(1), connection: { gatekeeperId: 9, url: 'https://docs.example.com/9' } })
    expect(items.find(({ key }) => key === 'connection-8:doc-1')).toMatchObject({ connection: { connectionTitle: 'Doc 8', waiting: true } })
  })

  it('has no page of its own, and is what the ref says where the chat does not have it', () => {
    expect(asideItemFor('ws', { kind: 'connection', gatekeeperId: 7, item: 'doc' }, 3)).toEqual({ key: 'connection-7:doc', title: 'Connection', kind: 'connection', connection: { workspaceId: 'ws', gatekeeperId: 7, item: 'doc' } })
    expect(carriedOpen('connection-7')).toBeUndefined()
  })
})

// A reply whose making read connection `gatekeeperId`.
const read = (id: number, gatekeeperId: number) => ({ kind: 'assistant', id, key: `assistant:${id}`, text: '', parts: [], trace: [{ type: 'observation', key: `observation:${id}`, label: 'Read', description: '', fields: [], gatekeeperId }] }) as unknown as AssistantItem

// A connection the agent asked for, as its row has it.
const asked = (id: number, state: 'pending' | 'connected'): ChatItem => ({ kind: 'connection', id, key: `connection:${id}`, requestId: String(id), vendorId: 'google', vendorName: 'Google', reason: '', state })

describe('a chat’s connections beside it', () => {
  const DOC = { id: 7, title: 'Decisions', url: 'https://docs.example.com/7', service: { name: 'Google Docs' }, hasGadgetUi: true, items: [] }
  const FOLDER = { id: 8, title: 'Team folder', service: { name: 'Google Drive' }, hasGadgetUi: false, items: [{ anchor: 'doc-1', label: 'Q3 plan' }, { anchor: 'doc-2', label: '' }] }
  const SLACK = { id: 9, title: 'Slack', hasGadgetUi: false, items: [] }

  it('lists every connection that draws its whole and every item the chat changed, whether or not a change waits on it, and nothing of one that draws nothing', () => {
    const items = chatConnectionItems('ws', [DOC, FOLDER, SLACK], 3)
    expect(items.map(({ key, title }) => [key, title])).toEqual([
      ['connection-7', 'Decisions'],
      ['connection-8:doc-1', 'Q3 plan'],
      ['connection-8:doc-2', 'Team folder'],
    ])
    expect(items[0]).toMatchObject({ connection: { workspaceId: 'ws', gatekeeperId: 7, url: DOC.url, service: DOC.service, chatId: 3 } })
    expect(items[1]).toMatchObject({ connection: { gatekeeperId: 8, item: 'doc-1', connectionTitle: 'Team folder', service: FOLDER.service, chatId: 3 } })
    expect(items[1].kind === 'connection' && items[1].connection.url).toBeUndefined()
  })

  it('takes when and whether a change waits from the chat’s rows, the service from the listing, and keeps what the loaded rows do not show', () => {
    const kept: ActionItem = { ...action(2, 7), state: 'approved', waitsForKeep: false }
    const chat = chatAsideItems('ws', 3, ready([user(0, new Date(5), ['notes.txt']), output(1, 9, 'Report'), kept], [action(3, 8, 'doc-1')]), (id, named) => named || id === 7)
    const merged = withChatConnections(chat, chatConnectionItems('ws', [DOC, FOLDER], undefined))
    expect(merged.map(({ key }) => key).toSorted()).toEqual(['9', 'connection-7', 'connection-8:doc-1', 'connection-8:doc-2', 'file-notes.txt'])
    expect(merged.find(({ key }) => key === 'connection-8:doc-1')).toMatchObject({ at: new Date(5), connection: { waiting: true, service: FOLDER.service } })
    const doc = merged.find(({ key }) => key === 'connection-7')
    expect(doc).toMatchObject({ at: new Date(5), connection: { url: 'https://docs.example.com/7', service: DOC.service } })
    expect(doc?.kind === 'connection' && doc.connection.waiting).toBeUndefined()
    // Changed further back than is loaded: listed all the same, with no time, after what has one.
    const listed = workspaceAsideItems('ws', 3, [], merged)
    expect(listed.at(-1)?.key).toBe('connection-8:doc-2')
    expect(listed.at(-1)?.at).toBeUndefined()
  })

  it('describes each the chat can see as a whole, on the chat’s branch where it has one, to be shown from a message’s pill', () => {
    const items = connectionItems('ws', [DOC, { id: 8, title: '' }], 3)
    expect(items.map(({ key, title }) => [key, title])).toEqual([['connection-7', 'Decisions'], ['connection-8', 'Connection']])
    expect(asideItemFor('ws', { kind: 'connection', gatekeeperId: 7 }, 3, items)).toBe(items[0])
  })

  it('counts the signs that the chat can see another connection, or that what one draws changed', () => {
    const sent: UserItem = { ...user(0), parts: [{ type: 'capsule', title: 'Decisions' }, { type: 'text', text: ' add a line' }] }
    const replied = { kind: 'assistant', id: 4, key: 'assistant:4', text: 'Done', parts: [], trace: [{ type: 'observation', key: 'observation:3', label: 'Read', description: '', fields: [] }] } as unknown as AssistantItem
    const before = gatekeepersSeen(ready([sent, asked(1, 'pending')]))
    expect(gatekeepersSeen(ready([sent, asked(1, 'connected')]))).not.toBe(before)
    expect(gatekeepersSeen(ready([sent, asked(1, 'connected'), replied], [action(5, 7)]))).not.toBe(gatekeepersSeen(ready([sent, asked(1, 'connected')])))
  })

  it('changes when a creation is decided in place, as one denied deletes its connection, or a message is sent focused on one', () => {
    const pending: ActionItem = { ...action(5, 7), creation: { gatekeeperId: 7 } }
    const denied: ActionItem = { ...pending, state: 'denied' }
    expect(gatekeepersSeen(ready([], [denied]))).not.toBe(gatekeepersSeen(ready([], [pending])))
    const focused: UserItem = { ...user(0, new Date(1)), focus: { gadgetId: 61, title: 'Decisions' } }
    expect(gatekeepersSeen(ready([focused]))).not.toBe(gatekeepersSeen(ready([user(0, new Date(1))])))
  })

  it('counts a steer’s focus once it is in the chat’s log, which the listing reads, and not while it waits for the agent', () => {
    const sent = user(0, new Date(1))
    const queued: UserItem = { ...user(0), key: 'steer:0:0', focus: { gadgetId: 61, title: 'Decisions' }, unread: true }
    expect(gatekeepersSeen(ready([sent, queued]))).toBe(gatekeepersSeen(ready([sent])))
    expect(gatekeepersSeen(ready([sent, { ...queued, unread: undefined, sentAt: new Date(2) }]))).not.toBe(gatekeepersSeen(ready([sent, queued])))
  })

  it('stays the same as the chat works on what is listed already, and changes for an item no action named before', () => {
    const once = gatekeepersSeen(ready([read(1, 7)], [action(5, 7, 'doc-1')]))
    expect(gatekeepersSeen(ready([read(1, 7), read(2, 7)], [action(5, 7, 'doc-1'), { ...action(6, 7, 'doc-1'), state: 'approved' }]))).toBe(once)
    expect(gatekeepersSeen(ready([read(1, 7)], [action(5, 7, 'doc-1'), action(6, 7, 'doc-2')]))).not.toBe(once)
    expect(gatekeepersSeen(ready([read(1, 7), read(2, 8)], [action(5, 7, 'doc-1')]))).not.toBe(once)
    // A read under way, before any reply, is a sign too, and the same one once its reply has it.
    const base = ready([], [action(5, 7, 'doc-1')])
    const working = { ...base, work: read(9, 8).trace }
    expect(gatekeepersSeen(working)).not.toBe(gatekeepersSeen(base))
    expect(gatekeepersSeen(ready([read(9, 8)], [action(5, 7, 'doc-1')]))).toBe(gatekeepersSeen(working))
    // A change denied, as removing its connection denies what waited on it.
    expect(gatekeepersSeen(ready([], [{ ...action(5, 7, 'doc-1'), state: 'denied' }]))).not.toBe(gatekeepersSeen(base))
  })

  it('leaves out what no change waits on of a connection the listing no longer has, as one deleted, once it is listed', () => {
    const changed: ActionItem = { ...action(2, 8, 'doc-1'), state: 'approved', waitsForKeep: false }
    const chat = chatAsideItems('ws', 3, ready([changed], [action(3, 9, 'doc-5')]))
    expect(withChatConnections(chat, [], undefined).map(({ key }) => key).toSorted()).toEqual(['connection-8:doc-1', 'connection-9:doc-5'])
    expect(withChatConnections(chat, [], new Set([9])).map(({ key }) => key)).toEqual(['connection-9:doc-5'])
    expect(withChatConnections(chat, [], new Set()).map(({ key }) => key)).toEqual(['connection-9:doc-5'])
  })

  it('shows an item no listing names as its connection is shown, on the chat’s branch, through its service', () => {
    const known = connectionItems('ws', [{ ...DOC, id: 62, title: 'Plans' }], 3)
    const file = asideItemFor('ws', { kind: 'connection', gatekeeperId: 62, item: 'doc-9' }, 3, known)
    expect(file).toMatchObject({ key: 'connection-62:doc-9', kind: 'connection', connection: { gatekeeperId: 62, item: 'doc-9', chatId: 3, connectionTitle: 'Plans' } })
    // One known not at all is read outside any chat.
    expect(asideItemFor('ws', { kind: 'connection', gatekeeperId: 63, item: 'doc-1' }, 3, known)).toEqual({
      key: 'connection-63:doc-1', title: 'Connection', kind: 'connection', connection: { workspaceId: 'ws', gatekeeperId: 63, item: 'doc-1' },
    })
  })

  it('offers a connection drawn to a message only once its code says it is there, an item of one at the item', () => {
    const file = { workspaceId: 'ws', gatekeeperId: 62, item: 'doc-1', connectionTitle: 'Team folder' }
    expect(connectionFocusOf(file, 'Q3 plan', false, 3)).toEqual({ workspaceId: 'ws', gadgetId: 62, title: undefined, chatId: 3, spot: { anchor: 'doc-1', label: 'Q3 plan' }, picks: true })
    expect(connectionFocusOf(file, 'Q3 plan', true, 3).title).toBe('Team folder')
    expect(connectionFocusOf({ workspaceId: 'ws', gatekeeperId: 61 }, 'Connection', true, 3)).toEqual({ workspaceId: 'ws', gadgetId: 61, title: 'Connection', chatId: 3, spot: undefined, picks: true })
  })

  it('offers a connection only beside a chat, which a new chat or the item’s own page is not', () => {
    const file = { workspaceId: 'ws', gatekeeperId: 62, item: 'doc-1', connectionTitle: 'Team folder' }
    // Untitled, it is offered to no composer (`PaneFocus`), not to every chat of the workspace.
    expect(connectionFocusOf(file, 'Q3 plan', true, undefined)).toEqual({ workspaceId: 'ws', gadgetId: 62, title: undefined, chatId: undefined, spot: { anchor: 'doc-1', label: 'Q3 plan' }, picks: true })
  })

  it('names one item of a connection at its own anchor, on one line, cut to what a focus holds', () => {
    expect(itemFocusOf({ item: undefined }, 'Plans')).toBeUndefined()
    expect(itemFocusOf({ item: 'doc-1' }, 'Q3\nplan\u202e')).toEqual({ anchor: 'doc-1', label: 'Q3 plan' })
    const long = itemFocusOf({ item: 'doc-1' }, 'x'.repeat(MAX_FOCUS_LABEL_LENGTH + 5))!
    expect(long.label).toHaveLength(MAX_FOCUS_LABEL_LENGTH)
    expect(long.label.endsWith('…')).toBe(true)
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
