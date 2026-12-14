/* eslint-disable react/react-in-jsx-scope */
// What a connection draws, in Chromium: offered by a card in the conversation rather than opened by
// itself, and drawn by its service's code in a real frame with no origin, which connects over a
// port and says where the reader is in it, as jsdom cannot run.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RpcStub, RpcTarget } from 'capnweb'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import { GadgetFrame } from '@/blocks/GadgetFrame'
import { ChatPane } from '@/chat/ChatPane'
import { ChatSessionsProvider } from '@/chat/ChatSessionsProvider'
import { createMockApi, MOCK_WORKSPACE_ID } from '@/chat/mock/mockApi'
import { SCENARIOS } from '@/chat/mock/scenarios'
import { OutputsFeedProvider } from '@/library/OutputsFeedProvider'
import { ApiContext } from '@/rpc/ApiContext'
import { ConnectionNotice } from '@/rpc/ConnectionNotice'
import { ConnectionNoticeContext } from '@/rpc/ConnectionNoticeContext'
import { PublicApiContext } from '@/rpc/PublicApiContext'
import { WorkspacesProvider } from '@/workspaces/WorkspacesProvider'
import { connectionFocusOf, type AsideConnection } from './asideItems'
import { ConnectionPreview, type PreviewGatekeeper, type PreviewOverseer } from './ConnectionPreview'
import { paneFocus } from './PaneFocus'
import { useChatLibrary } from './useChatLibrary'
import { useConnectionPreview } from './useConnectionPreview'
import { useGadgetFocus } from './useGadgetFocus'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
  paneFocus.show(undefined)
  paneFocus.spend(paneFocus.latest())
})

// The whole page is drawn over a backend that answers in its own time, so it is given longer than a block is.
const SOON = { timeout: 10_000 }
const NOTHING = () => {}

// The pane, as far as what a connection draws goes: as `AsidePane` has it.
const Pane = ({ connection, title }: { connection: AsideConnection; title: string }) => {
  const frame = useRef<HTMLIFrameElement>(null)
  const { preview, ui } = useConnectionPreview(connection, { onEscape: NOTHING, onPointerAt: NOTHING })
  useEffect(() => preview?.showIn(() => frame.current?.contentWindow), [preview])
  useGadgetFocus({
    connection: preview,
    gadget: connectionFocusOf(connection, title, ui.status === 'ready', 0),
    focusKey: connection.item,
    defaultAnchor: connection.item,
    frame,
    narrow: false,
  })
  return ui.status === 'ready' ? <GadgetFrame key={ui.load} ref={frame} page={ui.page} title={title} /> : <output>{ui.status}</output>
}

// The library's picker beside the chat, as its items.
const Library = ({ onSelect }: { onSelect: (key: string) => void }) => {
  const { items } = useChatLibrary({ workspaceId: MOCK_WORKSPACE_ID, chatId: 0 })
  return <ul aria-label="Library">{items.map((item) => <li key={item.key}><button type="button" onClick={() => onSelect(item.key)}>{item.key}</button></li>)}</ul>
}

const renderChat = () => {
  const { session, publicApi, overseer } = createMockApi(SCENARIOS.find(({ id }) => id === 'doc-edit')!)
  // Each session the page's frame was connected to, by the connection it reads.
  const connected: number[] = []
  const open = overseer.open.bind(overseer)
  overseer.open = (() => new Proxy(open(), {
    get: (target, name) => name === 'getGatekeeperById'
      ? (id: number) => {
          // Given by the handle, which stands in for a stub, not by the workspace itself.
          const gatekeeper = (target as unknown as PreviewOverseer).getGatekeeperById(id)
          return { ...gatekeeper, connectToGadget: (chatId?: number) => (connected.push(id), gatekeeper.connectToGadget(chatId)) }
        }
      : Reflect.get(target, name),
  })) as typeof overseer.open
  const opened: string[] = []
  const Page = () => {
    const [shown, setShown] = useState<{ gatekeeperId: number; item?: string }>()
    return (
      <div className="flex h-dvh">
        <ChatPane
          workspaceId={MOCK_WORKSPACE_ID}
          chatId={0}
          onOpenWorkspace={NOTHING}
          onDeleted={NOTHING}
          onOpenOutput={(output) => opened.push(String(output.workpieceId))}
          onOpenConnection={(connection) => {
            opened.push(`connection-${connection.gatekeeperId}`)
            setShown(connection)
          }}
        />
        <Library onSelect={(key) => opened.push(`picked ${key}`)} />
        {shown && <Pane connection={{ workspaceId: MOCK_WORKSPACE_ID, ...shown }} title="Platform decisions" />}
      </div>
    )
  }
  root.render(
    <ConnectionNoticeContext value={new ConnectionNotice()}>
      <ApiContext value={session}>
        <WorkspacesProvider>
          <ChatSessionsProvider>
            <OutputsFeedProvider>
              <PublicApiContext value={publicApi}>
                <Page />
              </PublicApiContext>
            </OutputsFeedProvider>
          </ChatSessionsProvider>
        </WorkspacesProvider>
      </ApiContext>
    </ConnectionNoticeContext>,
  )
  overseer.player.play()
  return { connected, opened }
}

const card = () => [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('Pending changes'))
const frame = () => container.querySelector('iframe')

it('offers a document the chat changes as a card and in the library, opening it only when the card is clicked, drawn live over a port', async () => {
  const { connected, opened } = renderChat()
  await expect.poll(card, SOON).toBeDefined()
  expect(card()?.textContent).toContain('Platform decisions')
  // The library beside the chat lists it with what the workspace made.
  await expect.poll(() => [...container.querySelectorAll('[aria-label="Library"] button')].map(({ textContent }) => textContent), SOON).toContain('connection-61')
  // Nothing opened by itself, however long it was given.
  await new Promise((resolve) => setTimeout(resolve, 800))
  expect(opened).toEqual([])
  expect(frame()).toBeNull()
  await userEvent.click(card()!)
  expect(opened).toEqual(['connection-61'])
  await expect.poll(frame, SOON).not.toBeNull()
  // The page asked for its port, and was connected to the document through it.
  await expect.poll(() => connected, SOON).toEqual([61])
})

// A folder's preview that draws each file at the anchor it is sent to, and says where the reader
// is: the file, and a paragraph of it once the reader goes there, which the test stands in for
// through its session.
const FOLDER_UI = String.raw`
export default {
  async main(gadget, host) {
    await host.onNavigate((anchor) => {
      gadget.sent(anchor)
      document.body.textContent = anchor
      host.reportFocus({ anchor, label: 'At ' + anchor })
      return true
    })
    for (;;) {
      const anchor = await gadget.nextMove()
      host.reportFocus({ anchor, label: 'At ' + anchor })
    }
  },
}
`

let sent: string[]
let waiting: Array<(anchor: string) => void>
let disposed: string[]

class Session extends RpcTarget {
  sent(anchor: string) {
    sent.push(anchor)
  }

  nextMove() {
    return new Promise<string>((resolve) => waiting.push(resolve))
  }
}

// The folder's connection as a workspace's stub has it: what connecting to it gives is a stub
// before it is reached, as the page's connection hands its page.
class Folder extends RpcTarget {
  getUiBundle() {
    return { modules: [{ path: 'client.js', code: FOLDER_UI }] }
  }

  connectToGadget() {
    return new Session()
  }
}

const lease = (what: string) => ({ [Symbol.dispose]: () => void disposed.push(what) })
const folder = (): PreviewOverseer => ({
  getGatekeeperById: () => {
    const stub = new RpcStub(new Folder())
    return {
      getUiBundle: () => stub.getUiBundle(),
      connectToGadget: (() => stub.connectToGadget()) as unknown as PreviewGatekeeper['connectToGadget'],
      ...lease('gatekeeper'),
    }
  },
  subscribeToActions: async () => lease('actions'),
  onRpcBroken: NOTHING,
  ...lease('overseer'),
})

// The pane over one preview, made by the test, as `useConnectionPreview` makes it.
const Shown = ({ preview, item }: { preview: ConnectionPreview; item: string }) => {
  const ref = useRef<HTMLIFrameElement>(null)
  const ui = useSyncExternalStore(preview.subscribe, preview.getSnapshot)
  useEffect(() => {
    preview.start()
    return () => preview.stop()
  }, [preview])
  useEffect(() => preview.showIn(() => ref.current?.contentWindow), [preview])
  const connection = { workspaceId: 'w1', gatekeeperId: 62, item, connectionTitle: 'Team folder' }
  useGadgetFocus({ connection: preview, gadget: connectionFocusOf(connection, 'Q3 plan', ui.status === 'ready', 0), focusKey: item, defaultAnchor: item, frame: ref, narrow: false })
  return ui.status === 'ready' ? <GadgetFrame key={ui.load} ref={ref} page={ui.page} title="Team folder" /> : null
}

it('starts a file of a folder at the file, has where the reader goes offered to the composer, and lets it all go when put away', async () => {
  sent = []
  waiting = []
  disposed = []
  const preview = new ConnectionPreview(folder, 62, { item: 'doc-1' })
  root.render(<Shown preview={preview} item="doc-1" />)
  // Nothing is offered until its code says the connection is there.
  expect(paneFocus.getSnapshot()).toBeUndefined()
  await expect.poll(() => sent, SOON).toEqual(['doc-1'])
  await expect.poll(() => paneFocus.getSnapshot()?.focus, SOON).toEqual({ gadgetId: 62, gadgetTitle: 'Team folder', spot: { anchor: 'doc-1', label: 'At doc-1' } })
  await expect.poll(() => waiting.length, SOON).toBeGreaterThan(0)
  for (const heard of waiting.splice(0)) heard('doc-1 para/4')
  await expect.poll(() => paneFocus.getSnapshot()?.focus.spot?.anchor, SOON).toBe('doc-1 para/4')
  // Put away: nothing is offered, and the workspace, the connection and its subscription are let go.
  root.render(<></>)
  await expect.poll(() => paneFocus.getSnapshot(), SOON).toBeUndefined()
  await expect.poll(() => [...disposed].toSorted(), SOON).toEqual(['actions', 'gatekeeper', 'overseer'])
})
