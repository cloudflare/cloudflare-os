/* eslint-disable react/react-in-jsx-scope */
// A gadget's page in its frame, in Chromium, connected as the app connects it: what its runtime
// reports of what its code logs.

import { act, useEffect, useRef, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RpcTarget, newMessagePortRpcSession } from 'capnweb'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { UiBundle } from '@gadgets/workshop-shared/api'
import { GadgetFrame } from '@/blocks/GadgetFrame'
import { GadgetConnection, type GadgetHandle, type GadgetOverseer } from './GadgetConnection'

class Server extends RpcTarget {
  // Fails as the kernel fails a call when it restarts the gadget.
  cutShort() {
    throw Object.assign(new Error('Gadget restarted due to code update.'), { gadgetRestart: true })
  }
}

class Gadget extends RpcTarget {
  constructor(private readonly bundle: UiBundle) {
    super()
  }

  getUiBundle() {
    return this.bundle
  }

  connectToGadget() {
    return new Server()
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

// Shows a gadget whose UI is `jsCode`, reached over a session as the backend's is, so that what it
// throws arrives as Cap'n Web carries it. Gives what its page reported, each console call as one
// string.
const show = async (jsCode: string) => {
  const { port1, port2 } = new MessageChannel()
  sessions.push(newMessagePortRpcSession(port1, new Gadget({ jsCode })))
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
  return logs
}

it('reports an Error the page logs by its name and message', async () => {
  const logs = await show('console.error("Failed to save:", new TypeError("x is undefined"));')

  await expect.poll(() => logs).toContain('Failed to save: TypeError: x is undefined')
})

it('does not report a call the gadget’s restart cut short, logged or left unhandled', async () => {
  const logs = await show(`// Waited for, so that its failing is a rejection nothing handles.
void (async () => { await gadget.cutShort(); })();
gadget.cutShort().catch(error => {
  console.error("Failed to save:", error);
  console.log("caught:", error.message);
  // By now the unhandled rejection has been reported, if it is going to be.
  setTimeout(() => console.log("done"), 100);
});`)

  await expect.poll(() => logs).toContain('done')
  expect(logs).toEqual(['caught: Gadget restarted due to code update.', 'done'])
})

it('still reports another error the page logs along with a restart, and a log of what it cannot look at fails nothing', async () => {
  const logs = await show(`const revoked = Proxy.revocable({}, {});
revoked.revoke();
console.log(revoked.proxy);
gadget.cutShort().catch(error => {
  console.error(error, new TypeError("x is undefined"));
  console.log("done");
});`)

  await expect.poll(() => logs).toContain('done')
  expect(logs).toEqual(['TypeError: x is undefined', 'done'])
})
