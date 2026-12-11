import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { RpcStub, RpcTarget, newMessagePortRpcSession } from 'capnweb'
import { ResourceConfiguratorFrame, ResourceConfiguratorHost, ResourceConfiguratorIframe } from '@gadgets/workshop-shared/gatekeeper'
import { createRateLimitedCapability } from './rateLimitedCapability'
import { useTheme } from './ThemeContext'
import { forwardTrustedFrameError } from './errorReporting'

// Upper bound on the height a frame may claim. A taller form than the window shows is scrolled with
// the modal, the iframe clipped to its scroll area or the window; the bound only stops a broken
// frame from claiming an absurd height.
const MAX_CONFIGURATOR_HEIGHT = 4000
const MIN_CONFIGURATOR_HEIGHT = 80
// How far past its layout an open popup may paint unclipped: the runtime's popups are at most 240px
// tall and sit just below their field. Anything taller is the form itself, which stays clipped.
const MAX_POPUP_OVERFLOW = 320
// Cap on each scroll delta forwarded from the iframe, so a misbehaving iframe can't post
// extreme values to scroll-jack the host modal.
const SCROLL_FORWARD_MAX_DELTA = 1000
const COLLECT_VALUES_TIMEOUT_MS = 5000

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

class ResourceConfiguratorHostImpl extends RpcTarget implements ResourceConfiguratorHost {
  readonly #gatekeeper: RpcStub<RpcTarget>
  #ensuringResources = false

  constructor(
    configurator: any,
    private readonly onResize: (height: number, layoutHeight: number) => void,
    private readonly onSelectionReady: (ready: boolean) => void,
    private readonly onScroll: (deltaX: number, deltaY: number) => void,
    private readonly getInitialResourceImpl: () => { resourceUrl: string; resourceUrlPattern: string } | null,
    private readonly getEnsureResources: () => ((resourceUrlPatterns: string[]) => Promise<boolean>) | undefined,
    private readonly getAcceptedResourceUrlPatternsImpl: () => readonly string[],
  ) {
    super()
    // The configurator form is short-lived, so a burst past the per-minute cap is always a bug:
    // reject rather than throttle. (No resume timer is created in reject mode, so no dispose needed.)
    this.#gatekeeper = createRateLimitedCapability(configurator, {
      maxConcurrency: 4,
      maxCallsPerMinute: 120,
      maxPendingCalls: 32,
      onRateLimit: 'reject',
      label: 'Resource configurator',
    }).capability
  }

  get gatekeeper(): RpcStub<RpcTarget> {
    return this.#gatekeeper
  }

  async getInitialResource(): Promise<{ resourceUrl: string; resourceUrlPattern: string } | null> {
    return this.getInitialResourceImpl()
  }

  async getAcceptedResourceUrlPatterns(): Promise<string[]> {
    return [...this.getAcceptedResourceUrlPatternsImpl()]
  }

  resize(height: number, layoutHeight: number): void {
    this.onResize(height, layoutHeight)
  }

  setSelectionReady(ready: boolean): void {
    this.onSelectionReady(ready)
  }

  forwardScroll(deltaX: number, deltaY: number): void {
    this.onScroll(deltaX, deltaY)
  }

  // One request at a time: each may open a consent pop-up, and a second would replace the first's.
  async ensureResources(resourceUrlPatterns: string[]): Promise<boolean> {
    const ensureResources = this.getEnsureResources()
    if (!ensureResources) throw new Error('This configurator cannot request access here.')
    if (this.#ensuringResources) throw new Error('An access request is already in progress.')
    this.#ensuringResources = true
    try {
      return await ensureResources(resourceUrlPatterns)
    } finally {
      this.#ensuringResources = false
    }
  }
}

export default function SandboxedResourceConfigurator({
  frame,
  topOffset = 0,
  onCollectResourceUrlChange,
  onSelectionReadyChange,
  onEnsureResources,
  initialResourceUrl,
  resourceUrlPattern,
  acceptedResourceUrlPatterns,
}: {
  frame: ResourceConfiguratorFrame,
  topOffset?: number,
  onCollectResourceUrlChange?: (collect: (() => Promise<string>) | null) => void,
  onSelectionReadyChange?: (ready: boolean | null) => void,
  /**
   * Serves the configurator's `ensureResources` requests for the account it was started on. Absent,
   * those requests are refused.
   */
  onEnsureResources?: (resourceUrlPatterns: string[]) => Promise<boolean>,
  /**
   * When set, the configurator opens pre-filled to this concrete resource URL (e.g. supplied by an
   * AI agent's connection request). `resourceUrlPattern` is this resource's pattern, used by the
   * iframe runtime's fallback URL->values extraction.
   */
  initialResourceUrl?: string,
  resourceUrlPattern?: string,
  /** The resource types the caller will accept a URL of (see `getAcceptedResourceUrlPatterns`). */
  acceptedResourceUrlPatterns: readonly string[],
}) {
  const { resolvedThemeMode } = useTheme()
  const placeholderRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const rpcSessionRef = useRef<{ [Symbol.dispose]?(): void } | null>(null)
  const iframeRpcRef = useRef<RpcStub<ResourceConfiguratorIframe> | null>(null)
  // The configurator stub is an arbitrary gatekeeper-defined capability: its method shape is
  // unknown to Workshop, so we treat it as `any` and let Cap'n Web carry calls through.
  const configuratorRef = useRef<any>(null)
  const iframeConnectedRef = useRef(false)
  const iframeInvalidatedRef = useRef(false)
  const iframeLoadCountRef = useRef(0)
  const pendingScrollRef = useRef({ x: 0, y: 0 })
  const scrollFrameRef = useRef<number | null>(null)
  const [height, setHeight] = useState(MIN_CONFIGURATOR_HEIGHT)
  const [layoutHeight, setLayoutHeight] = useState(MIN_CONFIGURATOR_HEIGHT)
  const [frameRect, setFrameRect] = useState<{ top: number, left: number, width: number } | null>(null)
  const [clipInsets, setClipInsets] = useState<{ top: number, right: number, bottom: number, left: number } | null>(null)
  const heightRef = useRef(MIN_CONFIGURATOR_HEIGHT)
  heightRef.current = height
  const layoutHeightRef = useRef(MIN_CONFIGURATOR_HEIGHT)
  layoutHeightRef.current = layoutHeight
  const topOffsetRef = useRef(topOffset)
  topOffsetRef.current = topOffset
  configuratorRef.current = frame.ui
  const onEnsureResourcesRef = useRef(onEnsureResources)
  onEnsureResourcesRef.current = onEnsureResources
  // Resource to pre-fill the configurator with, read lazily when the iframe connects.
  const initialResourceRef = useRef<{ resourceUrl: string; resourceUrlPattern: string } | null>(null)
  initialResourceRef.current = (initialResourceUrl && resourceUrlPattern)
    ? { resourceUrl: initialResourceUrl, resourceUrlPattern }
    : null
  const acceptedResourceUrlPatternsRef = useRef(acceptedResourceUrlPatterns)
  acceptedResourceUrlPatternsRef.current = acceptedResourceUrlPatterns

  // Cached scroll ancestor of the placeholder. We rediscover it lazily because the modal DOM is
  // stable for the lifetime of the configurator, so walking up via getComputedStyle on every event is
  // wasted work.
  const scrollAncestorRef = useRef<HTMLElement | null>(null)
  const findScrollAncestor = (): HTMLElement | null => {
    if (scrollAncestorRef.current && scrollAncestorRef.current.isConnected) return scrollAncestorRef.current
    let node = placeholderRef.current?.parentElement ?? null
    while (node && node !== document.documentElement) {
      const cs = getComputedStyle(node)
      if (cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowY === 'hidden') {
        scrollAncestorRef.current = node
        return node
      }
      node = node.parentElement
    }
    scrollAncestorRef.current = null
    return null
  }

  // What clips the iframe: the nearest scrollable ancestor (typically the modal's scroll area). In
  // normal viewports the modal grows tall enough that no clipping is needed, but when the viewport is
  // too short for the modal to fully expand, the inner scroll-area takes over and the clip prevents
  // the iframe from rendering over the modal's footer. With no such ancestor the window bounds it, so
  // a frame's claimed height can never cover the page.
  const clipBounds = () => findScrollAncestor()?.getBoundingClientRect()
    ?? { top: 0, right: window.innerWidth, bottom: window.innerHeight, left: 0 }

  // Whether the layout's end is in view: only then may a popup extend past `bounds`.
  const layoutEndShows = (bounds: { bottom: number }, visualTop: number) =>
    visualTop + layoutHeightRef.current <= bounds.bottom + 1

  // What the iframe is told so floating popups fit what shows of them: where it is, and the edges it
  // is clipped at (see the clip in `updateFrameRect`).
  const viewportWithin = (bounds: { top: number, bottom: number }, visualTop: number) => ({
    top: visualTop,
    height: layoutEndShows(bounds, visualTop) ? window.innerHeight : Math.min(bounds.bottom, window.innerHeight),
    visibleTop: Math.max(0, bounds.top),
  })

  // rAF-batched recompute. Scroll events fire at native rate; we coalesce to one update per frame
  // and skip setState when nothing changed to avoid forcing a re-render on every wheel tick.
  const updateScheduledRef = useRef(false)
  const lastFrameRectRef = useRef<{ top: number, left: number, width: number } | null>(null)
  const lastViewportRef = useRef<{ top: number, height: number, visibleTop: number } | null>(null)
  const lastClipRef = useRef<{ top: number, right: number, bottom: number, left: number } | null>(null)
  const updateFrameRect = () => {
    if (updateScheduledRef.current) return
    updateScheduledRef.current = true
    requestAnimationFrame(() => {
      updateScheduledRef.current = false
      const placeholder = placeholderRef.current
      const rect = placeholder?.getBoundingClientRect()
      if (!placeholder || !rect) return

      const visualTop = rect.top + topOffsetRef.current
      const nextRect = { top: visualTop, left: rect.left, width: rect.width }
      const prevRect = lastFrameRectRef.current
      const rectChanged = !prevRect
        || prevRect.top !== nextRect.top
        || prevRect.left !== nextRect.left
        || prevRect.width !== nextRect.width
      if (rectChanged) {
        lastFrameRectRef.current = nextRect
        setFrameRect(nextRect)
      }

      const bounds = clipBounds()

      // The window's height may change alone, as when Android's on-screen keyboard opens.
      const viewport = viewportWithin(bounds, visualTop)
      const prevViewport = lastViewportRef.current
      const viewportChanged = prevViewport?.top !== viewport.top
        || prevViewport.height !== viewport.height
        || prevViewport.visibleTop !== viewport.visibleTop
      if (viewportChanged && iframeConnectedRef.current) {
        lastViewportRef.current = viewport
        iframeRpcRef.current?.updateViewport(viewport.top, viewport.height, viewport.visibleTop)
      }

      // A popup reaching past the frame's layout (the iframe is taller than it) may extend past the
      // modal, as a native dropdown does, but only while the layout's end is in view, only by a
      // popup's worth, and never past the window: otherwise what lies past the scroll area is the
      // rest of the form, which stays clipped.
      const layoutEnd = visualTop + layoutHeightRef.current
      const popupOpen = heightRef.current > layoutHeightRef.current + 8 && layoutEndShows(bounds, visualTop)
      const visibleEnd = popupOpen
        ? Math.min(layoutEnd + MAX_POPUP_OVERFLOW, bounds.bottom + MAX_POPUP_OVERFLOW, window.innerHeight)
        : bounds.bottom
      const nextClip = {
        top: Math.max(0, bounds.top - visualTop),
        right: Math.max(0, (rect.left + rect.width) - bounds.right),
        bottom: Math.max(0, (visualTop + heightRef.current) - visibleEnd),
        left: Math.max(0, bounds.left - rect.left),
      }
      const prevClip = lastClipRef.current
      const clipChanged = !prevClip
        || prevClip.top !== nextClip.top
        || prevClip.right !== nextClip.right
        || prevClip.bottom !== nextClip.bottom
        || prevClip.left !== nextClip.left
      if (clipChanged) {
        lastClipRef.current = nextClip
        setClipInsets(nextClip)
      }
    })
  }

  const connectIframe = (port: MessagePort) => {
    if (iframeConnectedRef.current) {
      iframeInvalidatedRef.current = true
      port.close()
      iframeRpcRef.current?.[Symbol.dispose]?.()
      iframeRpcRef.current = null
      rpcSessionRef.current?.[Symbol.dispose]?.()
      rpcSessionRef.current = null
      return
    }
    if (iframeInvalidatedRef.current) return
    if (!configuratorRef.current) {
      port.close()
      return
    }
    rpcSessionRef.current?.[Symbol.dispose]?.()
    const iframe = newMessagePortRpcSession<ResourceConfiguratorIframe>(port, new ResourceConfiguratorHostImpl(
      configuratorRef.current,
      (nextHeight, nextLayoutHeight) => {
        if (!Number.isFinite(nextHeight)) return
        setHeight(clamp(Math.ceil(nextHeight), MIN_CONFIGURATOR_HEIGHT, MAX_CONFIGURATOR_HEIGHT))
        const layoutHeight = Number.isFinite(nextLayoutHeight) ? nextLayoutHeight : nextHeight
        setLayoutHeight(clamp(Math.ceil(layoutHeight), MIN_CONFIGURATOR_HEIGHT, MAX_CONFIGURATOR_HEIGHT))
      },
      ready => onSelectionReadyChange?.(Boolean(ready)),
      (deltaX, deltaY) => applyForwardedScroll(
        clamp(Number(deltaX) || 0, -SCROLL_FORWARD_MAX_DELTA, SCROLL_FORWARD_MAX_DELTA),
        clamp(Number(deltaY) || 0, -SCROLL_FORWARD_MAX_DELTA, SCROLL_FORWARD_MAX_DELTA),
      ),
      () => initialResourceRef.current,
      () => onEnsureResourcesRef.current,
      () => acceptedResourceUrlPatternsRef.current,
    ))
    rpcSessionRef.current = iframe
    iframeRpcRef.current?.[Symbol.dispose]?.()
    iframeRpcRef.current = iframe.dup()
    const placeholderRect = placeholderRef.current?.getBoundingClientRect()
    if (placeholderRect) {
      const viewport = viewportWithin(clipBounds(), placeholderRect.top + topOffsetRef.current)
      lastViewportRef.current = viewport
      iframe.updateViewport(viewport.top, viewport.height, viewport.visibleTop)
    }
    iframeConnectedRef.current = true
  }

  const handleIframeLoad = () => {
    iframeLoadCountRef.current++
    if (iframeLoadCountRef.current > 1) {
      iframeInvalidatedRef.current = true
      iframeRpcRef.current?.[Symbol.dispose]?.()
      iframeRpcRef.current = null
      rpcSessionRef.current?.[Symbol.dispose]?.()
      rpcSessionRef.current = null
    }
  }

  const collectResourceUrl = () => {
    if (iframeInvalidatedRef.current) return Promise.reject(new Error('Configurator is no longer available.'))
    const iframe = iframeRpcRef.current
    if (!iframe || !iframeConnectedRef.current) return Promise.reject(new Error('Configurator is not ready.'))

    let timeout: number | null = null
    return Promise.race([
      iframe.collectResourceUrl(),
      new Promise<never>((_, reject) => {
        timeout = window.setTimeout(() => {
          reject(new Error('Configurator did not provide its resource URL. Please try again.'))
        }, COLLECT_VALUES_TIMEOUT_MS)
      }),
    ]).finally(() => {
      if (timeout !== null) window.clearTimeout(timeout)
    })
  }

  const applyForwardedScroll = (deltaX: number, deltaY: number) => {
    pendingScrollRef.current.x += deltaX
    pendingScrollRef.current.y += deltaY
    if (scrollFrameRef.current !== null) return
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null
      const deltaX = clamp(pendingScrollRef.current.x, -SCROLL_FORWARD_MAX_DELTA, SCROLL_FORWARD_MAX_DELTA)
      const deltaY = clamp(pendingScrollRef.current.y, -SCROLL_FORWARD_MAX_DELTA, SCROLL_FORWARD_MAX_DELTA)
      pendingScrollRef.current = { x: 0, y: 0 }
      if (deltaY === 0 && deltaX === 0) return
      const target = findScrollAncestor()
      if (target && target.scrollHeight > target.clientHeight) {
        target.scrollBy({ top: deltaY, left: deltaX })
      }
    })
  }

  useLayoutEffect(() => {
    iframeConnectedRef.current = false
    iframeInvalidatedRef.current = false
    iframeLoadCountRef.current = 0
    onSelectionReadyChange?.(null)
    iframeRpcRef.current?.[Symbol.dispose]?.()
    iframeRpcRef.current = null
    rpcSessionRef.current?.[Symbol.dispose]?.()
    rpcSessionRef.current = null
    scrollAncestorRef.current = null
    lastFrameRectRef.current = null
    lastViewportRef.current = null
    lastClipRef.current = null
    setHeight(MIN_CONFIGURATOR_HEIGHT)
    setLayoutHeight(MIN_CONFIGURATOR_HEIGHT)
    updateFrameRect()
  }, [frame.iframeHtml])

  useEffect(() => {
    onCollectResourceUrlChange?.(collectResourceUrl)
    return () => {
      onCollectResourceUrlChange?.(null)
    }
  }, [onCollectResourceUrlChange])

  useLayoutEffect(() => {
    updateFrameRect()
  }, [layoutHeight, height, topOffset])

  useEffect(() => {
    updateFrameRect()
    const update = () => updateFrameRect()
    const onResize = () => {
      updateFrameRect()
      if (iframeConnectedRef.current) {
        iframeRpcRef.current?.windowResized()
      }
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', update, true)
    }
  }, [])

  // Track the placeholder geometry while the modal finishes opening. The iframe is portaled with a
  // fixed width/left measured from the placeholder via getBoundingClientRect. When the configurator
  // mounts while the modal is still playing its open animation (e.g. the agent accept flow opens it
  // pre-seeded), getBoundingClientRect reflects the modal's transient transform (scale-in), so the
  // iframe is sized too narrow and would stay that way until something re-measures (a window resize
  // fixes it). A ResizeObserver can't catch this because CSS transforms don't change the observed
  // box size. Instead we re-measure each frame until the geometry is stable for a few frames (the
  // animation has settled) or a 1s cap elapses — which also makes the iframe track the modal as it
  // animates in.
  useEffect(() => {
    let raf = 0
    let stableFrames = 0
    let lastKey = ''
    const start = performance.now()
    const tick = () => {
      const rect = placeholderRef.current?.getBoundingClientRect()
      const key = rect ? `${Math.round(rect.width)}x${Math.round(rect.left)}x${Math.round(rect.top)}` : ''
      if (key && key === lastKey) stableFrames++
      else { stableFrames = 0; lastKey = key }
      updateFrameRect()
      if (stableFrames < 3 && performance.now() - start < 1000) {
        raf = requestAnimationFrame(tick)
      }
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [frame.iframeHtml])

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow || event.origin !== 'null') return
      if (iframeInvalidatedRef.current) return

      const frameWindow = iframeRef.current?.contentWindow
      if (frameWindow && forwardTrustedFrameError(
        event, frameWindow, { surface: 'configurator' },
      )) return

      if (event.data?.type === 'handshake' && event.ports?.[0]) {
        connectIframe(event.ports[0])
      }
    }

    window.addEventListener('message', handleMessage)
    return () => {
      window.removeEventListener('message', handleMessage)
      if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current)
      onSelectionReadyChange?.(null)
      iframeRpcRef.current?.[Symbol.dispose]?.()
      iframeRpcRef.current = null
      rpcSessionRef.current?.[Symbol.dispose]?.()
      rpcSessionRef.current = null
    }
  }, [])

  return (
    <>
      <div ref={placeholderRef} style={{ height: layoutHeight + topOffset }} />
      {frameRect && createPortal(<iframe
        ref={iframeRef}
        srcDoc={frame.iframeHtml}
        onLoad={handleIframeLoad}
        sandbox="allow-scripts"
        title="Resource configurator"
        scrolling="no"
        style={{
          position: 'fixed',
          top: frameRect.top,
          left: frameRect.left,
          zIndex: 2147483647,
          display: 'block',
          width: frameRect.width,
          height,
          clipPath: clipInsets
            ? `inset(${clipInsets.top}px ${clipInsets.right}px ${clipInsets.bottom}px ${clipInsets.left}px)`
            : undefined,
          border: 0,
          background: 'transparent',
          colorScheme: resolvedThemeMode,
          pointerEvents: 'auto',
        }}
      />, document.body)}
    </>
  )
}
