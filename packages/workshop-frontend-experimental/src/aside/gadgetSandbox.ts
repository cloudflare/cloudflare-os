// A gadget's UI runs in a page of its own, in a frame sandboxed with no origin, that can load
// nothing and reach nothing but the app, over a port it posts. Ported from workshop-frontend's
// `GadgetUI` and `sandboxDocument`, which explain more; the bundle is turned into modules by the
// shared `prepareUiPage`, which an export builds its page from too.
import { RpcTarget } from 'capnweb'
import { MAX_FOCUS_ANCHOR_LENGTH, MAX_FOCUS_CONTEXT_LENGTH, MAX_FOCUS_LABEL_LENGTH, type ConsoleLogEvent, type GadgetFocus, type GadgetHost, type UiBundle } from '@gadgets/workshop-shared/api'
import { prepareUiPage, uiModuleKey } from '@gadgets/workshop-shared/ui-page'
import { CAPNWEB_MODULE_URL, SANDBOX_HEAD } from '@/components/sandboxPage'

/** What the gadget's page posts with the port it is to be connected through. */
export const HANDSHAKE_MESSAGE = 'handshake'

const MISSING_MAIN = "client.js's default export has no main() function. Start the UI with `export default { main(gadget) { ... } }`."

// The runtime, a module placed before the gadget's own, so that what it sets up is there first.
// It connects to the app, whose root (`GadgetFrameRoot`) has the gadget's server side and the
// app as its host. A UI of modules is started by `main(gadget, host)` on client.js's default
// export, and the two stay in the runtime's scope; a legacy client.js gets them as globals. It
// passes on console calls, uncaught errors, Escape, where the pointer is and when the page is used,
// and blocks popups.
const runtimeUrl = (callsMain: boolean) => `data:text/javascript;charset=utf-8,${encodeURIComponent(String.raw`import { RpcTarget, RpcStub, newMessagePortRpcSession } from "${CAPNWEB_MODULE_URL}";

let root, gadget, host;
{
  let {port1, port2} = new MessageChannel();
  window.parent.postMessage("${HANDSHAKE_MESSAGE}", "*", [port2]);
  root = newMessagePortRpcSession(port1);
  gadget = root.gadget;
  host = root.host;
}

let notify = call => { call.then(() => {}, () => {}); };
${callsMain ? '' : `
globalThis.gadget = gadget;
globalThis.RpcTarget = RpcTarget;
globalThis.RpcStub = RpcStub;
`}
// A call the gadget's restart cut short fails with an error marked gadgetRestart. It says nothing
// about the gadget's code, so it is not reported: the app sees the error on its way here, and
// connects the gadget again (GadgetServer).
let restarted = value => value instanceof Error && value.gadgetRestart === true;

for (let level of ['debug', 'info', 'log', 'warn', 'error']) {
  let original = console[level];
  console[level] = (...args) => {
    original.apply(console, args);
    if (args.some(restarted)) return;
    try {
      let message = args.map(arg => {
        if (typeof arg === 'string') return arg;
        // As JSON, an Error is only its own properties, without its message.
        if (arg instanceof Error) return String(arg);
        try { return JSON.stringify(arg); }
        catch { return String(arg); }
      });
      notify(root.reportConsole(level, message));
    } catch {};
  };
}

const blockedOpen = () => {
  console.error('window.open() is disabled in Gadget UIs. Use a link with target="_blank" instead.');
  return null;
};
window.open = blockedOpen;
globalThis.open = blockedOpen;
try {
  Window.prototype.open = blockedOpen;
} catch {}

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') notify(root.escape());
}, true);

// Says when someone uses the page, which the calls its code makes cannot: it may call on its own.
for (let type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, () => notify(root.used()), true);
}

// Where the pointer is, at most once a frame, as the app sees nothing of it over the frame.
let pointerY, pointerQueued = false;
window.addEventListener('pointermove', (event) => {
  pointerY = Math.round(event.clientY);
  if (pointerQueued) return;
  pointerQueued = true;
  requestAnimationFrame(() => {
    pointerQueued = false;
    notify(root.pointerAt(pointerY));
  });
}, { capture: true, passive: true });

window.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  const anchor = event.target.closest('a[href][target]');
  if (!anchor || anchor.target.toLowerCase() !== '_blank') return;
  const rel = new Set((anchor.getAttribute('rel') || '').split(/\s+/).filter(Boolean));
  rel.add('noopener');
  anchor.setAttribute('rel', Array.from(rel).join(' '));
}, true);

let reportError = (message, at) => notify(root.reportConsole('error', message, at));
window.addEventListener('error', (event) => {
  if (event instanceof ErrorEvent) {
    if (restarted(event.error)) return;
    reportError(['Uncaught', event.error?.stack || event.message],
        { url: event.filename, line: event.lineno, column: event.colno });
  } else if (event.target instanceof HTMLScriptElement) {
    reportError(['Failed to load script'], { url: event.target.src });
  }
}, true);
window.addEventListener('unhandledrejection', (event) => {
  let reason = event.reason;
  if (restarted(reason)) return;
  reportError(['Unhandled promise rejection:', reason?.stack || String(reason)]);
});
${callsMain ? `
import(${JSON.stringify(uiModuleKey('client.js'))}).then(entry => {
  let main = entry.default?.main;
  if (typeof main !== 'function') {
    reportError([${JSON.stringify(MISSING_MAIN)}]);
    return;
  }
  return main.call(entry.default, gadget, host);
}, () => {});
` : ''}
//# sourceURL=gadget-runtime.js`)}`
const LEGACY_RUNTIME_URL = runtimeUrl(false)
const MAIN_RUNTIME_URL = runtimeUrl(true)

/** A gadget's UI as a page for its frame, and each of its modules' paths, to name where a log came from. */
export type GadgetPage = { html: string; pathsByUrl: ReadonlyMap<string, string> }

// Tells the gadget's code it runs as a snapshot (`globalThis.gadgetRenderMode`), before any of it does.
const SNAPSHOT_MODE_URL = `data:text/javascript;charset=utf-8,${encodeURIComponent('globalThis.gadgetRenderMode = "snapshot";')}`

/**
 * The page a gadget's UI runs in, inside a frame with scripts and nothing else allowed. A
 * snapshot's (`renderMode`) tells its code so, as `globalThis.gadgetRenderMode`, which is unset live.
 */
export const gadgetPage = (bundle: UiBundle, renderMode?: 'snapshot'): GadgetPage => {
  const page = prepareUiPage(bundle, CAPNWEB_MODULE_URL)
  return {
    html: `<!DOCTYPE html>
<html>
<head>
  ${SANDBOX_HEAD}
  <script type="importmap">${page.importMap}</script>
</head>
<body>
  ${renderMode ? `<script type="module" src="${SNAPSHOT_MODE_URL}"></script>` : ''}
  <script type="module" src="${page.callsMain ? MAIN_RUNTIME_URL : LEGACY_RUNTIME_URL}"></script>
  <script type="module" src="${page.entryUrl}"></script>
</body>
</html>`,
    pathsByUrl: page.pathsByUrl,
  }
}

/** Where in the page a console call or an uncaught error happened, as the browser said. */
export type ConsoleLocation = { url?: string; line?: number; column?: number }

/** What the page's runtime tells the app, apart from what the gadget's own code calls. */
export type FrameEvents = {
  reportConsole(level: ConsoleLogEvent['level'], message: string[], at?: ConsoleLocation): void
  escape(): void
  /** The pointer moved over the page, to `y` pixels below its top. */
  pointerAt(y: number): void
  /** Someone used the page: a press of the pointer, or of a key. */
  used?(): void
}

/**
 * How a gadget's page is sent to a spot, as the page registered it with its host: a stub, which is
 * the host's only for the call it came in, so that keeping it is duplicating it. It answers false
 * where the anchor no longer names a spot.
 */
export type NavigateStub = { (anchor: string): unknown; dup(): NavigateStub; [Symbol.dispose](): void }

/** What one page's host passes on, once what it was called with has been checked. */
export type HostEvents = {
  /** Where the user is in the page, or null for nowhere more than the gadget itself. */
  reportFocus(focus: GadgetFocus | null): void
  /** Settled once the page has been sent to the spot it is to start at, where there is one. */
  onNavigate(navigate: NavigateStub): Promise<void>
  /** Says why a call was ignored, to whoever writes the gadget and to its agent, which reads its page's console. */
  reportProblem(message: string): void
  openAgentChat(chatToken: string): Promise<void>
}

/** Why what a page reported as its focus cannot be taken, or nothing where it can. */
export const focusProblem = (focus: unknown): string | undefined => {
  if (focus === null) return undefined
  if (typeof focus !== 'object' || Array.isArray(focus)) return 'it is not a GadgetFocus object or null'
  const { anchor, label, context } = focus as Record<string, unknown>
  if (typeof anchor !== 'string') return 'its anchor is not a string'
  if (anchor.length > MAX_FOCUS_ANCHOR_LENGTH) return `its anchor is longer than ${MAX_FOCUS_ANCHOR_LENGTH} characters`
  if (typeof label !== 'string') return 'its label is not a string'
  if (label.length > MAX_FOCUS_LABEL_LENGTH) return `its label is longer than ${MAX_FOCUS_LABEL_LENGTH} characters`
  if (context !== undefined && typeof context !== 'string') return 'its context is not a string'
  if (context !== undefined && context.length > MAX_FOCUS_CONTEXT_LENGTH) return `its context is longer than ${MAX_FOCUS_CONTEXT_LENGTH} characters`
  return undefined
}

/**
 * The app, as a gadget's page sees it (`GadgetHost`): one for each page. The page is not trusted
 * and nothing checks what it sends here, so each call is checked by hand, and one that cannot be
 * taken is dropped, saying why in the page's console.
 */
export class WorkshopGadgetHost extends RpcTarget implements GadgetHost {
  constructor(private readonly events: HostEvents) {
    super()
  }

  reportFocus(focus: unknown): void {
    const problem = focusProblem(focus)
    if (problem !== undefined) return this.events.reportProblem(`host.reportFocus() ignored a focus because ${problem}.`)
    if (focus === null) return this.events.reportFocus(null)
    // Copied, so that nothing but the three fields goes any further.
    const { anchor, label, context } = focus as GadgetFocus
    this.events.reportFocus(context === undefined ? { anchor, label } : { anchor, label, context })
  }

  async onNavigate(navigate: unknown): Promise<void> {
    // A stub is callable, whatever it reaches.
    if (typeof navigate !== 'function') return this.events.reportProblem('host.onNavigate() ignored a registration that is not a function.')
    await this.events.onNavigate(navigate as NavigateStub)
  }

  async openAgentChat(chatToken: string): Promise<void> {
    if (typeof chatToken !== 'string') throw new TypeError('chatToken must be a string.')
    await this.events.openAgentChat(chatToken)
  }
}

/**
 * What the page's one connection to the app reaches: the gadget's server side and the app, through
 * the same session, so that what one passes the other never goes through the page; and what the
 * runtime reports, which the gadget's code is not handed.
 */
export class GadgetFrameRoot extends RpcTarget {
  constructor(
    private readonly server: unknown,
    private readonly appHost: GadgetHost,
    private readonly events: FrameEvents,
  ) {
    super()
  }

  get gadget() {
    return this.server
  }

  get host() {
    return this.appHost
  }

  reportConsole(level: unknown, message: unknown, at?: unknown) {
    // Checked, as the page could send anything.
    if (!['debug', 'info', 'log', 'warn', 'error'].includes(level as string) || !Array.isArray(message)) return
    const where = at && typeof at === 'object' ? (at as ConsoleLocation) : undefined
    this.events.reportConsole(level as ConsoleLogEvent['level'], message.map(String), where)
  }

  escape() {
    this.events.escape()
  }

  pointerAt(y: unknown) {
    if (typeof y === 'number' && Number.isFinite(y)) this.events.pointerAt(y)
  }

  used() {
    this.events.used?.()
  }
}

/**
 * Where a log came from, as a module's path and line: a module of the gadget's is named by its
 * path, and anything else that is a data: URL, which can be long, by its start.
 */
export const logLocation = (at: ConsoleLocation | undefined, pathsByUrl: ReadonlyMap<string, string>) => {
  if (!at?.url) return undefined
  const path = pathsByUrl.get(at.url) ?? (at.url.startsWith('data:') ? `${at.url.slice(0, 40)}…` : at.url)
  return at.line ? `${path}:${at.line}:${at.column}` : path
}
