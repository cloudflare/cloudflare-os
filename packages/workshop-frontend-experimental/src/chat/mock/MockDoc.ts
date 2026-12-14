import { RpcStub, RpcTarget } from 'capnweb'
import type { UiBundle } from '@gadgets/workshop-shared/api'

/** A document as its connection's session reads it: what it says, and what waits to be added to it. */
export type MockDocRead = { title: string; paragraphs: string[]; waiting: { id: number; text: string }[] }

class MockDocSession extends RpcTarget {
  constructor(private readonly reads: () => MockDocRead) {
    super()
  }

  read() {
    return this.reads()
  }
}

class MockDocDoor extends RpcTarget {
  constructor(private readonly reads: () => MockDocRead) {
    super()
  }

  connect() {
    return new MockDocSession(this.reads)
  }
}

/**
 * What a Google Doc's connection draws, as the real one does with its own code: the document as a
 * page, with what waits to be added to it marked, read again when the host says it changed.
 */
const DOC_UI = String.raw`export default {
  async main(gadget) {
    document.body.style.cssText = 'margin:0;background:#f4f4f2;font:15px/1.6 Georgia,serif;color:#1d1d1b'
    const page = document.createElement('div')
    page.style.cssText = 'max-width:640px;margin:24px auto;background:#fff;padding:48px 56px;box-shadow:0 1px 3px rgba(0,0,0,.08);border-radius:4px;min-height:70vh'
    document.body.append(page)
    const draw = async () => {
      const doc = await gadget.read()
      page.replaceChildren()
      const title = document.createElement('h1')
      title.textContent = doc.title
      title.style.cssText = 'font-size:26px;font-weight:normal;margin:0 0 24px'
      page.append(title)
      for (const text of doc.paragraphs) {
        const p = document.createElement('p')
        p.textContent = text
        page.append(p)
      }
      for (const { text } of doc.waiting) {
        const p = document.createElement('p')
        p.textContent = text
        p.title = 'Waiting to be kept'
        p.style.cssText = 'background:#e6f4ea;border-left:3px solid #34a853;padding:2px 8px;margin-left:-11px'
        page.append(p)
      }
    }
    window.addEventListener('message', (event) => { if (event.data?.type === 'refresh') draw() })
    await draw()
  },
}
`

/** A Google Doc's connection in the fake workspace, which draws what it reaches (`hasGadgetUi`). */
export const mockDocConnection = (reads: () => MockDocRead) => ({
  describe: async () => ({ hasGadgetUi: true as const }),
  getUiBundle: async (): Promise<UiBundle> => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    return { modules: [{ path: 'client.js', code: DOC_UI }] }
  },
  connectToGadget: () => new RpcStub(new MockDocDoor(reads)).connect(),
  [Symbol.dispose]: () => {},
})
