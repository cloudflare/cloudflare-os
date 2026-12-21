import { useState } from 'react'
import { SettingRow, SettingsGroup, Switch } from '@gadgets/ui'
import { setServerConfig } from '@/rpc/serverConfig'
import { useAttempt } from '../useAttempt'
import { AdminSettingsStatus } from './AdminSettingsStatus'
import { ConfirmChangeDialog } from './ConfirmChangeDialog'
import { useAdminSettings } from './useAdminSettings'

/**
 * Who may make an account on the deployment, whether people can be found by name to be invited,
 * and whether a gadget may be shared to view only. Turning that off stops the shares people have
 * already made from opening, so it is asked first.
 */
export const AdminSignUpSettings = () => {
  const { state, change } = useAdminSettings()
  const { problem, attempt } = useAttempt()
  const [asking, setAsking] = useState(false)
  const [turningOff, setTurningOff] = useState(false)

  const setSnapshotSharing = (enabled: boolean) =>
    attempt(enabled ? 'allow view-only gadget sharing' : 'turn off view-only gadget sharing', () =>
      change((shown) => ({ ...shown, snapshotSharingEnabled: enabled }), async (admin) => {
        await admin.setSnapshotSharingEnabled(enabled)
        // What sharing offers on this page follows at once, rather than at the next reload.
        setServerConfig({ snapshotSharingEnabled: enabled })
      }))

  return (
    <AdminSettingsStatus state={state}>
      {(view) => (
        <>
          {problem && <p role="alert" className="px-5 text-base text-kumo-danger">{problem}</p>}
          <SettingsGroup title="Sign-up">
            <SettingRow title="Allow new sign-ups" description="When off, people who have an account can still sign in, but no new accounts can be made.">
              <Switch
                aria-label="Allow new sign-ups"
                checked={view.signupsEnabled}
                onCheckedChange={(enabled) => void attempt(enabled ? 'allow new sign-ups' : 'stop new sign-ups', () =>
                  change((shown) => ({ ...shown, signupsEnabled: enabled }), (admin) => admin.setSignupsEnabled(enabled)))}
              />
            </SettingRow>
            <SettingRow title="Allow user search" description="Let people find others by name or email when they share a workspace. When off, someone is only invited by their exact username or email. Applies to each person the next time they connect.">
              <Switch
                aria-label="Allow user search"
                checked={view.userSearchEnabled}
                onCheckedChange={(enabled) => void attempt(enabled ? 'allow user search' : 'turn off user search', () =>
                  change((shown) => ({ ...shown, userSearchEnabled: enabled }), (admin) => admin.setUserSearchEnabled(enabled)))}
              />
            </SettingRow>
          </SettingsGroup>
          <SettingsGroup title="Sharing">
            <SettingRow title="Allow view-only gadget sharing" description="Let people share a read-only snapshot of a gadget, which shows its saved data without checking whether whoever opens it may use its connections. When off, a gadget is only shared for full use.">
              <Switch
                aria-label="Allow view-only gadget sharing"
                checked={view.snapshotSharingEnabled}
                onCheckedChange={(enabled) => {
                  if (enabled) void setSnapshotSharing(true)
                  else setAsking(true)
                }}
              />
            </SettingRow>
          </SettingsGroup>
          <ConfirmChangeDialog
            title={asking ? 'Turn off view-only gadget sharing?' : undefined}
            description="The view-only shares people have already made stop opening until this is turned back on. Nothing is deleted."
            confirmLabel="Turn off"
            pendingLabel="Turning off…"
            pending={turningOff}
            onConfirm={() => {
              setTurningOff(true)
              void setSnapshotSharing(false).finally(() => {
                setTurningOff(false)
                setAsking(false)
              })
            }}
            onCancel={() => setAsking(false)}
          />
        </>
      )}
    </AdminSettingsStatus>
  )
}
