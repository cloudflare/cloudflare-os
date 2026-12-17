/* eslint-disable react/react-in-jsx-scope */
// Where the user is in a gadget, in Chromium: its page in a real frame with no origin, which
// reports through its host and is sent to a spot by it, over a port, as jsdom cannot run.

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RpcStub, RpcTarget } from 'capnweb'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { GadgetFrame } from '@/blocks/GadgetFrame'
import { MockGadget } from '@/chat/mock/MockGadget'
import type { GadgetLook } from '@/prefs/preferenceFields'
import { GadgetConnection, type GadgetOverseer } from './GadgetConnection'
import { paneFocus } from './PaneFocus'
import { useGadgetFocus } from './useGadgetFocus'

// A gadget that is wherever it is told: by its host, which it tells its server side of, and by
// the user moving about in it, which the test stands in for through its server side.
const UI = String.raw`
export default {
  async main(gadget, host) {
    const go = (anchor) => {
      if (anchor === 'gone') return false
      document.body.textContent = anchor
      host.reportFocus({ anchor, label: 'Cell ' + anchor, context: 'What is in ' + anchor })
      return true
    }
    await host.onNavigate((anchor) => {
      gadget.sent(anchor)
      return go(anchor)
    })
    for (;;) go(await gadget.nextMove())
  },
}
`

// What the pages were sent to by their host, and those waiting to hear where the user moves next.
let sent: string[]
let waiting: Array<(anchor: string) => void>

class Server extends RpcTarget {
  sent(anchor: string) {
    sent.push(anchor)
  }

  nextMove() {
    return new Promise<string>((resolve) => waiting.push(resolve))
  }
}

// The gadget as a workspace's stub has it: what connecting to it gives is a stub before it is
// reached, as the page's connection hands its page.
class Gadget extends RpcTarget {
  getUiBundle() {
    return { modules: [{ path: 'client.js', code: UI }] }
  }

  connectToGadget() {
    return new Server()
  }
}

/** The user goes to `anchor` in the gadget, once its page is there to be moved about in. */
const move = async (anchor: string) => {
  await expect.poll(() => waiting.length).toBeGreaterThan(0)
  for (const heard of waiting.splice(0)) heard(anchor)
}

const lease = { [Symbol.dispose]: () => {} }
const overseer = {
  getGadget: () => new RpcStub(new Gadget()),
  isViewOnly: async () => false,
  subscribeToPresence: async () => lease,
  subscribeToChat: async () => lease,
  subscribeToWorkpieces: async () => lease,
  onRpcBroken: () => {},
  ...lease,
} as unknown as GadgetOverseer

// The pane, as far as a gadget's focus goes: its connection, the frame its page is in, and the address's spot.
const Shown = ({ connection, gadgetId, look, anchor, onChange }: { connection: GadgetConnection; gadgetId: number; look?: GadgetLook; anchor: string | undefined; onChange: (anchor: string | undefined) => void }) => {
  const frame = useRef<HTMLIFrameElement>(null)
  const snapshot = useSyncExternalStore(connection.subscribe, connection.getSnapshot)
  useEffect(() => {
    connection.start()
    return () => connection.stop()
  }, [connection])
  useEffect(() => connection.showIn(() => frame.current?.contentWindow), [connection])
  const spot = useMemo(() => ({ anchor, onChange }), [anchor, onChange])
  useGadgetFocus({ connection, gadget: { workspaceId: 'w1', gadgetId, title: 'Budget', ...(look ? { look } : {}) }, spot, frame, narrow: false })
  return snapshot.ui.status === 'ready' ? <GadgetFrame key={snapshot.ui.load} ref={frame} page={snapshot.ui.page} title="Budget" /> : null
}

let container: HTMLDivElement
let root: Root
// The address, as the router has it: what it names, and each time it was written to.
let address: string | undefined
let writes: (string | undefined)[]
let shown: { connection: GadgetConnection; gadgetId: number; look?: GadgetLook }

beforeEach(() => {
  sent = []
  waiting = []
  writes = []
  address = undefined
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

// Nothing here waits on React by hand: what the page comes to is asked until it has (`expect.poll`).
const render = () => root.render(<Shown {...shown} anchor={address} onChange={written} />)
const written = (anchor: string | undefined) => {
  writes.push(anchor)
  address = anchor
  render()
}
// A gadget of its own for each test: where one was left is remembered for the visit.
const show = (gadgetId: number, at?: string, from: GadgetOverseer = overseer) => {
  shown = { connection: new GadgetConnection(() => from, gadgetId), gadgetId }
  address = at
  render()
}
/** The address is set by something other than the gadget's own report, as by a link. */
const follow = (anchor: string | undefined) => {
  address = anchor
  render()
}
const offered = () => paneFocus.getSnapshot()?.focus

it('says where the user is to the address and to the composer as they move about, and is not sent where it said it is', async () => {
  show(51)
  await expect.poll(offered).toEqual({ gadgetId: 51, gadgetTitle: 'Budget' })
  await move('b7')
  await expect.poll(offered).toEqual({ gadgetId: 51, gadgetTitle: 'Budget', spot: { anchor: 'b7', label: 'Cell b7', context: 'What is in b7' } })
  await expect.poll(() => address).toBe('b7')
  await move('c1')
  await expect.poll(() => offered()?.spot?.anchor).toBe('c1')
  // Held back a moment behind the write before it, then written.
  await expect.poll(() => writes).toEqual(['b7', 'c1'])
  expect(sent).toEqual([])
})

it('starts where the address says, and goes where the address is set to since', async () => {
  show(52, 'b7')
  await expect.poll(() => sent).toEqual(['b7'])
  await expect.poll(() => offered()?.spot?.label).toBe('Cell b7')
  follow('d4')
  await expect.poll(() => sent).toEqual(['b7', 'd4'])
  await expect.poll(() => offered()?.spot?.label).toBe('Cell d4')
})

it('is where it was left when its page starts over, which is no new offer to the composer', async () => {
  show(53)
  await move('c1')
  await expect.poll(() => address).toBe('c1')
  const { id } = paneFocus.getSnapshot()!
  shown.connection.reload()
  await expect.poll(() => sent).toEqual(['c1'])
  await expect.poll(() => offered()?.spot?.label).toBe('Cell c1')
  expect(paneFocus.getSnapshot()!.id).toBe(id)
})

it('clears a spot the gadget says is no longer there', async () => {
  show(54, 'gone')
  await expect.poll(() => sent).toEqual(['gone'])
  await expect.poll(() => writes).toEqual([undefined])
  expect(offered()).toEqual({ gadgetId: 54, gadgetTitle: 'Budget' })
})

it('starts where it was left this visit on a page whose address names no spot, and says so there', async () => {
  show(55)
  await move('c1')
  await expect.poll(() => address).toBe('c1')
  root.unmount()
  // The same gadget, come to some other way: beside another chat, or as its own page.
  root = createRoot(container)
  show(55)
  await expect.poll(() => sent).toEqual(['c1'])
  await expect.poll(() => address).toBe('c1')
})

it('tells an address that names no spot any more where the gadget still is', async () => {
  show(56)
  await move('c1')
  await expect.poll(() => address).toBe('c1')
  // Another page of the workspace, with the gadget still running beside it.
  follow(undefined)
  await expect.poll(() => writes).toEqual(['c1', 'c1'])
  expect(sent).toEqual([])
})

it('has the scripted chats’ gadget start at the task the address names, and say so', async () => {
  const scripted = new MockGadget('Q3 platform review', async () => {})
  show(57, 'task/Send for review', { ...overseer, getGadget: () => scripted.open({ onBroken: new Set() }) } as unknown as GadgetOverseer)
  await expect.poll(offered, { timeout: 5000 }).toEqual({ gadgetId: 57, gadgetTitle: 'Budget', spot: { anchor: 'task/Send for review', label: 'Send for review', context: 'To do: Send for review' } })
  // One it does not have is cleared.
  follow('task/Gone')
  await expect.poll(() => writes.at(-1) === undefined && address === undefined, { timeout: 5000 }).toBe(true)
  expect(offered()).toEqual({ gadgetId: 57, gadgetTitle: 'Budget' })
})

it('forwards gadget icon generating state to the composer focus offer and updates cleanly when custom artwork arrives', async () => {
  shown = { connection: new GadgetConnection(() => overseer, 58), gadgetId: 58, look: { icon: 'app', color: 'teal', generating: true } }
  address = undefined
  render()
  await expect.poll(() => paneFocus.getSnapshot()?.look).toEqual({ icon: 'app', color: 'teal', generating: true })

  const custom = { paths: ['M4 4H20V20H4Z'] }
  shown = { ...shown, look: { icon: 'custom', color: 'teal', custom } }
  render()
  await expect.poll(() => paneFocus.getSnapshot()?.look).toEqual({ icon: 'custom', color: 'teal', custom })
})
