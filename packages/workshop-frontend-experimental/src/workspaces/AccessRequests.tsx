import { useState } from 'react'
import type { AccessRequestInfo, CollaboratorAccess } from '@gadgets/workshop-shared/api'
import { Banner, ShareNote } from '@gadgets/ui'
import { AccessRequestList, type AccessRequestRow, type ApproveChoice } from '@/blocks/AccessRequestList'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { ACCESS_LABELS, type GadgetAccess, type ShareTarget } from './sharingRules'
import type { SharingSession } from './SharingSession'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// What someone who asked holds already, beside what they asked for.
const holdsOf = (access: CollaboratorAccess | undefined): string | undefined => {
  if (!access) return undefined
  if (access.role === 'build') return 'Member'
  const count = access.gadgetIds.length
  return `Can use ${count} ${count === 1 ? 'gadget' : 'gadgets'}`
}

export type AccessRequestsProps = {
  /** Who asked, as the session read them: for what is shared, and nobody else. */
  requests: AccessRequestInfo[]
  session: SharingSession
  target: ShareTarget
  /** The viewer may let people in (`ShareStanding.canShare`): only then are there Approve and Deny. */
  canDecide: boolean
  /** What approving a gadget gives, as its invitation offers it: only its use where views are not allowed. */
  choices?: ApproveChoice<GadgetAccess>[]
  onTint?: boolean
}

/**
 * The requests for access to a workspace or one of its gadgets, where its people are listed: each
 * approved as an invitation from the viewer (`SharingSession.approve`), a gadget to use or only
 * to view, or denied, which the requester is not told. What came of the last says so under them.
 */
export const AccessRequests = ({ requests, session, target, canDecide, choices, onTint }: AccessRequestsProps) => {
  const connection = useConnectionNotice()
  const [deciding, setDeciding] = useState<string>()
  const [outcome, setOutcome] = useState<{ tone: 'success' | 'error'; message: string }>()

  const rows: AccessRequestRow[] = requests.map(({ profile, message, requested, access }) => ({
    id: profile.id,
    name: profile.name,
    message,
    requested,
    holds: holdsOf(access),
  }))
  const nameOf = (id: string) => requests.find(({ profile }) => profile.id === id)?.profile.name ?? id

  const decide = (id: string, run: () => Promise<string>) => {
    if (deciding !== undefined || connection?.blocked()) return
    setDeciding(id)
    setOutcome(undefined)
    run().then(
      (message) => setOutcome({ tone: 'success', message }),
      (error: unknown) => setOutcome({ tone: 'error', message: messageOf(error) || 'Couldn’t decide on the request.' }),
    ).finally(() => setDeciding(undefined))
  }

  const approve = (id: string, access: GadgetAccess = 'use') => decide(id, async () => {
    await session.approve(id, access)
    return target.kind === 'gadget'
      ? `${nameOf(id)} ${ACCESS_LABELS[access].toLowerCase()} this gadget.`
      : `${nameOf(id)} is now a member.`
  })
  const deny = (id: string) => decide(id, async () => {
    await session.deny(id)
    return `Denied ${nameOf(id)}’s request.`
  })

  return (
    <>
      <AccessRequestList
        requests={rows}
        deciding={deciding}
        onApprove={canDecide ? approve : undefined}
        onDeny={canDecide ? deny : undefined}
        choices={target.kind === 'gadget' ? choices : undefined}
        onTint={onTint}
      />
      {outcome && (outcome.tone === 'error' ? <Banner title={outcome.message} /> : <ShareNote tone="success">{outcome.message}</ShareNote>)}
    </>
  )
}
