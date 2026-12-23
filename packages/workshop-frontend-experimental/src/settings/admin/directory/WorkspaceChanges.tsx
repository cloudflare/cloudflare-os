import { useState } from 'react'
import { SettingRow, SettingsCard } from '@gadgets/ui'
import type { AdminCapability } from '../AdminContext'
import { ReasonedAction } from './ReasonedAction'

/** What every change an admin makes to a workspace says before it is made: where it is kept, and who is told. */
export const CHANGE_RECORDED = 'It is recorded in the audit log with your reason. The people in the workspace are not told that an admin did it.'

export type WorkspaceChangesProps = {
  admin: AdminCapability
  workspaceId: string
  /** The workspace's title, which the question names it by. */
  title: string
  /** Why the workspace was opened, which the reason for a change starts from. */
  reason: string
  /** Whether the deployment lets admins change a workspace. */
  enabled: boolean
  /** The workspace was restarted, which ends every view of it a moment later. */
  onRestarted?: () => void
}

/**
 * What an admin can do to a workspace that is open, where the deployment allows it: restart it,
 * which ends every session on it. Where the deployment does not, that is all that is said, so
 * that the limit is seen before it is met. Stopping an agent's turn is on the chat it is in.
 */
export const WorkspaceChanges = ({ admin, workspaceId, title, reason, enabled, onRestarted }: WorkspaceChangesProps) => {
  const [done, setDone] = useState<string>()
  const named = title || 'this workspace'
  return (
    <SettingsCard>
      {enabled
        ? (
            <SettingRow title="Restart the workspace" description="Ends every session on it. The people in it are connected again by themselves.">
              {/* Mounted before it is done, so that what was done is announced as it lands. */}
              <span role="status" className="text-sm text-kumo-subtle">{done}</span>
              <ReasonedAction
                label="Restart"
                title={`Restart ${named}?`}
                description={`Every session on it ends, and the people in it are connected again by themselves. ${CHANGE_RECORDED}`}
                initialReason={reason}
                confirmLabel="Restart"
                pendingLabel="Restarting…"
                onConfirm={async (why) => {
                  await admin.writeWorkspace(workspaceId, 'restartWorkspace', {}, why)
                  setDone('Restarted.')
                  onRestarted?.()
                }}
              />
            </SettingRow>
          )
        : <SettingRow title="Changing a workspace" description="Stopping an agent’s turn and restarting a workspace are turned off on this deployment, in its configuration." />}
    </SettingsCard>
  )
}
