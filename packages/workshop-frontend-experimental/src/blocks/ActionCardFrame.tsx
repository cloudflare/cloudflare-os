import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowUpRight01Icon } from '@/components/icons'
import { readInlineViewTheme, type InlineViewTheme } from './inlineViewFrame'

export type ActionCardFrameProps = {
  /** Trusted gatekeeper-authored static HTML fragment (from `Gatekeeper.renderActionCard()`). */
  html: string
  /** Accessible name for the sandboxed iframe. */
  title: string
}

export type ResourceSidebarTileProps = {
  /** One-line summary of the change (e.g. "Replace text in tab Tab 1"). */
  headline: string
  /** Secondary label naming the document/item being previewed. */
  detail?: string
  /** Opens the resource preview beside the chat; absent renders a static non-interactive tile. */
  onOpen?: () => void
}

const MIN_HEIGHT = 24
const MAX_HEIGHT = 480

// Message tags shared between the host and the frame's nonced bootstrap.
const MSG_HEIGHT = 'action-card-height'
const MSG_THEME = 'action-card-theme'

const subscribeMode = (onChange: () => void) => {
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] })
  return () => observer.disconnect()
}
const readMode = () => document.documentElement.dataset.mode

const makeNonce = (): string => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const themeCss = ({ scheme, tokens }: InlineViewTheme) =>
  `:root { color-scheme: ${scheme}; ${Object.entries(tokens).map(([name, value]) => `${name}: ${value};`).join(' ')} }`

// Host-owned bootstrap running under the per-mount CSP nonce. Captures `document.documentElement`
// synchronously in `<head>` so card markup cannot clobber `document.body` (e.g. via `<form name="body">`)
// and runs no gatekeeper JavaScript. Deduplicates height posts to avoid animation resize floods.
const FRAME_BOOTSTRAP = `(() => {
  const root = document.documentElement;
  let last = 0;
  const report = () => {
    const h = Math.ceil(root.getBoundingClientRect().height);
    if (h > 0 && h !== last) {
      last = h;
      parent.postMessage({ type: "${MSG_HEIGHT}", height: h }, "*");
    }
  };
  addEventListener("message", (event) => {
    if (event.source !== parent || !event.data || event.data.type !== "${MSG_THEME}") return;
    const { scheme, tokens } = event.data.theme || {};
    if (scheme) root.style.colorScheme = scheme;
    if (tokens) {
      for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
    }
    last = 0;
    report();
  });
  const start = () => {
    new ResizeObserver(report).observe(root);
    report();
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();`

/**
 * Builds the opaque-origin `srcDoc` page for a gatekeeper's static `cardHtml`. Enforces a strict
 * per-mount CSP nonce so only the host's resize/theme bootstrap runs: gatekeeper scripts, inline
 * event handlers, network fetches, forms, objects, and nested frames are all blocked.
 */
export const actionCardDocument = (cardHtml: string, theme: InlineViewTheme, nonce = makeNonce()): string => `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'; connect-src 'none'; frame-src 'none'; object-src 'none';">
  <style>
    ${themeCss(theme)}
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; height: auto; background: transparent; }
    body {
      display: flow-root;
      color: var(--text-color-kumo-default);
      font: 14px/20px var(--font-sans);
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
    }
    code, kbd, pre, samp { font-family: var(--font-mono); }
  </style>
  <script nonce="${nonce}">${FRAME_BOOTSTRAP}</script>
</head>
<body>${cardHtml}</body>
</html>`

/**
 * Renders a gatekeeper-authored static HTML approval preview inside a Kumo-themed sandboxed frame.
 * Zero gatekeeper JavaScript executes inside the frame; height tracks content automatically and
 * light/dark theme tokens update live without reloading the document.
 */
export const ActionCardFrame = ({ html, title }: ActionCardFrameProps) => {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(MIN_HEIGHT)
  const mode = useSyncExternalStore(subscribeMode, readMode)

  // Build srcDoc per `html` change with a fresh CSP nonce; subsequent theme toggles update CSS
  // custom properties in place via postMessage without reloading the frame.
  const srcDoc = useMemo(() => actionCardDocument(html, readInlineViewTheme()), [html])

  const syncTheme = useCallback(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: MSG_THEME, theme: readInlineViewTheme() },
      '*',
    )
  }, [])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow || event.origin !== 'null') return
      const data = event.data as { type?: unknown; height?: unknown } | null
      if (data?.type !== MSG_HEIGHT) return
      if (typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0) {
        setHeight(Math.min(Math.max(Math.ceil(data.height), MIN_HEIGHT), MAX_HEIGHT))
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  useEffect(() => {
    syncTheme()
  }, [mode, syncTheme])

  return (
    <div className="min-w-0 overflow-hidden rounded-[14px]">
      <iframe
        ref={iframeRef}
        srcDoc={srcDoc}
        title={title}
        sandbox="allow-scripts"
        onLoad={syncTheme}
        className="block w-full border-0"
        style={{ height }}
      />
    </div>
  )
}

/**
 * Compact clickable summary tile inside an `ActionCard` for resources whose full live preview opens
 * beside the chat (`AsidePane` / `ConnectionPreview`), such as Google Docs, Sheets, and Slides.
 */
export const ResourceSidebarTile = ({ headline, detail, onOpen }: ResourceSidebarTileProps) => {
  const body = (
    <>
      <span
        aria-hidden="true"
        className="flex h-11 w-[34px] shrink-0 flex-col gap-[3px] rounded-[4px] bg-kumo-base px-[5px] py-1.5 ring-1 ring-inset ring-kumo-line"
      >
        <span className="block h-[2px] w-full rounded-full bg-kumo-subtle/40" />
        <span className="block h-[2px] w-4/5 rounded-full bg-kumo-success/75" />
        <span className="block h-[2px] w-full rounded-full bg-kumo-subtle/40" />
        <span className="block h-[2px] w-3/5 rounded-full bg-kumo-danger/70" />
        <span className="block h-[2px] w-full rounded-full bg-kumo-subtle/40" />
        <span className="block h-[2px] w-4/5 rounded-full bg-kumo-success/75" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-[13px]/4.5 text-kumo-subtle">
        <span className="truncate text-sm/5 font-medium text-kumo-default">{headline}</span>
        {detail && <span className="truncate">{detail}</span>}
      </span>
      {onOpen && (
        <ArrowUpRight01Icon
          aria-hidden="true"
          weight="bold"
          className="size-4 shrink-0 text-kumo-subtle group-hover:text-kumo-default"
        />
      )}
    </>
  )

  if (!onOpen) {
    return (
      <div className="flex items-center gap-2.5 rounded-[14px] bg-kumo-tint px-3 py-2.5">
        {body}
      </div>
    )
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full cursor-pointer items-center gap-2.5 rounded-[14px] bg-kumo-tint px-3 py-2.5 text-left hover:bg-kumo-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
    >
      {body}
    </button>
  )
}
