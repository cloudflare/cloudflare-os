import { useState, useSyncExternalStore } from 'react'
import type { CloudflareAccountOption } from '@gadgets/workshop-shared/api'
import { BillingAccountDialog } from '@/blocks/BillingAccountDialog'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useServerConfig } from '@/rpc/serverConfig'
import { accountsToChoose, billingPromptHeld, subscribeBillingPromptHolds } from './billingPrompt'
import { useUsage, type UsageState } from './useUsage'

/**
 * Asks which Cloudflare account to bill wherever the user is, for as long as their connection has
 * several and none is chosen (`BillingAccountDialog`), as the old app's `AccountSelectionModal`
 * does: mounted once, beneath everything that needs the backend. Only on a deployment that limits
 * usage, which is all the usage is read for: as it opens, each time the window is come back to,
 * as Cloudflare is connected in another, and whenever it is changed here (`useUsage`). It waits
 * while the out-of-credits dialog asks the same on its way on (`holdBillingPrompt`).
 */
export const BillingAccountPrompt = () => {
  const { api } = useApi()
  const limited = useServerConfig()?.cloudflareLimitsEnabled === true
  const { state, refresh } = useUsage(limited)
  const connection = useConnectionNotice()
  const held = useSyncExternalStore(subscribeBillingPromptHolds, billingPromptHeld)
  // What it was put away over, with nothing to choose from: it asks again once the usage is read again.
  const [dismissed, setDismissed] = useState<UsageState>()

  const asked = limited && !held && dismissed !== state ? accountsToChoose(state) : undefined
  // The accounts last asked about, which it goes away still showing.
  const [shown, setShown] = useState<CloudflareAccountOption[]>()
  if (asked && asked !== shown) setShown(asked)

  return (
    <BillingAccountDialog
      open={asked !== undefined}
      accounts={(asked ?? shown ?? []).map(({ accountId, accountName }) => ({ id: accountId, name: accountName }))}
      onChoose={async (id) => {
        if (connection?.blocked()) return
        await api.selectCloudflareAccount(id)
        // Saved, so there is nothing left to ask: put away over what it was asked of, whether or
        // not the usage can be read again, which only the other places that show it wait for.
        setDismissed(state)
        refresh()
      }}
      onRetry={() => {
        if (!connection?.blocked()) refresh()
      }}
      onDismiss={() => setDismissed(state)}
    />
  )
}
