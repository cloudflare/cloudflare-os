/* eslint-disable react/react-in-jsx-scope */
// A live view's frame, in Chromium: what its code is given (`agent`, `embeds`), and the images
// and data files it reads of those its reply pinned, through the host. Ported from
// workshop-frontend's `uiBlockFrame.browser.test.tsx`: a view is written once for both apps, so
// what it sees has to be the same in both.

import { RpcSession } from 'capnweb'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { InlineView } from './InlineView'
import {
  InlineViewHostImpl,
  inlineViewPageStart,
  inlineViewShell,
  type InlineViewFile,
  type InlineViewFileReader,
  type InlineViewFrame,
  type InlineViewHostOptions,
  type InlineViewTheme,
} from './inlineViewFrame'

const THEME: InlineViewTheme = { scheme: 'light', tokens: {} }
const OID = 'a'.repeat(40)

const resources: Disposable[] = []
const roots: Root[] = []

afterEach(() => {
  for (const root of roots.splice(0)) root.unmount()
  for (const resource of resources.splice(0).toReversed()) resource[Symbol.dispose]()
})

/** The host's end of a frame's port, as `newMessagePortRpcSession` makes it, but as a session, which says what it holds. */
const hostSession = (port: MessagePort, host: InlineViewHostImpl): RpcSession<InlineViewFrame> => {
  const inbox: unknown[] = []
  let waiting: ((message: unknown) => void) | undefined
  port.addEventListener('message', (event) => {
    if (waiting === undefined) inbox.push(event.data)
    else {
      waiting(event.data)
      waiting = undefined
    }
  })
  port.start()
  return new RpcSession<InlineViewFrame>({
    encodingLevel: 'structuredClonable',
    send: (message) => port.postMessage(message),
    receive: () => (inbox.length > 0 ? Promise.resolve(inbox.shift()) : new Promise((resolve) => { waiting = resolve })),
  }, host)
}

/** Runs `body` as a view in a frame, as the block does, and gives the host's session. */
const openView = (body: string, options: InlineViewHostOptions): Promise<RpcSession<InlineViewFrame>> => {
  const { promise, resolve, reject } = Promise.withResolvers<RpcSession<InlineViewFrame>>()
  const iframe = document.body.appendChild(document.createElement('iframe'))
  iframe.sandbox.add('allow-scripts')
  resources.push({ [Symbol.dispose]: () => iframe.remove() })
  window.addEventListener('message', function handshake(event) {
    const [port] = event.ports
    if (event.source !== iframe.contentWindow || port === undefined) return
    window.removeEventListener('message', handshake)
    const session = hostSession(port, new InlineViewHostImpl(options))
    const frame = session.getRemoteMain()
    resources.push(frame)
    frame.write(inlineViewPageStart(THEME) + body).catch(reject)
    frame.close().catch(reject)
    resolve(session)
  })
  iframe.srcdoc = inlineViewShell(THEME)
  return promise
}

/** What a test's view reports through `agent.send()`, and the rest of a host that does nothing. */
const hearing = (sent: string[], errors: string[] = []) => ({
  onMessageRequest: (message: string) => void sent.push(message),
  onResize: () => {},
  onError: (message: string) => void errors.push(message),
})

const png = (color: string): Uint8Array => {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 2
  const context = canvas.getContext('2d')!
  context.fillStyle = color
  context.fillRect(0, 0, 2, 2)
  return Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), (char) => char.charCodeAt(0))
}
const byteStream = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(bytes)
    controller.close()
  },
})
const fileOf = (bytes: Uint8Array): InlineViewFile => ({ oid: OID, stream: byteStream(bytes) })
const textFile = (text: string) => fileOf(new TextEncoder().encode(text))
// A reader of only what was pinned, as a reply's is (`messageFiles`).
const pinned = (files: Record<string, () => InlineViewFile | Promise<InlineViewFile>>): InlineViewFileReader => async (source) => {
  if (!Object.hasOwn(files, source)) throw new Error(`File unavailable: ${source}`)
  return files[source]()
}
const observedImage = (id: string, source: string) =>
  `<img id="${id}" src="${source}" onload="agent.send(this.id + ':' + this.naturalWidth + ':' + this.src)">`

it('lets go of what a view asks to send, though its code ignores the result', async () => {
  const sent: string[] = []
  const session = await openView(`
    <script type="module">
      for (let i = 0; i < 8; i++) agent.send("Show me week " + i + ".");
    </script>`, hearing(sent))

  await expect.poll(() => sent.length).toBe(8)
  // What is left is the host the frame was given: each request's result was let go of.
  await expect.poll(() => session.getStats().exports).toBe(1)
})

// Data files: a module script reads a pinned file once the block has closed, through the same
// reader as the view's images.

it('gives a module script a file’s JSON and its text through embeds', async () => {
  const sent: string[] = []
  const readFile = vi.fn<InlineViewFileReader>(async (url) => textFile(url.endsWith('.json') ? '{"Food":420}' : 'month,total\nJan,96\n'))
  await openView(`<script type="module">
    const totals = await embeds.json("worktree://OUTPUTS/totals.json");
    const csv = await embeds.text("worktree://OUTPUTS/months.csv");
    agent.send(totals.Food + "|" + csv.split("\\n")[1]);
  </script>`, { ...hearing(sent), readFile })

  await expect.poll(() => sent).toEqual(['420|Jan,96'])
  expect(readFile.mock.calls.map(([url]) => url)).toEqual(['worktree://OUTPUTS/totals.json', 'worktree://OUTPUTS/months.csv'])
})

it('gives the view the names the agent is told of, and no way to change them', async () => {
  const sent: string[] = []
  await openView(`<script type="module">
    agent.send([typeof agent.send, typeof embeds.json, typeof embeds.text, Object.isFrozen(agent), Object.isFrozen(embeds), Object.keys(embeds).join()].join("|"));
  </script>`, hearing(sent))

  await expect.poll(() => sent).toEqual(['function|function|function|true|true|json,text'])
})

it('rejects a refused read in the view’s code, and says so under the view when the code lets it go', async () => {
  const sent: string[] = []
  const errors: string[] = []
  await openView(`<script type="module">
    embeds.json("worktree://OUTPUTS/caught.json").catch(error => agent.send("caught: " + error.message));
    await embeds.text("worktree://OUTPUTS/missing.txt");
  </script>`, { ...hearing(sent, errors), readFile: pinned({}) })

  await expect.poll(() => sent).toEqual(['caught: File unavailable: worktree://OUTPUTS/caught.json'])
  await expect.poll(() => errors.some((error) => error.includes('worktree://OUTPUTS/missing.txt'))).toBe(true)
})

it('reads no file in a view that was given no reader', async () => {
  const sent: string[] = []
  await openView(`<script type="module">
    embeds.json("worktree://OUTPUTS/data.json").catch(error => agent.send(error.message));
  </script>`, hearing(sent))

  await expect.poll(() => sent).toEqual(['Files are unavailable in this view.'])
})

it('reads a file over 1 MiB whole', async () => {
  const sent: string[] = []
  const json = JSON.stringify(Array.from({ length: 60_000 }, (_, index) => [`row ${index}`, index]))
  expect(json.length).toBeGreaterThan(1024 * 1024)
  await openView(`<script type="module">
    const rows = await embeds.json("worktree://OUTPUTS/big.json");
    agent.send(rows.length + ":" + rows.at(-1)[0]);
  </script>`, { ...hearing(sent), readFile: async () => textFile(json) })

  await expect.poll(() => sent).toEqual(['60000:row 59999'])
})

// Images: an `<img>` whose src is a pinned `worktree://` URL is read through the host and shown
// from an object URL of the frame's own.

it('draws an image from the bytes its reply pinned, read through the host', async () => {
  const source = 'worktree://REPO/image.png'
  const readFile = vi.fn<InlineViewFileReader>(pinned({ [source]: () => fileOf(png('red')) }))
  const sent: string[] = []
  await openView(observedImage('first', source) + observedImage('second', source), { ...hearing(sent), readFile })

  await expect.poll(() => sent.filter((message) => /^(first|second):2:blob:/.test(message)).length).toBe(2)
  expect(readFile.mock.calls.map(([url]) => url)).toEqual([source, source])
})

it.each([
  ['a&amp;b.png', 'a&b.png'],
  ['a&#38;b.png', 'a&b.png'],
  ['a&amp;amp;b.png', 'a&amp;b.png'],
  ['a&notit;.png', 'a&notit;.png'],
  ['a&quot;b.png', 'a"b.png'],
  ['a&#x1f600;.png', 'a😀.png'],
])('asks for an image by its address as the page reads it, for %s', async (attribute, path) => {
  const source = `worktree://REPO/${path}`
  const readFile = vi.fn<InlineViewFileReader>(pinned({ [source]: () => fileOf(png('red')) }))
  const sent: string[] = []
  await openView(observedImage('picture', `worktree://REPO/${attribute}`), { ...hearing(sent), readFile })

  await expect.poll(() => sent.some((message) => message.startsWith('picture:2:blob:'))).toBe(true)
  expect(readFile).toHaveBeenCalledExactlyOnceWith(source)
})

it.each(['remove', 'replace', 'clear'])('stops reading an image the view chooses to %s', async (action) => {
  const source = 'worktree://REPO/pending.png'
  const trigger = 'worktree://REPO/trigger.png'
  const replacement = 'worktree://REPO/replacement.png'
  const reading = Promise.withResolvers<void>()
  const cancel = vi.fn<() => void>()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let chunks = 0
  const pending = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value
    },
    pull(value) {
      if (chunks++ === 0) value.enqueue(Uint8Array.of(137, 80))
      else reading.resolve()
    },
    cancel,
  }, { highWaterMark: 0 })
  resources.push({ [Symbol.dispose]: () => controller.error(new Error('Test ended')) })
  const readFile = vi.fn<InlineViewFileReader>(async (url) => {
    if (url === source) return { oid: OID, stream: pending }
    // The trigger cannot load and change the view until the first read is taking bytes.
    if (url === trigger) await reading.promise
    return fileOf(png('cyan'))
  })
  const sent: string[] = []
  const errors: string[] = []
  const change = action === 'remove' ? 'target.remove()' : action === 'clear' ? "target.removeAttribute('src')" : `target.src = '${replacement}'`
  await openView(observedImage('target', source) +
    `<img src="${trigger}" onload="const target = document.getElementById('target'); ${change}; agent.send('changed')">`, {
    ...hearing(sent, errors),
    onMessageRequest: (message) => {
      sent.push(message)
      // Cap'n Web's sender hears that the reader went once its next write is acknowledged.
      if (message === 'changed' && cancel.mock.calls.length === 0) controller.enqueue(Uint8Array.of(1))
    },
    readFile,
  })

  await expect.poll(() => sent.includes('changed')).toBe(true)
  await expect.poll(() => cancel.mock.calls.length).toBe(1)
  await expect.poll(() => readFile.mock.calls.map(([url]) => url)).toEqual(action === 'replace' ? [source, trigger, replacement] : [source, trigger])
  await expect.poll(() => sent.some((message) => message.startsWith('target:2:blob:'))).toBe(action === 'replace')
  expect(errors).toEqual([])
})

it.each([false, true])('shows a detached image again when it is put back, as it was or with the address the view gave it meanwhile: %s', async (changed) => {
  const source = 'worktree://OUTPUTS/image.png'
  const replacement = changed ? 'worktree://OUTPUTS/replacement.png' : source
  const sent: string[] = []
  const readFile = vi.fn<InlineViewFileReader>(async () => fileOf(png('cyan')))
  await openView(`<img width="1600" src="${source}" onerror="agent.send('error')" onload="
    if (!this.dataset.detached) {
      this.dataset.detached = '1';
      this.dataset.width = this.getBoundingClientRect().width;
      this.remove();
      requestAnimationFrame(() => { ${changed ? `this.src = '${replacement}';` : ''} document.body.append(this); });
    } else agent.send(this.dataset.width + ':' + this.getBoundingClientRect().width);
  ">`, { ...hearing(sent), readFile })

  await expect.poll(() => readFile.mock.calls.length).toBe(2)
  await expect.poll(() => sent.some((message) => /^([0-9.]+):\1$/.test(message))).toBe(true)
  expect(sent).not.toContain('error')
  expect(readFile.mock.calls.map(([url]) => url)).toEqual([source, replacement])
})

it.each(['pending', 'loaded'])('keeps a %s image the view sets to the address it already has', async (phase) => {
  const source = 'worktree://OUTPUTS/image.png'
  const trigger = 'worktree://OUTPUTS/trigger.png'
  const reading = Promise.withResolvers<void>()
  const loaded = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<void>()
  const sent: string[] = []
  const readFile = vi.fn<InlineViewFileReader>(async (url) => {
    if (url === source) {
      reading.resolve()
      if (phase === 'pending') await pending.promise
    } else await (phase === 'pending' ? reading.promise : loaded.promise)
    return fileOf(png('cyan'))
  })
  await openView(`<img id="target" src="${source}" onerror="agent.send('fallback')"
      onload="agent.send('target:' + this.naturalWidth + ':' + this.src)">
    <img src="${trigger}" onload="document.getElementById('target').src = '${source}'; agent.send('reset'); this.remove()">`, {
    ...hearing(sent),
    onMessageRequest: (message) => {
      sent.push(message)
      if (message.startsWith('target:')) loaded.resolve()
    },
    readFile,
  })

  await expect.poll(() => sent.includes('reset')).toBe(true)
  pending.resolve()
  await expect.poll(() => sent.filter((message) => message.startsWith('target:2:blob:')).length).toBe(phase === 'pending' ? 1 : 2)
  expect(sent).not.toContain('fallback')
  expect(readFile.mock.calls.filter(([url]) => url === source)).toHaveLength(1)
})

it('does not call an image’s own fallback while its bytes are still being read', async () => {
  const pending = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  const sent: string[] = []
  await openView('<img src="worktree://REPO/image.png" onerror="agent.send(\'fallback\'); this.remove()" onload="agent.send(\'loaded\')">', {
    ...hearing(sent),
    readFile: async () => {
      reading.resolve()
      await pending.promise
      return fileOf(png('cyan'))
    },
  })

  await reading.promise
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(sent).toEqual([])
  pending.resolve()
  await expect.poll(() => sent).toEqual(['loaded'])
})

it('says which image could not be read, and shows nothing in its place', async () => {
  const imageErrors: Array<string | null> = []
  await openView('<img src="worktree://REPO/gone.png" alt="Gone">', {
    ...hearing([]),
    onImageError: (message) => void imageErrors.push(message),
    readFile: pinned({}),
  })

  await expect.poll(() => imageErrors).toEqual(['Could not load worktree://REPO/gone.png: File unavailable: worktree://REPO/gone.png'])
})

it.each(['', '<?xml-stylesheet type="text/css" href="style.css"?>', '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">'])(
  'draws an SVG that starts with %j, and still loads no image from elsewhere', async (prolog) => {
    const source = 'worktree://REPO/image.svg'
    const svg = `<?xml version="1.0"?>${'<!-- comment -->'.repeat(10)}${prolog}<svg xmlns="http://www.w3.org/2000/svg" width="17" height="19"/>`
    const readFile = vi.fn<InlineViewFileReader>(pinned({ [source]: () => textFile(svg) }))
    const sent: string[] = []
    await openView(observedImage('vector', source) + '<img src="https://example.com/blocked.png" onerror="agent.send(\'blocked\')">', { ...hearing(sent), readFile })

    await expect.poll(() => sent.some((message) => message.startsWith('vector:17:blob:'))).toBe(true)
    await expect.poll(() => sent.includes('blocked')).toBe(true)
    expect(readFile).toHaveBeenCalledTimes(1)
  },
)

it.each(['utf-16le', 'utf-16be', 'namespace'])('draws an SVG written as %s', async (encoding) => {
  const svg = '<s:svg xmlns:s="http://www.w3.org/2000/svg" width="17" height="19"/>'
  let bytes = new TextEncoder().encode(svg)
  if (encoding !== 'namespace') {
    bytes = new Uint8Array(2 + svg.length * 2)
    const view = new DataView(bytes.buffer)
    view.setUint16(0, 0xfeff, encoding === 'utf-16le')
    for (let i = 0; i < svg.length; i++) view.setUint16(2 + i * 2, svg.charCodeAt(i), encoding === 'utf-16le')
  }
  const sent: string[] = []
  await openView(observedImage('vector', 'worktree://OUTPUTS/vector.svg'), { ...hearing(sent), readFile: async () => fileOf(bytes) })

  await expect.poll(() => sent.some((message) => message.startsWith('vector:17:blob:'))).toBe(true)
})

it.each(['data', 'worktree'])('keeps the size the view gave a %s image', async (kind) => {
  const bytes = png('cyan')
  const source = kind === 'data' ? `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}` : 'worktree://OUTPUTS/image.png'
  const sent: string[] = []
  await openView(`<img src="${source}" width="60" height="20" onload="const r = this.getBoundingClientRect(); agent.send(r.width + 'x' + r.height)">`, {
    ...hearing(sent),
    readFile: async () => fileOf(bytes),
  })

  await expect.poll(() => sent).toEqual(['60x20'])
})

it('lets a view’s own styles size a pinned image', async () => {
  const sent: string[] = []
  await openView('<style>.thumb { width: 60px; height: 20px; max-width: 40px; }</style>' +
    '<img class="thumb" src="worktree://OUTPUTS/image.png" onload="const r = this.getBoundingClientRect(); agent.send(r.width + \'x\' + r.height)">', {
    ...hearing(sent),
    readFile: async () => fileOf(png('cyan')),
  })

  await expect.poll(() => sent).toEqual(['40x20'])
})

it('sizes an image the view switches to one of its own as the view says', async () => {
  const preview = `data:image/png;base64,${btoa(String.fromCharCode(...png('red')))}`
  const sent: string[] = []
  await openView(`<img src="worktree://OUTPUTS/image.png" width="440" height="20" onload="
    if (!this.dataset.preview) { this.dataset.preview = 'true'; this.src = '${preview}'; }
    else { const r = this.getBoundingClientRect(); agent.send(r.width + 'x' + r.height + ':' + this.hasAttribute('data-blob-oid')); }">`, {
    ...hearing(sent),
    readFile: async () => fileOf(png('cyan')),
  })

  await expect.poll(() => sent).toEqual(['440x20:false'])
})

// The block itself: a view in an answer reads through the reader its reply's files give it.

const shown = () => {
  const container = document.body.appendChild(document.createElement('div'))
  resources.push({ [Symbol.dispose]: () => container.remove() })
  const root = createRoot(container)
  roots.push(root)
  return { container, root }
}
const sendNothing = async () => true

it('reads a view’s data file and its images through the block, and suggests what the view asks to send', async () => {
  const { container, root } = shown()
  const picture = 'worktree://OUTPUTS/template.png'
  const data = 'worktree://OUTPUTS/spending.json'
  const readFile = vi.fn<InlineViewFileReader>(pinned({ [picture]: () => fileOf(png('cyan')), [data]: () => textFile('{"total":420}') }))
  const html = `<template id="outer"><template id="inner">${observedImage('picture', picture)}</template></template>
    <h3 id="total"></h3>
    <script>
      document.body.append(document.getElementById('outer').content.cloneNode(true));
      document.body.append(document.getElementById('inner').content.cloneNode(true));
    </script>
    <script type="module">
      const { total } = await embeds.json("${data}");
      document.getElementById("total").textContent = "Total: " + total;
    </script>`
  root.render(<InlineView html={html} onSend={sendNothing} readFile={readFile} />)

  await expect.poll(() => container.textContent).toContain('picture:2:blob:')
  expect(readFile.mock.calls.map(([url]) => url).toSorted()).toEqual([data, picture].toSorted())
  expect(container.textContent).not.toContain('File unavailable')
})

it('says under the view that it has no files where its reply pinned none', async () => {
  const { container, root } = shown()
  root.render(<InlineView html={'<script type="module">await embeds.text("worktree://OUTPUTS/notes.txt");</script>'} />)

  await expect.poll(() => container.textContent).toContain('Files are unavailable in this view.')
})

it.each(['failed', 'interrupted'])('reads a %s image again once it is given a new reader, keeping the view and the images it has', async (status) => {
  const { container, root } = shown()
  const source = 'worktree://OUTPUTS/image.png'
  const loaded = 'worktree://OUTPUTS/loaded.png'
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const cancel = vi.fn<() => void>()
  const lost = vi.fn<InlineViewFileReader>(async (url) => {
    if (url === loaded) return fileOf(png('red'))
    if (status === 'failed') throw new Error('Connection lost')
    return {
      oid: OID,
      stream: new ReadableStream<Uint8Array>({
        start(value) {
          controller = value
          value.enqueue(Uint8Array.of(137, 80))
        },
        cancel,
      }),
    }
  })
  const html = `<img src="${source}" onload="agent.send('recovered')"><img src="${loaded}" onload="agent.send('ready')">`
  const show = (readFile: InlineViewFileReader) => root.render(<InlineView html={html} onSend={sendNothing} readFile={readFile} />)

  show(lost)
  await expect.poll(() => lost.mock.calls.length).toBe(2)
  await expect.poll(() => container.textContent!.includes('Connection lost')).toBe(status === 'failed')
  await expect.poll(() => container.textContent).toContain('ready')
  const iframe = container.querySelector('iframe')

  // As when the workspace is reached again: the reply's files are read over the new connection.
  const back = vi.fn<InlineViewFileReader>(async () => fileOf(png('cyan')))
  show(back)
  await expect.poll(() => container.textContent).toContain('recovered')
  expect(back).toHaveBeenCalledExactlyOnceWith(source)
  expect(container.querySelector('iframe')).toBe(iframe)
  expect(container.textContent).not.toContain('Connection lost')
  if (controller) controller.enqueue(Uint8Array.of(1))
  await expect.poll(() => cancel.mock.calls.length).toBe(status === 'interrupted' ? 1 : 0)

  // With nothing left to read, another reader reads nothing.
  const later = vi.fn<InlineViewFileReader>()
  show(later)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(later).not.toHaveBeenCalled()
  expect(container.querySelector('iframe')).toBe(iframe)
})
