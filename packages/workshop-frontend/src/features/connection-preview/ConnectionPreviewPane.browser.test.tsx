/* eslint-disable react/react-in-jsx-scope */

// SPIKE: a connection preview in Chromium. The frame is the real gadget UI frame and its `gadget`
// stub is a connection session reached over Cap'n Web, so this is what shows the two work
// together: jsdom runs neither the sandbox nor the frame's module.

import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { Toasty } from '@cloudflare/kumo'
import { RpcStub, RpcTarget } from 'capnweb'
import type { ActionLogEntry, ActionsSubscriber, GadgetFocus, Overseer, UiBundle } from '@gadgets/workshop-shared/api'
import type { ConnectionPreview } from './connectionPreview'
import { ConnectionPreviewPane } from './ConnectionPreviewPane'
import '../../styles.css'

const CONNECTION_ID = 7

/**
 * What the frame did, as its session heard it: `calls` in order, `starts` each time its code
 * started, and `drawn`, the text it last read out of the stream a part is read as.
 */
type Item = {
  calls: string[], starts: number, drawn?: string, folder?: true, parts?: string[], away?: true,
  /** The chat each session was opened for. */
  chats: (number | undefined)[],
}

/**
 * A connection's preview, of no vendor's: it draws the part of an item it reads through its
 * session, and reads it again on each refresh. A part comes as a stream, as a file or an image
 * does, so its bytes cross the frame's RPC connection. A spot is a part, `?part=<id>`. The frame
 * of a connection that reaches several items is sent to `<path>` or `<path> <spot>`, and opens
 * the item through the folders of its path.
 */
const PREVIEW: UiBundle = { modules: [{ path: 'client.js', code: `
let gadget, host, item, reading, part
let said = 'null'

async function load() {
  const parts = await reading.listParts()
  const shown = parts.find(found => found.id === part) ?? parts[0]
  part = shown.id
  const { content } = await reading.read(part)
  const text = await new Response(content).text()
  document.body.textContent = text
  await reading.drew(text)
  const focus = item === undefined
    ? { anchor: '?part=' + part, label: shown.title }
    : { anchor: item + ' ?part=' + part, label: 'Item › ' + shown.title }
  if (JSON.stringify(focus) === said) return
  said = JSON.stringify(focus)
  host.reportFocus(focus)?.[Symbol.dispose]?.()
}

async function goTo(anchor) {
  const [name, spot] = anchor.startsWith('?') ? [undefined, anchor] : anchor.split(' ')
  if (name !== item) {
    // A frame draws one item: the Workshop gives each its own.
    if (item !== undefined) return false
    const way = name.split('/')
    const id = way.pop()
    try {
      reading = await way.reduce((folder, step) => folder.openFolder(step), gadget).openItem(id)
    } catch (error) {
      // Said in the frame, and not that the spot is gone, which the host would then forget.
      document.body.textContent = 'This item could not be opened: ' + error.message
      return true
    }
    item = name
  }
  reading ??= gadget
  part = spot?.slice('?part='.length)
  await load()
  return true
}

export default {
  async main(session, frameHost) {
    gadget = session
    host = frameHost
    await session.start()
    addEventListener('message', event => {
      if (event.source === parent && event.data?.type === 'refresh' && reading) void load()
    })
    let sent = false
    await host.onNavigate(anchor => {
      sent = true
      return goTo(anchor)
    })
    if (!sent) {
      reading = gadget
      await load()
    }
  },
}
` }] }

const action = (id: number, over: Partial<ActionLogEntry> = {}) => ({
  id,
  gatekeeperId: CONNECTION_ID,
  resourceTitle: 'Paul Pierce',
  resourceUrl: 'https://example.com/items/abc',
  createdAt: new Date(1_700_000_000_000 + id * 60_000),
  state: 'pending',
  type: 'action',
  description: {
    title: 'Edit document', description: `Change ${id}`, implementsRevert: false, autoApprovable: true,
  },
  ...over,
}) as ActionLogEntry

/** The session of one item, counting what the frame calls. */
class ItemSession extends RpcTarget {
  constructor(private item: Item) {
    super()
  }

  start() {
    this.item.starts++
  }

  listParts() {
    this.item.calls.push('listParts')
    return (this.item.parts ?? ['p.0']).map((id, index) => ({ id, title: `Part ${index + 1}` }))
  }

  read(partId: string) {
    this.item.calls.push(`read ${partId}`)
    return { content: new Blob([`The text of ${partId}`]).stream() }
  }

  drew(text: string) {
    this.item.drawn = text
  }

  edit() {
    this.item.calls.push('edit')
  }
}

/** The session of a connection that reaches several items, which opens them. */
class FolderSession extends RpcTarget {
  constructor(private item: Item) {
    super()
  }

  start() {
    this.item.starts++
  }

  openFolder(id: string) {
    this.item.calls.push(`openFolder ${id}`)
    return new FolderSession(this.item)
  }

  openItem(id: string) {
    this.item.calls.push(`openItem ${id}`)
    if (this.item.away) throw new Error('The service is away')
    return new ItemSession(this.item)
  }
}

class ItemConnection extends RpcTarget {
  constructor(private item: Item) {
    super()
  }

  connectToGadget(chatId?: number) {
    this.item.chats.push(chatId)
    return this.item.folder ? new FolderSession(this.item) : new ItemSession(this.item)
  }

  getUiBundle() {
    return PREVIEW
  }
}

/** The Workshop's answer for a connection: its client, once `ready`. */
class Clients extends RpcTarget {
  constructor(private item: Item, private ready?: Promise<void>) {
    super()
  }

  async open() {
    await this.ready
    return new ItemConnection(this.item)
  }
}

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  root?.unmount()
  container?.remove()
})

/**
 * Renders the pane on a connection's one item, or on the `item` of a connection that reaches
 * several. Its frame is sent to `at`, the spot a preview was left at, or else to the item.
 */
const renderPane = (
  pending: ActionLogEntry[], item?: string,
  { at = item, parts, refused, listed, away, closing, opening, chat = null }: {
    at?: string, parts?: string[], refused?: true, listed?: Promise<void>, away?: true, closing?: true, opening?: boolean,
    chat?: { id: number, forked: boolean } | null,
  } = {},
) => {
  const doc: Item = {
    calls: [],
    chats: [],
    starts: 0,
    parts,
    away,
    ...(item === undefined ? {} : { folder: true }),
  }
  const said: (GadgetFocus | null)[] = []
  const resolved: string[] = []
  const created: ConnectionPreview[] = []
  let subscriber: ActionsSubscriber | undefined
  const resolve = (decision: string) => async (id: number) => {
    resolved.push(`${decision} ${id}`)
    if (refused) throw new Error('The document has changed.')
  }
  // Each a new connection to the Workshop, as a reconnect makes one: its client is a promise, as
  // the Workshop's is, which answers once what `hold()` returned is called.
  let held: Promise<void> | undefined
  const hold = () => {
    const { promise, resolve: release } = Promise.withResolvers<void>()
    held = promise
    return release
  }
  const connect = () => ({
    getGatekeeperById: () => new RpcStub(new Clients(doc, held)).open(),
    subscribeToActions: async (target: ActionsSubscriber) => {
      subscriber = target
      return { [Symbol.dispose]: () => {} }
    },
    listActions: async () => {
      await listed
      return { entries: pending }
    },
    approveAction: resolve('approve'),
    rejectAction: resolve('reject'),
  }) as unknown as RpcStub<Overseer>

  container = document.body.appendChild(document.createElement('div'))
  container.style.height = '700px'
  root = createRoot(container)
  // The same Workshop as the pane opens and closes, and a new one on a reconnect.
  let overseer = connect()
  const draw = () => flushSync(() => root!.render(
    <Toasty>
      <ConnectionPreviewPane
        overseer={overseer}
        preview={{ gatekeeperId: CONNECTION_ID, item, title: 'Paul Pierce' }}
        chat={chat}
        restricted={false}
        closing={closing}
        opening={opening}
        focus={{ anchor: at, latestAnchor: () => at, navigation: 0, onFocusChange: focus => said.push(focus) }}
        onCreated={preview => created.push(preview)}
      />
    </Toasty>,
  ))
  draw()
  const reconnect = () => {
    overseer = connect()
    draw()
  }
  const open = () => {
    opening = false
    draw()
  }
  // As the editor closes the pane, whether or not it had finished opening.
  const close = () => {
    opening = false
    closing = true
    draw()
  }
  return { doc, resolved, created, said, reconnect, open, close, hold, emit: (entry: ActionLogEntry) => subscriber!.entry(entry) }
}

// The frame's origin is opaque, so its DOM is out of this page's reach and the session's call log
// is what the test can see of it.

it('reads the item through the connection session and redraws when an action is queued', async () => {
  await page.viewport(1100, 800)
  const { doc, resolved, emit } = renderPane([action(1)])

  const read = ['listParts', 'read p.0']
  await expect.poll(() => doc.calls).toEqual(read)
  // The part's stream crossed the frame's RPC connection whole.
  await expect.poll(() => doc.drawn).toBe('The text of p.0')
  await expect.element(page.getByText('1 change waiting')).toBeVisible()

  // The agent queues another edit, and the log says so: the frame reads again, in place, so the
  // reader keeps where they were in it.
  emit(action(2))
  await expect.poll(() => doc.calls).toEqual([...read, ...read])
  expect(doc.starts).toBe(1)
  // The card describes the oldest, and counts them all.
  await expect.element(page.getByText('2 changes waiting')).toBeVisible()

  // The preview's own reads come back as observations on this connection, and must not redraw it.
  emit(action(3, { type: 'observation' } as Partial<ActionLogEntry>))
  await new Promise(done => setTimeout(done, 600))
  expect(doc.calls).toEqual([...read, ...read])

  // Apply is the Workshop's, outside the frame: approving the newest applies those before it.
  await page.getByRole('button', { name: 'Apply all' }).click()
  await expect.poll(() => resolved).toEqual(['approve 2'])
  expect(doc.calls).not.toContain('edit')
})

it('discards every waiting change, the newest first', async () => {
  await page.viewport(1100, 800)
  const { resolved } = renderPane([action(1), action(2)])

  await page.getByRole('button', { name: 'Discard all' }).click()
  await expect.poll(() => resolved).toEqual(['reject 2', 'reject 1'])
})

it('shows the open chat its own changes, on its branch once it is forked, and no other chat\'s', async () => {
  await page.viewport(1100, 800)
  const { doc, resolved } = renderPane(
    [action(1), action(2, { chatId: 4 }), action(3, { chatId: 5 })], undefined, { chat: { id: 4, forked: true } })

  await expect.poll(() => doc.chats).toEqual([4])
  // What no chat made applies ahead of the chat's own; the other chat's waits for its own accept.
  await expect.element(page.getByText('2 changes waiting')).toBeVisible()
  await page.getByRole('button', { name: 'Apply all' }).click()
  await expect.poll(() => resolved).toEqual(['approve 2'])
})

it('applies the chat\'s newest change though one no chat made is newer, which that approval would leave out', async () => {
  await page.viewport(1100, 800)
  const { resolved, emit } = renderPane(
    [action(1, { chatId: 4 }), action(2)], undefined, { chat: { id: 4, forked: true } })

  await expect.element(page.getByText('2 changes waiting')).toBeVisible()
  await page.getByRole('button', { name: 'Apply all' }).click()
  await expect.poll(() => resolved).toEqual(['approve 1'])

  // A connection that applies in the order they were made leaves the newer one, which is still
  // offered though the chat has no change left there.
  emit(action(1, { chatId: 4, state: 'approved' }))
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect.poll(() => resolved).toEqual(['approve 1', 'approve 2'])
})

it('reads outside any chat beside a chat that is not forked', async () => {
  const { doc } = renderPane([], undefined, { chat: { id: 4, forked: false } })
  await expect.poll(() => doc.chats).toEqual([undefined])
})

it('leaves a resource yet to be saved to its chat until the chat has accepted it', async () => {
  await page.viewport(1100, 800)
  renderPane([action(1, { creation: true, chatId: 4 })], undefined, { chat: { id: 4, forked: true } })

  await expect.element(page.getByText('Accept in the chat')).toBeVisible()
  expect(page.getByRole('button', { name: 'Apply' }).elements()).toEqual([])
})

it('reads again after an Apply the connection refuses, which may have left the change stale', async () => {
  await page.viewport(1100, 800)
  const { doc } = renderPane([action(1)], undefined, { refused: true })
  await expect.poll(() => doc.calls).toContain('read p.0')
  const reads = doc.calls.length

  await page.getByRole('button', { name: 'Apply' }).click()
  await expect.poll(() => doc.calls.slice(reads)).toEqual(['listParts', 'read p.0'])
  // In place, so the reader keeps where they were.
  expect(doc.starts).toBe(1)
})

it('holds Apply and Discard until every waiting change is listed, since they take them all', async () => {
  await page.viewport(1100, 800)
  let list!: () => void
  const { emit } = renderPane([action(1)], undefined, { listed: new Promise(done => { list = done }) })

  // A change queued as the pane opens arrives before the older ones are listed.
  await vi.waitFor(() => emit(action(2)))
  await expect.element(page.getByText('1 change waiting')).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Apply' })).toBeDisabled()
  await expect.element(page.getByRole('button', { name: 'Discard' })).toBeDisabled()

  list()
  await expect.element(page.getByText('2 changes waiting')).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Apply all' })).toBeEnabled()
})

it('names the waiting action in two lines, and shows everything it sends, which the frame may not draw, when asked', async () => {
  await page.viewport(1100, 800)
  renderPane([action(1, {
    description: {
      title: 'Comment on a document', description: 'Add a comment.', implementsRevert: false, autoApprovable: true,
      fields: [{ label: 'Comment', kind: 'text', value: 'Please cut this paragraph' }],
    },
  } as Partial<ActionLogEntry>)])

  const card = page.getByRole('region', { name: 'Changes waiting' })
  await expect.element(card.getByText('Add a comment.')).toBeVisible()
  expect(card.getByText('Please cut this paragraph').query()).toBeNull()
  // Its gatekeeper did not mark the description complete, which the approver is told either way.
  await expect.element(card.getByRole('note')).toBeVisible()

  await card.getByRole('button', { name: 'More detail' }).click()
  await expect.element(card.getByText('Please cut this paragraph')).toBeVisible()
  await card.getByRole('button', { name: 'Less detail' }).click()
  expect(card.getByText('Please cut this paragraph').query()).toBeNull()
})

it('gives a short value a line beside its label, a longer one a block, and draws the names in its prose as values', async () => {
  await page.viewport(1100, 800)
  renderPane([action(1, {
    description: {
      title: 'Change part 2', description: 'In part 2, edit the text of box `i0`.',
      implementsRevert: false, autoApprovable: true, descriptionIsComplete: true,
      fields: [
        { label: 'Find', kind: 'inline', value: '75%' },
        { label: 'Replace with', kind: 'inline', value: '80%' },
        { label: 'Notes', kind: 'text', value: 'One\nTwo' },
      ],
    },
  } as Partial<ActionLogEntry>)])

  const card = page.getByRole('region', { name: 'Changes waiting' })
  await card.getByRole('button', { name: 'More detail' }).click()
  const box = (text: string) => card.getByText(text, { exact: true }).element().getBoundingClientRect()
  // The label and its value share a line, and the next pair is on the line below.
  expect(Math.abs(box('Find').top - box('75%').top)).toBeLessThanOrEqual(4)
  expect(box('75%').left).toBeGreaterThan(box('Find').right)
  expect(box('Replace with').top).toBeGreaterThan(box('Find').bottom - 1)
  // A value of several lines keeps the block every other surface gives it, under its label.
  expect(card.getByText('One\nTwo').element().tagName).toBe('PRE')
  expect(card.getByText('i0', { exact: true }).element().tagName).toBe('CODE')
})

it('keeps the card small over the foot of the item, and within the pane however much the waiting action sends', async () => {
  await page.viewport(1100, 800)
  renderPane([action(1, {
    description: {
      title: 'Append to a document', description: 'Add text.', implementsRevert: false, autoApprovable: true,
      fields: [{ label: 'Text', kind: 'text', value: Array.from({ length: 80 }, (_, line) => `Line ${line}`).join('\n') }],
    },
  } as Partial<ActionLogEntry>)])

  await expect.element(page.getByRole('button', { name: 'Apply' })).toBeVisible()
  const card = () => container!.querySelector('section')!.getBoundingClientRect()
  const frame = () => container!.querySelector('iframe')!.getBoundingClientRect()
  expect(card().height).toBeLessThanOrEqual(170)
  await page.getByRole('button', { name: 'More detail' }).click()
  await expect.element(page.getByRole('button', { name: 'Less detail' })).toBeVisible()
  // Opened, it scrolls inside half the pane, and its buttons stay in view.
  expect(card().height).toBeLessThanOrEqual(frame().height / 2 + 1)
  expect(card().bottom).toBeLessThanOrEqual(frame().bottom)
  expect(page.getByRole('button', { name: 'Apply' }).element().getBoundingClientRect().bottom).toBeLessThanOrEqual(card().bottom)
})

it('opens anew on the resource a creation made, whose approval ends the session it was reading through', async () => {
  const { created, emit } = renderPane([])

  emit(action(2, { creation: true, state: 'pending' }))
  expect(created).toEqual([])

  emit(action(2, { creation: true, state: 'approved', resourceTitle: 'Made' }))
  expect(created).toEqual([{ gatekeeperId: CONNECTION_ID, title: 'Made', iconUrl: undefined }])
})

it('draws the item of a connection its frame is sent to, and applies the connection\'s changes together', async () => {
  await page.viewport(1100, 800)
  const on = (id: string, n: number) => ({
    description: {
      title: 'Edit document', description: `Change ${n}`, implementsRevert: false, autoApprovable: true,
      location: { anchor: id, label: id },
    },
  } as Partial<ActionLogEntry>)
  const { doc, resolved, emit } = renderPane(
    [action(1, on('other', 1)), action(2, on('nested/file', 2))], 'nested/file')

  // The frame holds the connection's session, and its code opens the item it is sent to as a
  // gadget would: through the folder the item's name gives.
  await expect.poll(() => doc.calls).toContain('read p.0')
  expect(doc.calls.slice(0, 2)).toEqual(['openFolder nested', 'openItem file'])
  // The card describes this item's change, and counts the other's: the connection applies both.
  await expect.element(page.getByText('2 changes waiting on this connection')).toBeVisible()
  await expect.element(page.getByText('Change 2')).toBeVisible()

  // A change to another item of the connection is not this pane's to redraw for.
  const reads = doc.calls.length
  emit(action(3, on('other', 3)))
  await new Promise(done => setTimeout(done, 600))
  expect(doc.calls).toHaveLength(reads)
  await page.getByRole('button', { name: 'Apply all' }).click()
  await expect.poll(() => resolved).toEqual(['approve 3'])
})

it('reads an item again once a change to its connection is approved, which may have moved it out of reach', async () => {
  await page.viewport(1100, 800)
  const { doc, emit } = renderPane([], 'file')
  await expect.poll(() => doc.calls).toContain('read p.0')
  const reads = doc.calls.length

  // A move names no item. Queued, it has changed nothing yet.
  emit(action(1, { state: 'pending' }))
  await new Promise(done => setTimeout(done, 600))
  expect(doc.calls).toHaveLength(reads)

  emit(action(1, { state: 'approved' }))
  await expect.poll(() => doc.calls.length).toBeGreaterThan(reads)
})

it('starts an item\'s frame again on a new connection to the Workshop, which the session of its item does not outlive', async () => {
  const { doc, reconnect } = renderPane([], 'file')
  const opens = () => doc.calls.filter(call => call === 'openItem file')
  await expect.poll(() => doc.calls).toContain('read p.0')
  expect(opens()).toHaveLength(1)

  reconnect()
  await expect.poll(opens).toHaveLength(2)
})

it('keeps an item\'s frame until the client of the new connection answers, however long the Workshop was away', async () => {
  const { doc, reconnect, hold } = renderPane([], 'file')
  const opens = () => doc.calls.filter(call => call === 'openItem file')
  const frame = () => container!.querySelector('iframe')
  await expect.poll(() => doc.calls).toContain('read p.0')
  const drawn = frame()

  // Nothing is loaded against a client still on its way: a load has only so long to answer.
  const answer = hold()
  reconnect()
  await new Promise(resolve => setTimeout(resolve, 300))
  expect([frame(), opens().length]).toEqual([drawn, 1])

  answer()
  await expect.poll(opens).toHaveLength(2)
  expect(frame()).not.toBe(drawn)
})

it('sends the frame to the spot its preview was left at, and hears from it where the reader is', async () => {
  const { said } = renderPane([], undefined, { at: '?part=p.1', parts: ['p.0', 'p.1'] })

  // Sent nowhere it would open on the first part.
  await expect.poll(() => said).toEqual([{ anchor: '?part=p.1', label: 'Part 2' }])
})

it('passes on nothing its frame reports while the pane closes', async () => {
  const { doc, said, close } = renderPane([], undefined, { at: '?part=p.1', parts: ['p.0', 'p.1'] })
  close()

  // The frame started as the pane opened draws, and tells where it is, as the pane narrows it to nothing.
  await expect.poll(() => doc.calls).toContain('read p.1')
  await new Promise(done => setTimeout(done, 500))
  expect(said).toEqual([])
})

it('starts no frame for a pane closed before it had opened', async () => {
  const { doc, said, close } = renderPane([], undefined, { at: '?part=p.1', parts: ['p.0', 'p.1'], opening: true })
  close()

  await new Promise(done => setTimeout(done, 500))
  expect([container!.querySelector('iframe'), doc.calls, said]).toEqual([null, [], []])
})

it('starts its frame once the pane has opened, and not as it widens', async () => {
  const { doc, said, open } = renderPane([], undefined, { at: '?part=p.1', parts: ['p.0', 'p.1'], opening: true })

  // Drawn narrow, the frame would rest on a spot of that width's, and tell of it.
  await new Promise(done => setTimeout(done, 500))
  expect(doc.calls).not.toContain('read p.1')

  open()
  await expect.poll(() => said).toEqual([{ anchor: '?part=p.1', label: 'Part 2' }])
})

it('hears of a spot in an item by the item\'s name, which sends the frame back to both', async () => {
  const { doc, said } = renderPane([], 'file', { at: 'file ?part=p.1', parts: ['p.0', 'p.1'] })

  // Nothing of the item alone first: its host would keep that in place of the spot it is sent to.
  await expect.poll(() => said).toEqual([{ anchor: 'file ?part=p.1', label: 'Item › Part 2' }])
  expect(doc.calls[0]).toBe('openItem file')
})

it('keeps the spot in an item that could not be opened this time', async () => {
  const { doc, said } = renderPane([], 'file', { at: 'file ?part=p.1', parts: ['p.0', 'p.1'], away: true })

  await expect.poll(() => doc.calls).toEqual(['openItem file'])
  // The frame says the item could not be loaded, and not that the spot is gone, which its host
  // would then forget.
  await new Promise(done => setTimeout(done, 500))
  expect(said).toEqual([])
})
