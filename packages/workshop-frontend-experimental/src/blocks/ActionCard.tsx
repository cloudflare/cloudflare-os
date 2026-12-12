import { useId, type ReactNode } from 'react'
import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import { Badge } from '@cloudflare/kumo'
import { Alert02Icon, SecurityCheckIcon, SecurityWarningIcon } from '@/components/icons'
import { Button, Markdown, useReducedMotion } from '@gadgets/ui'
import { Card } from '@/components/Card'
import { Disclosure } from '@/components/Disclosure'
import { ActionFields, type ActionField } from './ActionFields'
import { ResourceLink, type ResourceLinkProps } from './ResourceLink'
import { StatusPill } from './StatusPill'
import { usePending, type ActionResult } from './usePending'

type Request = {
  title: string
  /** The gatekeeper's own account of what the action does, as Markdown. */
  description: string
  resource?: ResourceLinkProps
  fields: ActionField[]
}

export type ActionCardProps = Request & {
  /** Whether the request is showing: what the action does and sends. It starts out folded away. */
  open: boolean
  onToggle: () => void
} & (
  | {
      state: 'pending'
      /** Part of what the action will send is not in its description. */
      incomplete?: boolean
      /**
       * The workspace has read sensitive data: the request is shown in full, to be read before
       * approving, and cannot be folded away.
       */
      restricted?: boolean
      onApprove: () => ActionResult
      onDeny: () => ActionResult
      /** Approve this kind of action from now on. Not offered in a restricted workspace. */
      onAlwaysApprove?: () => ActionResult
    }
  | {
      /** It goes ahead with the chat's changes, which are asked about once, at the end of the conversation. */
      state: 'queued'
      /** It is why a chat in Auto asks at all: the organization requires approval for it. */
      required?: boolean
      incomplete?: boolean
      restricted?: boolean
    }
  | {
      state: 'approved' | 'denied'
      /** Who decided it, e.g. "Approved by Ada". */
      resolution: string
    }
)

const Note = ({ id, tone, children }: { id: string; tone: 'warning' | 'caution'; children: string }) => {
  const NoteIcon = tone === 'warning' ? SecurityWarningIcon : Alert02Icon
  return (
    <p id={id} role="note" className="flex items-start gap-2 rounded-xl bg-kumo-warning-tint px-3 py-2 text-sm text-kumo-default">
      <NoteIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-kumo-warning" />
      {children}
    </p>
  )
}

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
  const { title, description, resource, fields, open, onToggle } = props
  const [pending, run] = usePending()
  const id = useId()
  const hasRequest = description !== '' || fields.length > 0
  const request = hasRequest && (
    <Disclosure open={open} onToggle={onToggle} summary="Request" className="-mx-2 -my-1">
      <div id={`${id}-request`} className="mx-2 mt-2 mb-1 flex flex-col gap-3">
        <RequestBody description={description} fields={fields} />
      </div>
    </Disclosure>
  )
  const heading = (
    <div className="flex items-start gap-3">
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-kumo-fill text-kumo-default">
        <SecurityCheckIcon aria-hidden="true" className="size-5" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 id={`${id}-title`} className="font-medium text-kumo-default">{title}</h3>
          {(props.state === 'approved' || props.state === 'denied') && (
            <Badge variant={props.state === 'approved' ? 'success' : 'error'}>{props.resolution}</Badge>
          )}
          {/* Where how it was decided will be, so the card keeps its shape once it is. */}
          {props.state === 'queued' && (props.required ? <StatusPill words="Needs approval" tone="warning" /> : <Badge variant="outline">Waiting</Badge>)}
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
  // The notices and the request are what the buttons act on, so they describe them: the request
  // while it is there to be read.
  const describedBy = [
    restricted && `${id}-restricted`,
    hasRequest && (restricted || open) && `${id}-request`,
    incomplete && `${id}-incomplete`,
  ].filter(Boolean).join(' ') || undefined

  return (
    <Card>
      <section aria-labelledby={`${id}-title`} className="contents">
        {heading}
        <Fold shown={restricted}>
          <Note id={`${id}-restricted`} tone="warning">
            This workspace has read sensitive data. Read the full request before approving: you are responsible for making sure it contains none of that data.
          </Note>
        </Fold>
        {restricted
          ? (
            <div id={`${id}-request`} className="flex flex-col gap-3">
              <RequestBody description={description} fields={fields} uncapped />
            </div>
          )
          : request}
        <Fold shown={incomplete}>
          <Note id={`${id}-incomplete`} tone="caution">
            This description is incomplete: part of what this action will send isn’t shown.
          </Note>
        </Fold>
        <Fold shown={props.state === 'pending'}>
          {props.state === 'pending' && <Answers {...props} pending={pending} run={run} describedBy={describedBy} />}
        </Fold>
      </section>
    </Card>
  )
}

const FOLD_TRANSITION = { duration: 0.24, ease: [0.25, 0.1, 0.25, 1] } as const
// Shut, it gives back the card's `gap-3` too, as a part that was never there would not have it.
const FOLDED = { height: 0, marginTop: '-0.75rem', opacity: 0 }

/** A part of the card that, once it is no longer `shown`, folds shut. */
const Fold = ({ shown, children }: { shown: boolean; children: ReactNode }) => (
  <AnimatePresence initial={false}>{shown && <Folding key="fold">{children}</Folding>}</AnimatePresence>
)

const Folding = ({ children }: { children: ReactNode }) => {
  const transition = useReducedMotion() ? { duration: 0 } : FOLD_TRANSITION
  // Clipped only as it folds, so as not to cut off the focus ring of a button in it.
  const leaving = !useIsPresent()
  return <motion.div exit={FOLDED} transition={transition} className={leaving ? 'overflow-y-clip' : undefined}>{children}</motion.div>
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
    <Button variant="primary" disabled={pending} aria-describedby={describedBy} onClick={() => run(onApprove)}>Approve</Button>
  </div>
)
