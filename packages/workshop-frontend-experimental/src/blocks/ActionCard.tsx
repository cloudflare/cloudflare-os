import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import { Badge } from '@cloudflare/kumo'
import { Collapsible } from '@cloudflare/kumo/primitives/collapsible'
import { cn } from '@cloudflare/kumo/utils'
import { ArrowRight01Icon, SecurityCheckIcon } from '@/components/icons'
import { Button, Markdown, useReducedMotion } from '@gadgets/ui'
import { Card } from '@/components/Card'
import { ServiceLogo } from '@/components/ServiceLogo'
import { ActionCardFrame, ResourceSidebarTile } from './ActionCardFrame'
import { ActionFields, type ActionField } from './ActionFields'
import { CardNote } from './CardNote'
import { ResourceLink, type ResourceLinkProps } from './ResourceLink'
import { StatusPill } from './StatusPill'
import { usePending, type ActionResult } from './usePending'
import '@/components/Disclosure.css'

type Request = {
  title: string
  /** The gatekeeper's own account of what the action does, as Markdown. */
  description: string
  resource?: ResourceLinkProps
  /** Service or resource-type mark shown in the header circle when known; falls back to the shield. */
  service?: { name: string; logoUrl?: string }
  fields: ActionField[]
  /**
   * Whether an on-demand gatekeeper card preview is available to toggle open, even while collapsed
   * before `cardHtml` has been fetched.
   */
  hasCardPreview?: boolean
  /** Static HTML card rendered by `Gatekeeper.renderActionCard()` (or passed directly in gallery/tests). */
  cardHtml?: string
  /** Error shown inside an expanded card preview when `renderActionCard()` rejected. */
  cardError?: string
  /** Retries a failed on-demand card preview without collapsing the disclosure. */
  onCardRetry?: () => void
  /** Compact clickable tile leading to the sidebar preview when the connection draws one. */
  sidebarPreview?: { headline: string; detail?: string; onOpen: () => void }
}

export type ActionCardProps = Request & {
  /** Whether the exact verbatim request is showing (`aria-describedby` target). Starts folded away. */
  open: boolean
  onToggle: () => void
  /** Whether `cardHtml` is expanded vs. collapsed. Independent of `open`. */
  cardOpen?: boolean
  onCardToggle?: () => void
  /**
   * The workspace has read sensitive data: previews (`cardHtml` and `sidebarPreview`) are skipped
   * in every state, and waiting actions show the full verbatim request uncollapsible under a warning.
   */
  restricted?: boolean
  /**
   * Holds off mounting previews while workspace restriction metadata is still loading, without
   * showing the sensitive-data warning banner.
   */
  suppressPreview?: boolean
} & (
  | {
      state: 'pending'
      /** Part of what the action will send is not in its description. */
      incomplete?: boolean
      /** Why it could not be applied when last tried, in a sentence or two. */
      failure?: string
      /** Left out for one that cannot be applied, which can only be denied. */
      onApprove?: () => ActionResult
      onDeny: () => ActionResult
      /** Approve this kind of action from now on. Not offered in a restricted workspace. */
      onAlwaysApprove?: () => ActionResult
    }
  | {
      /** It goes ahead with the chat's changes, which are asked about once, at the end of the conversation. */
      state: 'queued'
      /** It is why a chat in Auto asks at all: the organization requires approval for it. */
      required?: boolean
      /** A chat in Auto applies it by itself, with nobody asked: it says Auto where it will say it was approved. */
      automatic?: boolean
      incomplete?: boolean
      /** Why it could not be applied when last tried, in a sentence or two. */
      failure?: string
    }
  | {
      state: 'approved' | 'denied'
      /** Who decided it, e.g. "Approved by Ada". */
      resolution: string
    }
)

const RequestBody = ({ description, fields, uncapped }: Pick<Request, 'description' | 'fields'> & { uncapped?: boolean }) => (
  <>
    {description && <div className="text-sm text-kumo-default"><Markdown>{description}</Markdown></div>}
    <ActionFields fields={fields} uncapped={uncapped} />
  </>
)

/**
 * Something the agent wants to do outside the workspace. While it waits for a decision it is a
 * card that says what and asks; once decided it stays a card that says how it was decided. Either
 * way the request itself is folded away for whoever wants to read it, so the card stands out in
 * the conversation without filling it. Only a restricted workspace shows it in full.
 */
export const ActionCard = (props: ActionCardProps) => {
  const {
    title,
    description,
    resource,
    service,
    fields,
    hasCardPreview,
    cardHtml,
    cardError,
    onCardRetry,
    sidebarPreview,
    open,
    onToggle,
    cardOpen = true,
    onCardToggle,
    suppressPreview,
  } = props
  const [pending, run] = usePending()
  const id = useId()
  const hasRequest = description !== '' || fields.length > 0
  const allowPreview = props.restricted !== true && suppressPreview !== true
  const loadedCardHtml = cardHtml !== undefined && cardHtml !== '' ? cardHtml : undefined
  const hasCard = allowPreview && (hasCardPreview === true || loadedCardHtml !== undefined)
  const hasSidebar = allowPreview && !hasCard && sidebarPreview !== undefined
  const hasVisualSurface = hasCard || hasSidebar
  // It says Auto, or said so before it was decided: its word then changes where it is.
  const automatic = props.state === 'queued' && props.automatic === true
  const decided = props.state === 'approved' || props.state === 'denied'
  const [saidAuto, setSaidAuto] = useState(false)
  if (automatic && !saidAuto) setSaidAuto(true)
  const showPreviewTrigger = Boolean(hasCard && onCardToggle)
  const showCardError = Boolean(hasCard && cardOpen && !loadedCardHtml && cardError)
  const previewButtonRef = useRef<HTMLButtonElement>(null)
  const previewFocusedRef = useRef(false)
  const retryFocusedRef = useRef(false)
  const requestTriggerRef = useRef<HTMLButtonElement>(null)
  // If a focused `Preview` trigger disappears (for example, when an on-demand renderer answers
  // `null` for an individual action), hand keyboard focus to the `Request` trigger instead of
  // letting it fall to `document.body`.
  useLayoutEffect(() => {
    if (!showPreviewTrigger && previewFocusedRef.current) {
      previewFocusedRef.current = false
      requestTriggerRef.current?.focus()
    }
  }, [showPreviewTrigger])
  // When pressing Enter on `Try again` clears the error box to start a retry, move focus to the
  // stable `Hide preview` trigger rather than dropping it to `document.body`.
  useLayoutEffect(() => {
    if (!showCardError && retryFocusedRef.current) {
      retryFocusedRef.current = false
      ;(previewButtonRef.current ?? requestTriggerRef.current)?.focus()
    }
  }, [showCardError])
  // One stable toggle trigger for `cardHtml` keeps keyboard focus intact across expand/collapse,
  // and sits on the same quiet row as `Exact request` so collapsed cards mount zero iframes.
  const previewTrigger = showPreviewTrigger && (
    <button
      ref={previewButtonRef}
      type="button"
      aria-expanded={cardOpen}
      onClick={onCardToggle}
      onFocus={() => { previewFocusedRef.current = true }}
      onBlur={() => { previewFocusedRef.current = false }}
      className="group inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full px-2 py-1 text-left text-xs text-kumo-subtle hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
    >
      <span>{cardOpen ? 'Hide preview' : 'Preview'}</span>
      <ArrowRight01Icon
        aria-hidden="true"
        weight="bold"
        className={cn('size-3 shrink-0 transition-transform motion-reduce:transition-none', cardOpen && 'rotate-90')}
      />
    </button>
  )
  const request = hasRequest && (
    <Collapsible.Root open={open} onOpenChange={onToggle} className="-mx-2 -my-1 flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {previewTrigger}
        <Collapsible.Trigger
          ref={requestTriggerRef}
          className={cn(
            'group inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full px-2 py-1 text-left text-kumo-subtle hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring',
            hasVisualSurface ? 'text-xs' : 'text-sm',
          )}
        >
          <span>{hasVisualSurface ? 'Exact request' : 'Request'}</span>
          <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3 shrink-0 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none" />
        </Collapsible.Trigger>
      </div>
      <Collapsible.Panel className="disclosure-panel">
        <div
          id={`${id}-request`}
          className="mx-2 mt-2 mb-1 flex flex-col gap-3 rounded-xl px-3.5 py-3 ring-1 ring-inset ring-kumo-line"
        >
          <RequestBody description={description} fields={fields} />
        </div>
      </Collapsible.Panel>
    </Collapsible.Root>
  )
  const heading = (
    <div className="flex items-start gap-3">
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-kumo-fill text-kumo-default [&>span]:size-5 [&>span]:text-xs">
        {service
          ? <ServiceLogo bare name={service.name} src={service.logoUrl} />
          : <SecurityCheckIcon aria-hidden="true" className="size-5" />}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 id={`${id}-title`} className="font-medium text-kumo-default">{title}</h3>
          {automatic || (saidAuto && decided)
            ? (
              // One over the other, in the room the wider takes, which is how it was decided: the
              // card is as wide before it is applied as after, and the one word gives way to the other.
              <span className="inline-grid items-center justify-items-start">
                <Badge variant={props.state === 'denied' ? 'error' : 'success'} aria-hidden={!decided} className={cn(LAYER, !decided && 'opacity-0')}>
                  {decided ? props.resolution : AUTO_APPROVED}
                </Badge>
                <Badge variant="outline" aria-hidden={decided} className={cn(LAYER, '-my-px', decided && 'opacity-0')}>Auto</Badge>
              </span>
            )
            : (
              <>
                {decided && <Badge variant={props.state === 'approved' ? 'success' : 'error'}>{props.resolution}</Badge>}
                {/* Where how it was decided will be, so the card keeps its shape once it is: an outlined
                    badge is its outline taller than the one that follows it, which it gives back. */}
                {props.state === 'queued' && (props.required ? <StatusPill words="Needs approval" tone="warning" /> : <Badge variant="outline" className="-my-px">Waiting</Badge>)}
              </>
            )}
        </div>
        {resource ? <ResourceLink {...resource} /> : props.state === 'pending' && <span className="text-sm text-kumo-subtle">Needs your approval</span>}
      </div>
    </div>
  )

  // What an answer takes away (the buttons, the notes on a request that waited) folds shut rather
  // than vanishing, and the rest of the card is the same, so a request someone opened stays open.
  const waiting = props.state === 'pending' || props.state === 'queued'
  const restricted = waiting && props.restricted === true
  const incomplete = waiting && props.incomplete === true
  const failure = waiting ? props.failure : undefined
  // The notices and the request are what the buttons act on, so they describe them: the request
  // while it is there to be read.
  const describedBy = [
    restricted && `${id}-restricted`,
    hasRequest && (restricted || open) && `${id}-request`,
    incomplete && `${id}-incomplete`,
    failure && `${id}-failure`,
  ].filter(Boolean).join(' ') || undefined

  return (
    // As wide as the conversation lets it be from the start, as the question about the chat's
    // changes is: neither how it was decided nor its request opening makes it any wider.
    <Card className="w-full">
      <section aria-labelledby={`${id}-title`} className="contents">
        {heading}
        {hasCard && cardOpen && loadedCardHtml && <ActionCardFrame html={loadedCardHtml} title={title} />}
        {showCardError && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-kumo-tint px-3.5 py-2.5 text-sm text-kumo-subtle">
            <p className="min-w-0 flex-1">{cardError}</p>
            {onCardRetry && (
              <Button
                variant="ghost"
                onClick={onCardRetry}
                onFocus={() => { retryFocusedRef.current = true }}
                onBlur={() => { retryFocusedRef.current = false }}
              >
                Try again
              </Button>
            )}
          </div>
        )}
        {hasSidebar && (
          <ResourceSidebarTile
            headline={sidebarPreview.headline}
            detail={sidebarPreview.detail}
            onOpen={sidebarPreview.onOpen}
          />
        )}
        <Fold shown={restricted}>
          <CardNote id={`${id}-restricted`} tone="warning">
            This workspace has read sensitive data. Read the full request before approving: you are responsible for making sure it contains none of that data.
          </CardNote>
        </Fold>
        {restricted
          ? (
            <div
              id={`${id}-request`}
              className="flex flex-col gap-3 rounded-xl px-3.5 py-3 ring-1 ring-inset ring-kumo-line"
            >
              <RequestBody description={description} fields={fields} uncapped />
            </div>
          )
          : request || (previewTrigger && <div className="-mx-2 -my-1 flex items-center">{previewTrigger}</div>)}
        <Fold shown={incomplete}>
          <CardNote id={`${id}-incomplete`} tone="caution">
            This description is incomplete: part of what this action will send isn’t shown.
          </CardNote>
        </Fold>
        <Fold shown={failure !== undefined}>
          {failure && <CardNote id={`${id}-failure`} tone="caution">{failure}</CardNote>}
        </Fold>
        <Fold shown={props.state === 'pending'}>
          {props.state === 'pending' && <Answers {...props} pending={pending} run={run} describedBy={describedBy} />}
        </Fold>
      </section>
    </Card>
  )
}

// What a chat in Auto says of an action once it has applied it, which its card keeps room for.
const AUTO_APPROVED = 'Auto-approved'
const LAYER = '[grid-area:1/1] transition-opacity duration-300 motion-reduce:transition-none'

const FOLD_TRANSITION = { duration: 0.24, ease: [0.25, 0.1, 0.25, 1] } as const
// Shut, it gives back the card's `gap-3` too, as a part that was never there would not have it.
const FOLDED = { height: 0, marginTop: '-0.75rem', opacity: 0 }

/** A part of the card that, once it is no longer `shown`, folds shut. */
const Fold = ({ shown, children }: { shown: boolean; children: ReactNode }) => (
  <AnimatePresence initial={false}>{shown && <Folding key="fold">{children}</Folding>}</AnimatePresence>
)

const Folding = ({ children }: { children: ReactNode }) => {
  const transition = useReducedMotion() ? { duration: 0 } : FOLD_TRANSITION
  // Clipped only as it folds, so as not to cut off the focus ring of a button in it, and inert, so
  // that a decision made elsewhere leaves no button live as it goes.
  const leaving = !useIsPresent()
  return <motion.div exit={FOLDED} transition={transition} inert={leaving} className={leaving ? 'overflow-y-clip' : undefined}>{children}</motion.div>
}

// Approve and Deny, and Always approve where a rule may stand in for asking.
const Answers = ({ onApprove, onDeny, onAlwaysApprove, restricted, pending, run, describedBy }: Extract<ActionCardProps, { state: 'pending' }> & {
  pending: boolean
  run: (action: () => ActionResult) => void
  describedBy: string | undefined
}) => (
  <div className="flex flex-wrap justify-end gap-2">
    {onAlwaysApprove && !restricted && (
      <Button variant="ghost" disabled={pending} onClick={() => run(onAlwaysApprove)} className="me-auto">
        Always approve
      </Button>
    )}
    <Button disabled={pending} aria-describedby={describedBy} onClick={() => run(onDeny)}>Deny</Button>
    {onApprove && <Button variant="primary" disabled={pending} aria-describedby={describedBy} onClick={() => run(onApprove)}>Approve</Button>}
  </div>
)
