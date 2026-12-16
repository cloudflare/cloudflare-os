import { useEffect, useRef, useState } from 'react'
import { ADMIN_GRANT_LIFETIME_SECONDS, type FeedbackReportGrant } from '@gadgets/workshop-shared/api'
import { Button } from '@gadgets/ui'

const GRANT_HOURS = ADMIN_GRANT_LIFETIME_SECONDS / 3600

/** What can be done to a grant from where it is shown. */
export type FeedbackGrantChange = 'renew' | 'end' | 'give'

const FAILURES: Record<FeedbackGrantChange, string> = {
  renew: 'Couldn’t renew access',
  end: 'Couldn’t end access',
  give: 'Couldn’t give access',
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const isLive = (grant: FeedbackReportGrant, now = Date.now()) => grant.endedAt === undefined && grant.expiresAt.getTime() > now

/**
 * A grant its giver follows: what it covers, until when or how it ended, and while it is live
 * Renew and End access. One that has ended can be given again where `onGive` is offered. End
 * access is offered as long as the copy shown says live: ending a grant that has already ended
 * changes nothing and is no error, and it is how a copy that missed the end is put right.
 *
 * A button is disabled while its call runs, which takes focus from it, and can be gone once the
 * call changed what the grant offers: focus goes back to it, or to the line that says what became
 * of the grant, unless it has gone elsewhere since.
 */
export const FeedbackGrant = ({ grant, onChange, canGive = false }: {
  grant: FeedbackReportGrant
  /** Makes the change, and settles once the copy shown is read again. Resolves false where it was not tried. */
  onChange: (change: FeedbackGrantChange) => Promise<boolean>
  /** Whether an ended grant can be given again from here. */
  canGive?: boolean
}) => {
  const [running, setRunning] = useState<FeedbackGrantChange>()
  const [problem, setProblem] = useState<string>()
  const summary = useRef<HTMLParagraphElement>(null)
  const pressed = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (running !== undefined || pressed.current === null) return
    if (document.activeElement === document.body) (pressed.current.isConnected ? pressed.current : summary.current)?.focus()
    pressed.current = null
  }, [running])

  const account = grant.scope === 'account'
  const live = isLive(grant)
  const run = async (change: FeedbackGrantChange) => {
    if (running !== undefined) return
    pressed.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setRunning(change)
    setProblem(undefined)
    try {
      await onChange(change)
    } catch (error) {
      setProblem(`${FAILURES[change]}: ${messageOf(error)}`)
    } finally {
      setRunning(undefined)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <p ref={summary} tabIndex={-1} className="text-base text-kumo-default outline-none">
        <span className="font-medium">{account ? 'All my workspaces' : 'This workspace'}</span>
        {live
          ? <>, until <time dateTime={grant.expiresAt.toISOString()}>{grant.expiresAt.toLocaleString()}</time></>
          : grant.endedAt !== undefined
            ? <>. Ended <time dateTime={grant.endedAt.toISOString()}>{grant.endedAt.toLocaleString()}</time></>
            : '. Expired'}
      </p>
      {live && (
        <>
          <div className="flex flex-wrap gap-2">
            <Button disabled={running !== undefined} onClick={() => void run('renew')}>{running === 'renew' ? 'Renewing…' : 'Renew'}</Button>
            <Button variant="danger" disabled={running !== undefined} onClick={() => void run('end')}>{running === 'end' ? 'Ending…' : 'End access'}</Button>
          </div>
          <p className="text-sm text-kumo-subtle">
            Renew gives admins {GRANT_HOURS} hours from now.{' '}
            {account
              ? 'End access ends this grant alone: admins can read nothing more under it within a minute.'
              : 'End access ends it on every report that shows it: admins can read nothing more under it from their next call.'}
            {' '}Any other grant you gave stays until you end it too.
          </p>
        </>
      )}
      {!live && canGive && (
        <>
          <div>
            <Button disabled={running !== undefined} onClick={() => void run('give')}>{running === 'give' ? 'Giving…' : 'Give access again'}</Button>
          </div>
          <p className="text-sm text-kumo-subtle">
            Lets admins read {account ? 'the content of all your workspaces' : 'this workspace’s content'} for {GRANT_HOURS} hours. Everything an admin reads under it is recorded.
          </p>
        </>
      )}
      {problem && <p role="alert" className="text-sm text-kumo-danger">{problem}</p>}
    </div>
  )
}
