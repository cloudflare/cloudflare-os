import { useState } from 'react'
import { StandingApprovals } from '@/blocks/StandingApprovals'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { approvalOffers } from '@/settings/standingApprovals'
import { useStandingApprovals } from '@/settings/useStandingApprovals'
import { messageOf } from '@/settings/useAttempt'

export type WorkspaceStandingApprovalsProps = {
  workspaceId: string
  /** The workspace has read restricted data, which keeps every rule from applying (`WorkspaceMetadata.containsRestrictedData`). */
  restricted?: boolean
}

/**
 * What a workspace approves without asking, as a part of its settings (`StandingApprovals`): each
 * with the way to make it ask again, the one place a standing approval given from a chat or a
 * gadget's asks is taken back once its Undo has gone, and the way to approve another kind ahead
 * of any request, from those its connections offer. A rule whose kind nothing in the workspace
 * offers any more is listed too, so that it can be taken back all the same. Give it a `key` of
 * the workspace's id, as its hook asks.
 */
export const WorkspaceStandingApprovals = ({ workspaceId, restricted }: WorkspaceStandingApprovalsProps) => {
  const { state, pending, setEnabled } = useStandingApprovals(workspaceId)
  const connection = useConnectionNotice()
  // Why the last one was not switched.
  const [problem, setProblem] = useState<string>()
  const approvals = state.status === 'ready' ? state.approvals : undefined

  const change = (key: string, enabled: boolean) => {
    const approval = approvals?.find((each) => each.key === key)
    if (!approval) return
    setProblem(undefined)
    if (connection?.blocked()) return
    setEnabled(approval, enabled).catch((error: unknown) =>
      setProblem(`Couldn’t ${enabled ? 'always approve' : 'stop approving'} ${approval.actionKind.label}: ${messageOf(error)}`))
  }

  return (
    <StandingApprovals
      approved={approvals?.filter(({ enabled }) => enabled).map(({ key, actionKind, connection: on, orphaned }) => ({ key, label: actionKind.label, connection: on, orphaned, pending: pending.has(key) }))}
      offers={approvals && approvalOffers(approvals).map(({ gatekeeperId, connection: on, kinds }) => ({
        key: String(gatekeeperId),
        connection: on,
        kinds: kinds.map(({ key, actionKind }) => ({ key, label: actionKind.label, connection: on })),
      }))}
      failure={state.status === 'failed' ? { message: state.message, onRetry: state.retry } : undefined}
      restricted={restricted}
      problem={problem}
      onApprove={(key) => change(key, true)}
      onStop={(key) => change(key, false)}
    />
  )
}
