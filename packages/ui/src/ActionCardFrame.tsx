import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

export type ActionCardTheme = {
  scheme: 'light' | 'dark'
  tokens: Record<string, string>
}

export type ActionCardFrameProps = {
  /** Trusted gatekeeper-authored static HTML fragment (from `Gatekeeper.renderActionCard()`). */
  html: string
  /** Accessible name for the sandboxed iframe. */
  title: string
}

/**
 * Kumo CSS custom properties mirrored into gatekeeper approval card frames so cards match both
 * Workshop frontends in light and dark modes.
 */
export const ACTION_CARD_THEME_TOKENS = [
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

const MIN_HEIGHT = 24
const MAX_HEIGHT = 480

const MSG_HEIGHT = 'action-card-height'
const MSG_THEME = 'action-card-theme'

const subscribeMode = (onChange: () => void) => {
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] })
  return () => observer.disconnect()
}

const readMode = () => document.documentElement.dataset.mode ?? ''

const makeNonce = (): string => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** Reads the host document's current light/dark mode and Kumo CSS custom property values. */
export const readActionCardTheme = (): ActionCardTheme => {
  const root = document.documentElement
  const style = getComputedStyle(root)
  return {
    scheme: root.dataset.mode === 'dark' ? 'dark' : 'light',
    tokens: Object.fromEntries(ACTION_CARD_THEME_TOKENS.map((name) => [name, style.getPropertyValue(name).trim()])),
  }
}

const themeCss = ({ scheme, tokens }: ActionCardTheme) =>
  `:root { color-scheme: ${scheme}; ${Object.entries(tokens).filter(([, v]) => v !== '').map(([name, value]) => `${name}: ${value};`).join(' ')} }`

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
 * Builds the opaque-origin `srcDoc` page for a gatekeeper's static approval card HTML. Enforces a
 * per-mount CSP nonce so only the host's resize/theme bootstrap runs: gatekeeper scripts, inline
 * event handlers, network fetches, forms, objects, and nested frames are all blocked.
 */
export const actionCardDocument = (cardHtml: string, theme: ActionCardTheme, nonce = makeNonce()): string => `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'; connect-src 'none'; frame-src 'none'; object-src 'none';">
  <style>
    ${themeCss(theme)}
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; height: auto; background: transparent; }
    body {
      display: flow-root;
      color: var(--text-color-kumo-default);
      font: 14px/20px var(--font-sans, system-ui, -apple-system, sans-serif);
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
    }
    code, kbd, pre, samp { font-family: var(--font-mono, ui-monospace, monospace); }
  </style>
  <script nonce="${nonce}">${FRAME_BOOTSTRAP}</script>
</head>
<body>${cardHtml}</body>
</html>`

/**
 * Renders a gatekeeper-authored static HTML approval preview inside a Kumo-themed sandboxed frame.
 * Shared by classic and experimental Workshop UIs so containment, sizing, and theme sync stay
 * identical across both frontends.
 */
export const ActionCardFrame = ({ html, title }: ActionCardFrameProps) => {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(MIN_HEIGHT)
  const mode = useSyncExternalStore(subscribeMode, readMode, () => '')

  const srcDoc = useMemo(() => actionCardDocument(html, readActionCardTheme()), [html])

  const syncTheme = useCallback(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: MSG_THEME, theme: readActionCardTheme() },
      '*',
    )
  }, [])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow || event.origin !== 'null') return
      const data: unknown = event.data
      if (typeof data !== 'object' || data === null || !('type' in data) || !('height' in data)) return
      if (data.type !== MSG_HEIGHT || typeof data.height !== 'number' || !Number.isFinite(data.height) || data.height <= 0) return
      setHeight(Math.min(Math.max(Math.ceil(data.height), MIN_HEIGHT), MAX_HEIGHT))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  useEffect(() => {
    syncTheme()
  }, [mode, srcDoc, syncTheme])

  return (
    <iframe
      ref={iframeRef}
      title={title}
      sandbox="allow-scripts"
      srcDoc={srcDoc}
      onLoad={syncTheme}
      style={{ display: 'block', width: '100%', border: 0, height }}
    />
  )
}
