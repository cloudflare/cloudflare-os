import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { CaretRightIcon } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { Overseer } from '@gadgets/workshop-shared/api'
import { ActionCardFrame } from '@gadgets/ui/action-card-frame'

export { ActionCardFrame, actionCardDocument } from '@gadgets/ui/action-card-frame'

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
  | { status: 'failed'; message: string; retrying: boolean }

/**
 * Wraps a pending approval's verbatim request (`exactRequest`) with its on-demand gatekeeper HTML
 * preview when `active` is true (pending, non-creation, unrestricted, and open on screen).
 *
 * When the gatekeeper returns `null` or `active` is false, renders `exactRequest` directly with
 * zero extra chrome. When a card renders, `exactRequest` tucks behind an `Exact request` toggle.
 * If rendering rejects, shows an inline error with `Try again` (keeping the banner mounted during
 * retry and moving focus to `Exact request` once the card mounts) while keeping `exactRequest`
 * visible so approval is never blocked.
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
  const restoreFocusOnReadyRef = useRef(false)
  const retryButtonRef = useRef<HTMLButtonElement>(null)
  const exactTriggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!active || !loadActionCard) {
      setState(prev => (prev.status === 'idle' ? prev : { status: 'idle' }))
      return
    }
    let cancelled = false
    setState(prev =>
      prev.status === 'failed'
        ? { status: 'failed', message: prev.message, retrying: true }
        : { status: 'loading' },
    )
    void loadActionCard(actionId).then(
      html => {
        if (cancelled) return
        setState(html ? { status: 'ready', html } : { status: 'none' })
      },
      (error: unknown) => {
        if (cancelled) return
        const message = error instanceof Error && error.message ? error.message : 'Couldn’t load preview.'
        setState({ status: 'failed', message, retrying: false })
      },
    )
    return () => {
      cancelled = true
    }
  }, [actionId, active, loadActionCard, attempt])

  // If the user triggered Try again from the keyboard, hand focus to the newly mounted
  // `Exact request` button once the retry resolves to a card (or back to `Try again` if it fails
  // again), instead of dropping focus to `document.body`.
  useLayoutEffect(() => {
    if (!restoreFocusOnReadyRef.current) return
    if (state.status === 'ready') {
      restoreFocusOnReadyRef.current = false
      exactTriggerRef.current?.focus()
    } else if (state.status === 'failed' && !state.retrying) {
      restoreFocusOnReadyRef.current = false
      retryButtonRef.current?.focus()
    } else if (state.status === 'none' || state.status === 'idle') {
      restoreFocusOnReadyRef.current = false
    }
  }, [state])

  if (!active || !loadActionCard || state.status === 'idle' || state.status === 'none' || state.status === 'loading') {
    return <>{exactRequest}</>
  }

  if (state.status === 'failed') {
    return (
      <div className={className ? `space-y-2 ${className}` : 'space-y-2'}>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-kumo-tint px-3 py-2 text-[12.5px] leading-4 text-kumo-subtle">
          <p className="m-0 min-w-0 flex-1">{state.message}</p>
          <button
            ref={retryButtonRef}
            type="button"
            aria-disabled={state.retrying || undefined}
            onClick={() => {
              if (state.retrying) return
              restoreFocusOnReadyRef.current = document.activeElement === retryButtonRef.current
              setAttempt(n => n + 1)
            }}
            className="cursor-pointer rounded-md px-2 py-1 text-[12px] font-medium text-kumo-default hover:bg-kumo-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring aria-disabled:cursor-default aria-disabled:opacity-60"
          >
            {state.retrying ? 'Retrying…' : 'Try again'}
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
