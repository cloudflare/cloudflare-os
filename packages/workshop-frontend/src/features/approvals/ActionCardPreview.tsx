import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { CaretRightIcon } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { Overseer } from '@gadgets/workshop-shared/api'

type ActionCardTheme = {
  scheme: 'light' | 'dark'
  tokens: Record<string, string>
}

// Kumo CSS custom properties mirrored into gatekeeper approval card frames, matching
// `@gadgets/gatekeeper-kit/action-card` and `workshop-frontend-experimental/src/blocks/inlineViewFrame.ts`.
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

const MIN_HEIGHT = 24
const MAX_HEIGHT = 480
const INITIAL_HEIGHT = 120
const NONCE_BYTES = 16

function readActionCardTheme(): ActionCardTheme {
  const root = document.documentElement
  const style = getComputedStyle(root)
  return {
    scheme: root.dataset.mode === 'dark' ? 'dark' : 'light',
    tokens: Object.fromEntries(THEME_TOKENS.map(name => [name, style.getPropertyValue(name).trim()])),
  }
}

function randomNonce(): string {
  const bytes = new Uint8Array(NONCE_BYTES)
  crypto.getRandomValues(bytes)
  let raw = ''
  for (const byte of bytes) raw += String.fromCharCode(byte)
  return btoa(raw)
}

function themeCss(theme: ActionCardTheme): string {
  const vars = Object.entries(theme.tokens)
    .filter(([, value]) => value !== '')
    .map(([name, value]) => `${name}:${value};`)
    .join('')
  return `:root{color-scheme:${theme.scheme};${vars}}`
}

// Runs inside the card iframe under its per-mount CSP nonce. Captures `document.documentElement`
// synchronously in `<head>` so card markup (e.g. `<form name="body">`) cannot clobber it, reports
// rendered height via ResizeObserver, and applies live light/dark theme updates from the host.
const CARD_BOOTSTRAP_SCRIPT =
  '(()=>{const root=document.documentElement;let last=0;' +
  'const report=()=>{const h=Math.ceil(root.getBoundingClientRect().height);if(h>0&&h!==last){last=h;parent.postMessage({type:"action-card-height",height:h},"*");}};' +
  'addEventListener("message",e=>{if(e.source===parent&&e.data&&e.data.type==="action-card-theme"){root.style.colorScheme=e.data.scheme;const v=e.data.tokens||{};for(const k in v)root.style.setProperty(k,v[k]);last=0;report();}});' +
  'const start=()=>{new ResizeObserver(report).observe(root);report();};' +
  'if(document.readyState==="loading"){addEventListener("DOMContentLoaded",start,{once:true});}else{start();}})();'

/**
 * Builds the `srcdoc` HTML document for a gatekeeper-authored static approval card. A per-mount
 * CSP nonce allows only the host resize/theme bootstrap while blocking gatekeeper scripts, inline
 * event handlers, network requests, forms, popups, and child frames.
 */
export function actionCardDocument(cardHtml: string, theme: ActionCardTheme, nonce = randomNonce()): string {
  const csp =
    `default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; ` +
    `form-action 'none'; base-uri 'none'; connect-src 'none'; frame-src 'none'; object-src 'none';`
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<style>${themeCss(theme)}*,*::before,*::after{box-sizing:border-box}` +
    'html,body{margin:0;padding:0;height:auto;background:transparent}' +
    'body{display:flow-root;font:14px/20px var(--font-sans,system-ui,-apple-system,sans-serif);color:var(--text-color-kumo-default);-webkit-font-smoothing:antialiased}' +
    'code,pre{font-family:var(--font-mono,ui-monospace,monospace)}' +
    '</style>' +
    `<script nonce="${nonce}">${CARD_BOOTSTRAP_SCRIPT}</script>` +
    `</head><body>${cardHtml}</body></html>`
  )
}

function subscribeThemeMode(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] })
  return () => observer.disconnect()
}

function readThemeMode(): string {
  return document.documentElement.dataset.mode ?? ''
}

/**
 * Renders a trusted gatekeeper-authored static HTML approval preview inside an opaque-origin,
 * script-free (per-mount nonced CSP), Kumo-themed iframe that auto-resizes to its content height.
 */
export function ActionCardFrame({ html, title }: { html: string; title: string }) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(INITIAL_HEIGHT)
  const mode = useSyncExternalStore(subscribeThemeMode, readThemeMode, () => '')
  // Build srcDoc once per HTML payload; live theme switches sync over postMessage without reload.
  const srcDoc = useMemo(() => actionCardDocument(html, readActionCardTheme()), [html])

  const syncTheme = () => {
    const win = iframeRef.current?.contentWindow
    if (!win) return
    const theme = readActionCardTheme()
    win.postMessage({ type: 'action-card-theme', scheme: theme.scheme, tokens: theme.tokens }, '*')
  }

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow || event.origin !== 'null') return
      const data: unknown = event.data
      if (typeof data !== 'object' || data === null || !('type' in data) || !('height' in data)) return
      if (data.type !== 'action-card-height' || typeof data.height !== 'number' || !Number.isFinite(data.height)) return
      const clamped = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.ceil(data.height)))
      setHeight(clamped)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  useEffect(() => {
    syncTheme()
  }, [mode, srcDoc])

  return (
    <iframe
      ref={iframeRef}
      srcDoc={srcDoc}
      title={title}
      sandbox="allow-scripts"
      onLoad={syncTheme}
      className="block w-full border-0"
      style={{ height }}
    />
  )
}

// Per-overseer cache for on-demand `renderActionCard(actionId)` calls. Weakly keyed by the
// overseer stub so reconnecting or opening another workspace automatically starts fresh, and
// rejections are evicted immediately so Try again always retries.
const cardCacheByOverseer = new WeakMap<object, Map<number, Promise<string | null>>>()

/**
 * Fetches and caches the on-demand gatekeeper HTML card for pending `actionId` on `overseer`.
 * Returns `null` when the overseer stub lacks `renderActionCard` (for example in legacy test
 * harnesses) or when the action has no card. Rejections are evicted so callers can retry.
 */
export function renderActionCardFor(overseer: RpcStub<Overseer>, actionId: number): Promise<string | null> {
  if (typeof overseer.renderActionCard !== 'function') {
    return Promise.resolve(null)
  }
  let perAction = cardCacheByOverseer.get(overseer)
  if (!perAction) {
    perAction = new Map()
    cardCacheByOverseer.set(overseer, perAction)
  }
  const existing = perAction.get(actionId)
  if (existing) return existing
  const reading = Promise.resolve(overseer.renderActionCard(actionId)).then(html => {
    if (typeof html !== 'string') return null
    const trimmed = html.trim()
    return trimmed === '' ? null : trimmed
  })
  perAction.set(actionId, reading)
  reading.catch(() => {
    if (perAction.get(actionId) === reading) perAction.delete(actionId)
  })
  return reading
}

type CardState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; html: string }
  | { status: 'none' }
  | { status: 'failed'; message: string }

/**
 * Wraps a pending approval's verbatim request (`exactRequest`) with its on-demand gatekeeper HTML
 * preview when `active` is true (pending, non-creation, unrestricted, and open on screen).
 *
 * When the gatekeeper returns `null` or `active` is false, renders `exactRequest` directly with
 * zero extra chrome. When a card renders, `exactRequest` tucks behind an `Exact request` toggle.
 * If rendering rejects, shows an inline error with `Try again` (preserving keyboard focus) while
 * keeping `exactRequest` visible so approval is never blocked.
 */
export function ActionCardPreview({
  actionId,
  title,
  active,
  loadActionCard,
  exactRequest,
  className,
}: {
  actionId: number
  title: string
  active: boolean
  loadActionCard?: (actionId: number) => Promise<string | null>
  exactRequest: ReactNode
  className?: string
}) {
  const [state, setState] = useState<CardState>({ status: 'idle' })
  const [attempt, setAttempt] = useState(0)
  const [showExact, setShowExact] = useState(false)
  const retryFocusedRef = useRef(false)
  const exactTriggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!active || !loadActionCard) {
      setState(prev => (prev.status === 'idle' ? prev : { status: 'idle' }))
      return
    }
    let cancelled = false
    setState({ status: 'loading' })
    void loadActionCard(actionId).then(
      html => {
        if (cancelled) return
        setState(html ? { status: 'ready', html } : { status: 'none' })
      },
      (error: unknown) => {
        if (cancelled) return
        const message = error instanceof Error && error.message ? error.message : 'Couldn’t load preview.'
        setState({ status: 'failed', message })
      },
    )
    return () => {
      cancelled = true
    }
  }, [actionId, active, loadActionCard, attempt])

  const showError = active && state.status === 'failed'
  useLayoutEffect(() => {
    if (!showError && retryFocusedRef.current) {
      retryFocusedRef.current = false
      exactTriggerRef.current?.focus()
    }
  }, [showError])

  if (!active || !loadActionCard || state.status === 'idle' || state.status === 'none') {
    return <>{exactRequest}</>
  }

  if (state.status === 'loading') {
    return <>{exactRequest}</>
  }

  if (state.status === 'failed') {
    return (
      <div className={className ? `space-y-2 ${className}` : 'space-y-2'}>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-kumo-tint px-3 py-2 text-[12.5px] leading-4 text-kumo-subtle">
          <p className="m-0 min-w-0 flex-1">{state.message}</p>
          <button
            type="button"
            onClick={() => setAttempt(n => n + 1)}
            onFocus={() => { retryFocusedRef.current = true }}
            onBlur={() => { retryFocusedRef.current = false }}
            className="cursor-pointer rounded-md px-2 py-1 text-[12px] font-medium text-kumo-default hover:bg-kumo-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
          >
            Try again
          </button>
        </div>
        {exactRequest}
      </div>
    )
  }

  return (
    <div className={className ? `space-y-2 ${className}` : 'space-y-2'}>
      <ActionCardFrame html={state.html} title={title} />
      <div>
        <button
          ref={exactTriggerRef}
          type="button"
          aria-expanded={showExact}
          onClick={() => setShowExact(open => !open)}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-[12px] leading-4 text-kumo-inactive hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
        >
          <span>Exact request</span>
          <CaretRightIcon
            size={11}
            weight="bold"
            aria-hidden="true"
            className={`transition-transform duration-150 ${showExact ? 'rotate-90' : ''}`}
          />
        </button>
        {showExact && <div className="mt-1.5">{exactRequest}</div>}
      </div>
    </div>
  )
}
