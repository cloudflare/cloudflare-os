import { MAX_INSTANCE_INSTRUCTIONS_LENGTH } from '@gadgets/workshop-shared/api'
import { type SaveOutcome, SettingsGroup } from '@gadgets/ui'
import { SettingText } from '@/blocks/SettingText'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '../useAttempt'
import { AdminFormatSettings } from './AdminFormatSettings'
import { AdminSettingsStatus } from './AdminSettingsStatus'
import { useAdminSettings } from './useAdminSettings'

/**
 * What shapes what the deployment's agents make: what every one of them is told, and the
 * standard formats they are told to prefer (`AdminFormatSettings`), which follow once the
 * settings are read.
 */
export const AdminAgentSettings = () => {
  const { state, change } = useAdminSettings()
  const notice = useConnectionNotice()

  // The field keeps what could not be saved, under why; nothing is tried while the connection is down.
  const save = async (text: string): Promise<SaveOutcome> => {
    if (notice?.blocked()) return { saved: false }
    try {
      await change((shown) => ({ ...shown, instanceInstructions: text }), (admin) => admin.setInstanceInstructions(text))
      return { saved: true }
    } catch (error) {
      return { saved: false, problem: messageOf(error) }
    }
  }

  return (
    <AdminSettingsStatus state={state}>
      {(view) => (
        <>
          <SettingsGroup title="Instructions">
            <SettingText
              title="Agent instructions"
              description="Added to what every agent on this deployment is told: what it should know of the organization, its conventions and its limits."
              value={view.instanceInstructions}
              rows={6}
              placeholder="ACME Corp is a logistics company that helps small businesses ship internationally."
              maxLength={MAX_INSTANCE_INSTRUCTIONS_LENGTH}
              onSave={save}
            />
          </SettingsGroup>
          <AdminFormatSettings />
        </>
      )}
    </AdminSettingsStatus>
  )
}
