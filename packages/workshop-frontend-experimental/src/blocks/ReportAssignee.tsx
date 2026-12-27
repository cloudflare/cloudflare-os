import { useEffect, useRef, useState } from 'react'
import { getFeedbackReportErrorCode, FEEDBACK_REPORT_ERROR_CODES, type FeedbackReportAssignee, type NamedUser } from '@gadgets/workshop-shared/api'
import { Button, ConfirmMenu } from '@gadgets/ui'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Who holds a feedback report, and the one thing the admin reading it can do about that: take a
 * report nobody holds, release their own, or take over another admin's, which asks first, naming
 * the holder. A take-over is from that holder alone: refused because another admin holds it by
 * then, it says so, and the report read again names who does. A held report offers nothing until
 * the reader is known.
 */
export const ReportAssignee = ({ assignee, me, onClaim, onRelease }: {
  assignee: FeedbackReportAssignee | undefined
  /** The admin reading it, once known. */
  me: NamedUser | undefined
  /**
   * Makes the reader the assignee, taking it from the admin `takeOverFrom` names when given, and
   * settles once the report shows it. One refused because another admin holds it rejects once the
   * report was read again.
   */
  onClaim: (takeOverFrom?: string) => Promise<void>
  /** Leaves the report with nobody holding it, and settles once the report shows it. */
  onRelease: () => Promise<void>
}) => {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()
  const mine = assignee !== undefined && me !== undefined && assignee.id === me.id
  const block = useRef<HTMLDivElement>(null)
  const pressed = useRef(false)

  // The button pressed goes when the change lands, and its successor takes its place: focus goes
  // to that, or to the block where there is none, unless it has moved on since.
  useEffect(() => {
    if (busy || !pressed.current) return
    pressed.current = false
    const focused = document.activeElement
    if (focused === null || focused === document.body || block.current?.contains(focused)) {
      (block.current?.querySelector<HTMLElement>('button:not([disabled])') ?? block.current)?.focus()
    }
  }, [busy, assignee])

  const change = async (make: () => Promise<void>, holder?: FeedbackReportAssignee) => {
    if (busy) return
    pressed.current = true
    setBusy(true)
    setProblem(undefined)
    try {
      await make()
    } catch (error) {
      setProblem(holder && getFeedbackReportErrorCode(error) === FEEDBACK_REPORT_ERROR_CODES.assigned
        ? `${holder.name} no longer holds this report, so it was not taken over.`
        : `Couldn’t change who holds the report: ${messageOf(error)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div ref={block} tabIndex={-1} className="flex flex-col gap-1.5 focus:outline-none">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 text-base wrap-anywhere text-kumo-default">
          {assignee === undefined ? 'Unassigned' : <>{mine ? 'You' : assignee.name}, since <time dateTime={assignee.at.toISOString()}>{assignee.at.toLocaleString()}</time>{assignee.via === 'gatekeeper' && ', by an agent'}</>}
        </p>
        {assignee === undefined && <Button disabled={busy} onClick={() => void change(() => onClaim())}>Assign to me</Button>}
        {mine && <Button disabled={busy} onClick={() => void change(onRelease)}>Release</Button>}
        {assignee !== undefined && me !== undefined && !mine && (
          <ConfirmMenu
            // A new holder closes a prompt opened for the one before: it is confirmed afresh.
            key={`${assignee.id}@${assignee.at.getTime()}`}
            label="Take over…"
            title={`Take this report over from ${assignee.name}?`}
            description="It is assigned to you, which is entered in the thread, where admins read it."
            confirmLabel="Take over"
            triggerVariant="secondary"
            disabled={busy}
            onConfirm={() => void change(() => onClaim(assignee.id), assignee)}
          />
        )}
      </div>
      {problem && <p role="alert" className="text-sm text-kumo-danger">{problem}</p>}
    </div>
  )
}
