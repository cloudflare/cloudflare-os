import { useEffect, useState } from 'react'
import type { AdminContentRequest } from '@gadgets/workshop-shared/api'
import { Button, LinkButton, SettingsCard, SettingsGroup, Tag } from '@gadgets/ui'
import { useApi } from '@/rpc/ApiContext'
import { messageOf } from '../useAttempt'
import type { AdminCapability } from './AdminContext'
import { useAdminSummary } from './AdminSummary'
import { RequestDecision, type DecisionOutcome } from './audit/RequestDecision'
import { requestOutcome } from './contentRequestText'

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

// The answer to one load of the requests, for the load it answered.
type Answer = { loads: number } & ({ requests: AdminContentRequest[] } | { failed: string })

// How long after an approval its grant is still looked for, and how often, in milliseconds.
const CONFIRMING_FOR = 60_000
const CONFIRMING_EVERY = 3_000

export type ContentRequestsProps = {
  admin: AdminCapability
  /** Whether the level in force is Content, below which an approval is refused. */
  contentLevel: boolean
  /** Whether the signed-in admin is a super admin; undefined from a backend older than super admins. */
  superAdmin: boolean | undefined
  /** Goes to the workspace a request names, among the people and workspaces. */
  onOpenWorkspace?: (workspaceId: string) => void
  /** That workspace's address there, so that it can be opened in another tab. */
  workspaceHref?: (workspaceId: string) => string
}

const Workspace = ({ request, onOpenWorkspace, workspaceHref }: Pick<ContentRequestsProps, 'onOpenWorkspace' | 'workspaceHref'> & { request: AdminContentRequest }) =>
  onOpenWorkspace
    ? (
        <LinkButton href={workspaceHref?.(request.workspaceId)} onClick={() => onOpenWorkspace(request.workspaceId)} className="cursor-pointer underline decoration-kumo-line underline-offset-2 hover:decoration-current">
          {request.workspaceTitle || 'an untitled workspace'}
        </LinkButton>
      )
    : <>{request.workspaceTitle || 'an untitled workspace'}</>

/**
 * The requests to read a workspace's content without its owner, as a queue of their own: those
 * that wait for a decision first, each with who asked, of whose workspace, why, and the way to
 * decide it (`RequestDecision`), then those decided in the last day with what came of each. What
 * came of the last decision made here is said above them, and announced.
 */
export const ContentRequests = ({ admin, contentLevel, superAdmin, onOpenWorkspace, workspaceHref }: ContentRequestsProps) => {
  const { user } = useApi()
  const { refresh } = useAdminSummary()
  const [loads, setLoads] = useState(0)
  const [answer, setAnswer] = useState<Answer>()
  const [outcome, setOutcome] = useState<DecisionOutcome>()

  useEffect(() => {
    let current = true
    admin.listContentAccessRequests().then(
      (requests) => {
        if (current) setAnswer({ loads, requests })
      },
      (error) => {
        if (current) setAnswer({ loads, failed: messageOf(error) })
      },
    )
    return () => {
      current = false
    }
  }, [admin, loads])

  // An approval whose grant the workspace has not confirmed settles within moments, one way or
  // the other, so the requests are read again shortly while one approved in the last minute is so.
  useEffect(() => {
    if (!answer || !('requests' in answer)) return
    const settling = answer.requests.some((request) =>
      requestOutcome(request).confirming && request.resolvedAt !== undefined && Date.now() - request.resolvedAt.getTime() < CONFIRMING_FOR)
    if (!settling) return
    const again = setTimeout(() => setLoads((count) => count + 1), CONFIRMING_EVERY)
    return () => clearTimeout(again)
  }, [answer])

  // What is shown stays until the load that replaces it answers.
  const requests = answer && 'requests' in answer ? answer.requests : undefined
  const failed = answer && 'failed' in answer && answer.loads === loads ? answer.failed : undefined
  const pending = requests?.filter(({ state }) => state === 'pending') ?? []
  const decided = requests?.filter(({ state }) => state !== 'pending') ?? []

  const decide = (said: DecisionOutcome) => {
    setOutcome(said)
    setLoads((count) => count + 1)
    // The ways to the parts say how many wait.
    refresh()
  }

  return (
    <SettingsGroup
      title="Requests to read content"
      description="An admin asks when a workspace’s owner can’t give access themselves. A super admin decides, and a request that nobody decides lapses after a day."
      plain
    >
      {/* Mounted before any decision, so the first one's outcome is announced as it lands. */}
      <p role="status" className={outcome && !outcome.failed ? 'px-5 text-base text-kumo-subtle' : 'sr-only'}>{outcome && !outcome.failed ? outcome.text : ''}</p>
      {outcome?.failed && <p role="alert" className="px-5 text-base text-kumo-danger">{outcome.text}</p>}
      {requests === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading the requests…</p>}
      {failed !== undefined && (
        <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
          Couldn’t load the requests: {failed}
          <Button variant="ghost" onClick={() => setLoads((count) => count + 1)}>Try again</Button>
        </p>
      )}
      {requests !== undefined && failed === undefined && (
        <SettingsCard>
          {pending.length === 0 && <p className="py-4 text-kumo-subtle">No request is waiting.</p>}
          {pending.length > 0 && (
            <ul aria-label="Requests waiting for a decision" className="flex flex-col">
              {pending.map((request) => (
                <li key={request.id} className="flex flex-col gap-3 border-t border-kumo-line py-4 first:border-t-0">
                  <div className="flex flex-col gap-1 leading-snug">
                    <p className="font-medium wrap-anywhere text-kumo-default">
                      {request.requestedBy} asked to read <Workspace request={request} onOpenWorkspace={onOpenWorkspace} workspaceHref={workspaceHref} />
                    </p>
                    <p className="text-sm wrap-anywhere text-kumo-subtle">
                      Owned by {request.workspaceOwner} · asked <time dateTime={request.requestedAt.toISOString()}>{TIME.format(request.requestedAt)}</time>
                    </p>
                  </div>
                  <p className="rounded-xl bg-kumo-base p-3 wrap-anywhere whitespace-pre-wrap text-kumo-default ring-1 ring-kumo-line">{request.reason}</p>
                  <RequestDecision admin={admin} request={request} userId={user.id} approvable={contentLevel} superAdmin={superAdmin} onDecided={decide} />
                </li>
              ))}
            </ul>
          )}
        </SettingsCard>
      )}
      {decided.length > 0 && failed === undefined && (
        <SettingsCard>
          <ul aria-label="Requests decided in the last day" className="flex flex-col">
            {decided.map((request) => {
              const { text, granted, confirming } = requestOutcome(request)
              return (
                <li key={request.id} className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2 border-t border-kumo-line py-4 first:border-t-0">
                  <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
                    <p className="font-medium wrap-anywhere text-kumo-default">
                      {request.requestedBy} asked to read <Workspace request={request} onOpenWorkspace={onOpenWorkspace} workspaceHref={workspaceHref} />
                    </p>
                    <p className="text-sm wrap-anywhere text-kumo-subtle">{text}</p>
                  </div>
                  <Tag className={granted ? 'border-kumo-success text-kumo-success' : undefined}>{granted ? 'Approved' : confirming ? 'Being confirmed' : 'Not approved'}</Tag>
                </li>
              )
            })}
          </ul>
        </SettingsCard>
      )}
    </SettingsGroup>
  )
}
