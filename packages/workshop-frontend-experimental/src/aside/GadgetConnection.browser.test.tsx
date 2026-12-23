/* eslint-disable react/react-in-jsx-scope */
// A gadget's page in its frame, in Chromium, connected as the app connects it: what its runtime
// reports of what its code logs, and its calls reaching the gadget again once a restart has cut
// them off.

import { act, useEffect, useRef, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RpcTarget, newMessagePortRpcSession } from 'capnweb'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { UiBundle } from '@gadgets/workshop-shared/api'
import { GadgetFrame } from '@/blocks/GadgetFrame'
import { GadgetConnection, type GadgetHandle, type GadgetOverseer } from './GadgetConnection'

// The gadget's server side, one for each time it is connected to, which the kernel can restart:
// from then on, a call on one connected before fails as the kernel fails it.
class Server extends RpcTarget {
  cutOff = false

  constructor(private readonly name: string) {
    super()
  }

  read() {
    if (this.cutOff) throw Object.assign(new Error('Gadget restarted to test proposed changes.'), { gadgetRestart: true })
    return this.name
  }

  about() {
    return { name: this.read() }
  }
}

class Gadget extends RpcTarget {
  readonly servers: Server[] = []

  constructor(private readonly bundle: UiBundle) {
    super()
  }

  getUiBundle() {
    return this.bundle
  }

  connectToGadget() {
    const server = new Server(`server ${this.servers.length}`)
    this.servers.push(server)
    return server
  }
}

let container: HTMLDivElement
let root: Root
const sessions: Disposable[] = []

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  for (const session of sessions.splice(0)) session[Symbol.dispose]()
  container.remove()
})

const Shown = ({ connection }: { connection: GadgetConnection }) => {
  const { ui } = useSyncExternalStore(connection.subscribe, connection.getSnapshot)
  const frame = useRef<HTMLIFrameElement>(null)
  useEffect(() => {
    connection.showIn(() => frame.current?.contentWindow)
    connection.start()
    return () => connection.stop()
  }, [connection])
  return ui.status === 'ready' ? <GadgetFrame key={ui.load} ref={frame} page={ui.page} title="Gadget" /> : null
}

/** Posts `message` to the gadget's page, for its code to act on. */
const tell = (message: string) => container.querySelector('iframe')!.contentWindow!.postMessage(message, '*')

// Shows a gadget whose UI is `jsCode`, reached over a session as the backend's is, so that what it
// throws arrives as Cap'n Web carries it. Gives what its page reported, each console call as one
// string.
const show = async (jsCode: string) => {
  const gadget = new Gadget({ jsCode })
  const { port1, port2 } = new MessageChannel()
  sessions.push(newMessagePortRpcSession(port1, gadget))
  const handle = newMessagePortRpcSession(port2) as unknown as GadgetHandle
  sessions.push(handle)
  const lease = { [Symbol.dispose]: () => {}, onRpcBroken: () => {} }
  const overseer = {
    ...lease,
    getGadget: () => handle,
    subscribeToWorkpieces: async () => lease,
    subscribeToPresence: async () => lease,
  } as unknown as GadgetOverseer
  const logs: string[] = []
  const connection = new GadgetConnection(() => overseer, 41, { onConsoleLog: (log) => logs.push(log.message.join(' ')) })
  await act(async () => root.render(<Shown connection={connection} />))
  return { gadget, logs }
}

it('reports an Error the page logs by its name and message', async () => {
  const { logs } = await show('console.error("Failed to save:", new TypeError("x is undefined"));')

  await expect.poll(() => logs).toContain('Failed to save: TypeError: x is undefined')
})

it('connects the page’s calls again once a restart has cut them off and someone uses the page, reporting nothing of the restart', async () => {
  const { gadget, logs } = await show(`addEventListener("message", async (event) => {
  if (event.data !== "read") return;
  gadget.read().then(() => {});
  try {
    console.log("read:", await gadget.read());
  } catch (error) {
    console.error("Failed to read:", error);
    console.log("failed:", error.message);
  }
});
console.log("ready");`)
  await expect.poll(() => logs).toContain('ready')
  tell('read')
  await expect.poll(() => logs).toContain('read: server 0')

  gadget.servers[0]!.cutOff = true
  // The calls that find it cut off fail, as the page's code is told and nobody else: one of them
  // is caught and logged with the error, and the other is left unhandled.
  tell('read')
  await expect.poll(() => logs).toHaveLength(3)
  // Left alone, the page goes on failing: it may call on its own, and connecting again would
  // restart the gadget for whatever else is running it.
  tell('read')
  await expect.poll(() => logs).toHaveLength(4)
  expect(gadget.servers).toHaveLength(1)

  await userEvent.click(container.querySelector('iframe')!)
  tell('read')
  await expect.poll(() => logs).toContain('read: server 1')
  const failed = 'failed: Gadget restarted to test proposed changes.'
  expect(logs).toEqual(['ready', 'read: server 0', failed, failed, 'read: server 1'])
  expect(gadget.servers).toHaveLength(2)
})

it('connects the page’s calls again though it only reads one field of each call’s result', async () => {
  const { gadget, logs } = await show(`addEventListener("message", async (event) => {
  if (event.data !== "name") return;
  try {
    console.log("name:", await gadget.about().name);
  } catch (error) {
    console.log("failed:", error.message);
  }
});
console.log("ready");`)
  await expect.poll(() => logs).toContain('ready')
  tell('name')
  await expect.poll(() => logs).toContain('name: server 0')

  gadget.servers[0]!.cutOff = true
  tell('name')
  await expect.poll(() => logs).toHaveLength(3)
  await userEvent.click(container.querySelector('iframe')!)
  tell('name')
  await expect.poll(() => logs).toContain('name: server 1')
  expect(logs).toEqual(['ready', 'name: server 0', 'failed: Gadget restarted to test proposed changes.', 'name: server 1'])
})
