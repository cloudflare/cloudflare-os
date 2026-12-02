import { useState } from 'react'
import { Button, SettingRow, SettingsGroup } from '@gadgets/ui'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import type { StandingApproval } from '@/settings/standingApprovals'
import { useStandingApprovals } from '@/settings/useStandingApprovals'
import { messageOf } from '@/settings/useAttempt'

export type WorkspaceStandingApprovalsProps = {
  workspaceId: string
}

/**
 * What a workspace approves without asking, as a part of its settings, each with the way to make it
 * ask again: the one place a standing approval given from a chat or a gadget's asks is taken back
 * once its Undo has gone. A rule whose kind nothing in the workspace offers any more is listed too,
 * so that it can be taken back all the same. Give it a `key` of the workspace's id, as its hook asks.
 */
export const WorkspaceStandingApprovals = ({ workspaceId }: WorkspaceStandingApprovalsProps) => {
  const { state, pending, setEnabled } = useStandingApprovals(workspaceId)
  const connection = useConnectionNotice()
  // Why the last one was not taken back.
  const [problem, setProblem] = useState<string>()

  const revoke = (approval: StandingApproval) => {
    setProblem(undefined)
    if (connection?.blocked()) return
    setEnabled(approval, false).catch((error: unknown) => setProblem(`Couldn’t stop approving ${approval.actionKind.label}: ${messageOf(error)}`))
  }

  const approved = state.status === 'ready' ? state.approvals.filter(({ enabled }) => enabled) : []
  return (
    <SettingsGroup title="Always approved" description="What anything in this workspace does without asking first. Stop one and it asks again.">
      {problem && <p role="alert" className="py-4 text-kumo-danger">{problem}</p>}
      {state.status === 'loading' && <p className="py-4 text-kumo-subtle">Loading…</p>}
      {state.status === 'failed' && (
        <SettingRow title="Couldn’t read what is approved" description={state.message}>
          <Button onClick={state.retry}>Try again</Button>
        </SettingRow>
      )}
      {state.status === 'ready' && approved.length === 0 && <p className="py-4 text-kumo-subtle">Nothing. Every action asks first.</p>}
      {approved.map((approval) => (
        <SettingRow
          key={approval.key}
          title={approval.actionKind.label}
          description={approval.orphaned ? 'Through a connection this workspace no longer offers it from' : approval.connection}
        >
          <Button
            aria-label={`Stop approving ${approval.actionKind.label}${approval.connection ? ` on ${approval.connection}` : ''}`}
            disabled={pending.has(approval.key)}
            onClick={() => revoke(approval)}
          >
            Stop
          </Button>
        </SettingRow>
      ))}
    </SettingsGroup>
  )
}
