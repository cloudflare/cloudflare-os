// The frame of a live view in an answer (an `<inline-html>` block, see plans/live-views.md): the
// page it runs, and the Cap'n Web interfaces between it and the app. Ported from
// workshop-frontend's `uiBlockFrame`. What the agent wrote is reviewed by nobody, so the frame
// has the gadget UI's sandbox and only what `InlineViewHost` offers.
import { RpcTarget } from 'capnweb'
import { CAPNWEB_MODULE_URL, SANDBOX_HEAD } from '@/components/sandboxPage'
import { startsAsSvg } from '@/files/svgImage'

/** The app's theme, as a view's frame applies it. */
export type InlineViewTheme = {
  scheme: 'light' | 'dark'
  /** Theme values by custom property name, e.g. `--color-kumo-base` or `--font-sans`. */
  tokens: Record<string, string>
}

/**
 * A file as its reply pinned it: the blob it was then, and its bytes as they come. A path is only
 * ever resolved as the reply is written, never here.
 */
export type InlineViewFile = { oid: string; stream: ReadableStream<Uint8Array> }

/** Reads a file a view's reply pinned, by the `worktree://` URL it was pinned under; refuses any other. */
export type InlineViewFileReader = (source: string) => Promise<InlineViewFile>

/** What a view's frame may call on the app, through the session its handshake opens. */
export interface InlineViewHost {
  /**
   * Asks the viewer to send `message` to the chat as their own. It is shown under the view, and
   * sent only once the viewer clicks Send. A newer request replaces it.
   */
  requestMessage(message: string): void
  /** Reports the height of the view's content, in CSS pixels. */
  resize(height: number): void
  /** Reports an uncaught error in the view's code. */
  reportError(message: string): void
  /** Reports that one of the view's images could not be read, or, with null, that none is failing any more. */
  reportImageError(message: string | null): void
  /**
   * Reads a file the view's reply pinned in its message (`embeds`), at the `worktree://` URL it
   * was pinned under. The view's images and its data files (`embeds.json`, `embeds.text`) both
   * read here.
   */
  readFile(source: string): Promise<InlineViewFile>
}

/** What the app may call on a view's frame. */
export interface InlineViewFrame {
  /** Applies another theme, as when the system goes dark. */
  setTheme(theme: InlineViewTheme): void
  /**
   * Adds `html` to the end of the view's page, which the browser parses as it arrives. The first
   * call starts the page, so it takes `inlineViewPageStart`.
   */
  write(html: string): void
  /** Reads again the images whose reads failed or were cut short, as once the workspace is reached again. */
  retryImages(): void
  /** Ends the page once the block has closed, which runs its module scripts. */
  close(): void
}

/** What a view's frame posts with the port it is to be connected through. */
export const INLINE_VIEW_HANDSHAKE = 'handshake'

// The names a view can use, which the agent's instructions list (workshop-backend's agent.ts).
// The fonts are installed ones the app never downloads, so the frame's CSP does not block them.
const THEME_TOKENS = [
  '--color-kumo-base',
  '--color-kumo-elevated',
  '--color-kumo-tint',
  '--color-kumo-fill',
  '--color-kumo-line',
  '--text-color-kumo-default',
  '--text-color-kumo-subtle',
  '--color-kumo-brand',
  '--color-kumo-info',
  '--color-kumo-success',
  '--color-kumo-warning',
  '--color-kumo-danger',
  '--font-sans',
  '--font-mono',
] as const

/**
 * The app's theme as it is now, from the root `index.html` keeps it on. A value may be a
 * `light-dark()` pair, which the frame resolves by its own `color-scheme`.
 */
export const readInlineViewTheme = (): InlineViewTheme => {
  const root = document.documentElement
  const style = getComputedStyle(root)
  return {
    scheme: root.dataset.mode === 'dark' ? 'dark' : 'light',
    tokens: Object.fromEntries(THEME_TOKENS.map((name) => [name, style.getPropertyValue(name).trim()])),
  }
}

/** What a view's host does for the block it is drawn in. */
export type InlineViewHostOptions = {
  onMessageRequest: (message: string) => void
  onResize: (height: number) => void
  onError: (message: string) => void
  onImageError?: (message: string | null) => void
  /** Left out, the view can read no file. */
  readFile?: InlineViewFileReader
}

/**
 * The app's end of a view's session. The view's code runs in the bootstrap's realm and can reach
 * its port, so what each call passes is checked.
 */
export class InlineViewHostImpl extends RpcTarget implements InlineViewHost {
  readonly #options: InlineViewHostOptions

  constructor(options: InlineViewHostOptions) {
    super()
    this.#options = options
  }

  requestMessage(message: string): void {
    if (typeof message !== 'string' || message.trim() === '') throw new TypeError('agent.send() takes the message to send.')
    this.#options.onMessageRequest(message)
  }

  resize(height: number): void {
    if (typeof height === 'number' && Number.isFinite(height)) this.#options.onResize(height)
  }

  reportError(message: string): void {
    this.#options.onError(String(message))
  }

  reportImageError(message: string | null): void {
    this.#options.onImageError?.(message === null ? null : String(message))
  }

  async readFile(source: string): Promise<InlineViewFile> {
    if (!this.#options.readFile) throw new Error('Files are unavailable in this view.')
    if (typeof source !== 'string') throw new TypeError('A file is read by its worktree:// URL.')
    return this.#options.readFile(source)
  }
}

// Runs in the frame's shell before any of the view's code, which arrives later by `write`. The
// first write opens a new page, which keeps this window, its globals, the port and the CSP, and
// drops the shell's nodes and every listener on the document and the window.
//
// What the view's own code is given is `agent` and `embeds`, as the agent's instructions name
// them (workshop-backend's agent.ts): keep both, and the `<img src="worktree://…">` they
// promise, as workshop-frontend's `uiBlockFrame` has them, as a view is written once for both.
const BOOTSTRAP_URL = `data:text/javascript;charset=utf-8,${encodeURIComponent(String.raw`//# sourceURL=inline-view-bootstrap.js
import { RpcTarget, newMessagePortRpcSession } from "${CAPNWEB_MODULE_URL}";

const isSvgImage = ${startsAsSvg.toString()};

const applyTheme = ({ scheme, tokens }) => {
  const root = document.documentElement.style;
  root.colorScheme = scheme;
  for (const [name, value] of Object.entries(tokens)) root.setProperty(name, value);
};

// Chromium runs a module script inside close(), and puts this before the message of an error the
// script throws at once.
const CLOSE_ERROR = "Failed to execute 'close' on 'Document': ";

// The bootstrap's own calls are settled, so that capnweb lets go of them.
const reportError = message => {
  message = String(message);
  host.reportError(message.startsWith(CLOSE_ERROR) ? message.slice(CLOSE_ERROR.length) : message).catch(() => {});
};
const reportHeight = () => host.resize(Math.ceil(document.body.getBoundingClientRect().height)).catch(() => {});

let started = false;

// The view's images of files its reply pinned (an <img> whose src is a worktree:// URL): each is
// read through the host and shown from an object URL made here, at the frame's own opaque origin,
// which is let go of once the image changes or leaves the page.
const images = new Map();
// What a detached image was showing, without holding on to it or to the object URL it let go of.
const detachedImages = new WeakMap();
const reportImageErrors = () =>
  host.reportImageError([...images.values()].find(state => state.error)?.error ?? null).catch(() => {});
const loadImage = async (image, state) => {
  try {
    const result = await host.readFile(state.source);
    if (images.get(image) !== state || !image.isConnected) {
      await result.stream?.cancel();
      return;
    }
    let blob = await new Response(result.stream.pipeThrough(new TransformStream(), {
      signal: state.controller.signal,
    })).blob();
    // The browser tells a raster format from its bytes. An SVG is only drawn if it is typed as one.
    if (isSvgImage(new Uint8Array(await blob.slice(0, 1024).arrayBuffer()))) {
      blob = blob.slice(0, blob.size, "image/svg+xml");
    }
    if (images.get(image) !== state || !image.isConnected) return;
    const url = URL.createObjectURL(blob);
    if (state.url) URL.revokeObjectURL(state.url);
    image.dataset.blobOid = result.oid;
    state.url = url;
    state.loaded = true;
    image.src = url;
    if (state.error) { delete state.error; reportImageErrors(); }
  } catch (error) {
    if (images.get(image) !== state) return;
    if (state.url) URL.revokeObjectURL(state.url);
    state.url = "data:,";
    image.src = state.url;
    state.error = "Could not load " + state.source + ": " + (error?.message ?? error);
    reportImageErrors();
  }
};
const scanImages = () => {
  for (const [image, state] of images) {
    const source = image.getAttribute("src");
    if (image.isConnected && source === state.source) {
      if (state.url) image.src = state.url;
    } else if (!image.isConnected || source !== state.url) {
      if (!image.isConnected && source === state.url) {
        detachedImages.set(image, { source: state.source, url: state.url });
      }
      if (state.url) URL.revokeObjectURL(state.url);
      images.delete(image);
      delete image.dataset.blobOid;
      state.controller.abort();
      if (state.error) reportImageErrors();
    }
  }
  for (const image of document.querySelectorAll("img[src]")) {
    let source = image.getAttribute("src");
    const detached = detachedImages.get(image);
    if (detached) {
      detachedImages.delete(image);
      if (source === detached.url) image.src = source = detached.source;
    }
    const previous = images.get(image);
    if (!previous && source.startsWith("worktree://")) {
      const state = { source, controller: new AbortController() };
      images.set(image, state);
      loadImage(image, state);
    }
  }
};

class Frame extends RpcTarget {
  setTheme(theme) { applyTheme(theme); }
  retryImages() {
    for (const [image, previous] of images) {
      if (previous.loaded || !image.isConnected) continue;
      const state = { source: previous.source, controller: new AbortController(), error: previous.error };
      images.set(image, state);
      previous.controller.abort();
      if (previous.url) URL.revokeObjectURL(previous.url);
      image.src = state.source;
      loadImage(image, state);
    }
  }
  write(html) {
    const first = !started;
    if (first) {
      started = true;
      document.open();
      // An image's bytes come later, through the host. Only the browser's own error for the
      // address it cannot load is kept from the view, with the src left as written, so that a
      // view clearing it still stops the read.
      window.addEventListener("error", event => {
        const state = images.get(event.target);
        if (state && event.target.getAttribute("src") === state.source) event.stopImmediatePropagation();
      }, true);
      window.addEventListener("error", event => reportError(event.error?.message ?? event.message));
      window.addEventListener("unhandledrejection", event => reportError(event.reason?.message ?? event.reason));
      new MutationObserver(() => scanImages()).observe(document, {
        childList: true, subtree: true, attributes: true, attributeFilter: ["src"],
      });
    }
    document.write(html);
    if (first) new ResizeObserver(reportHeight).observe(document.body);
  }
  close() { document.close(); }
}

// The shell's load event, if still to come, would fire in the page the first write opens.
if (document.readyState !== "complete") await new Promise(resolve => addEventListener("load", resolve, { once: true }));
const { port1, port2 } = new MessageChannel();
window.parent.postMessage("${INLINE_VIEW_HANDSHAKE}", "*", [port2]);
const host = newMessagePortRpcSession(port1, new Frame());

// send() settles its call here and returns a plain promise, so a handler that ignores it leaves
// nothing held on either end. A refused message still rejects it.
globalThis.agent = Object.freeze({
  send: async message => { await host.requestMessage(message); },
});

// A view's data files, read whole through the same reader as its images. A refused read rejects.
globalThis.embeds = Object.freeze({
  json: async source => await new Response((await host.readFile(source)).stream).json(),
  text: async source => await new Response((await host.readFile(source)).stream).text(),
});
`)}`

const themeStyle = ({ scheme, tokens }: InlineViewTheme) =>
  `:root { color-scheme: ${scheme}; ${Object.entries(tokens).map(([name, value]) => `${name}: ${value};`).join(' ')} }`

// The sandbox's head, with images also let in from where the bootstrap shows a pinned file's: an
// object URL of the frame's own, and the worktree:// address the view wrote, which the browser
// then gives up on by itself (see the bootstrap) rather than reporting the policy broken.
const SANDBOX_IMAGES = 'img-src data:;'
// Said at once, rather than every pinned image going unshown, should the sandbox's policy be reworded.
if (!SANDBOX_HEAD.includes(SANDBOX_IMAGES)) throw new Error('inlineViewFrame: the sandbox page no longer has the image policy a view’s frame widens.')
const FRAME_SANDBOX_HEAD = SANDBOX_HEAD.replace(SANDBOX_IMAGES, 'img-src data: blob: worktree:;')

// The head of both the shell and the view's page: the sandbox, the theme, and what fits the view
// into the answer. The body's padding keeps a child's margin inside the measured height and focus
// rings inside the frame, which the block widens to match; its own formatting context keeps
// floats in. The text is the app's. A pinned file's image is no wider than the view, and as tall
// as that makes it, unless the view says otherwise.
const frameHead = (theme: InlineViewTheme) => `${FRAME_SANDBOX_HEAD}
  <style>
    ${themeStyle(theme)}
    html, body { margin: 0; height: auto; background: transparent; }
    body {
      display: flow-root; padding: 4px; color: var(--text-color-kumo-default);
      font: 14px/20px var(--font-sans); -webkit-font-smoothing: antialiased;
    }
    button, input, select, textarea { font: inherit; }
    code, kbd, pre, samp { font-family: var(--font-mono); }
    :where(img[data-blob-oid]) { max-width: 100%; }
    :where(img[data-blob-oid]:not([height])) { height: auto; }
  </style>`

/**
 * The page a view's frame loads first: its head and the bootstrap. The view's own page is written
 * over it once the bootstrap's handshake arrives (`InlineViewFrame.write`).
 */
export const inlineViewShell = (theme: InlineViewTheme): string => `<!DOCTYPE html>
<html>
<head>
  ${frameHead(theme)}
  <script type="module" src="${BOOTSTRAP_URL}"></script>
</head>
<body></body>
</html>`

/** The start of a view's page, which the frame's first `write` takes: all but what is in its body. */
export const inlineViewPageStart = (theme: InlineViewTheme): string => `<!DOCTYPE html>
<html>
<head>
  ${frameHead(theme)}
</head>
<body>
`
