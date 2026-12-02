import { useEffect, useState } from 'react'
import { Loader } from '@cloudflare/kumo'
import type { UserModelEntitlementUsage } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import { logRpcFailure } from '../../rpcErrors'
import { count, money, TokenTotals, UsageMeter } from './usage'

/**
 * What this account has used, on its own profile page: the same figures an admin sees for it, so
 * someone who runs out can see why before asking for more. Shown whether or not limits are set --
 * an account with none still answers "what have I used".
 */
export function ModelUsageSettings({ SectionLabel }: {
  SectionLabel: (props: { children: React.ReactNode }) => React.ReactElement
}) {
  const { authenticatedApi } = useAuthenticatedApi()
  const [usage, setUsage] = useState<UserModelEntitlementUsage | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const own = await authenticatedApi?.getOwnModelUsage()
        if (!cancelled && own) setUsage(own)
      } catch (err) {
        logRpcFailure('authenticated.getOwnModelUsage', err)
        if (!cancelled) setFailed(true)
      }
    })()
    return () => { cancelled = true }
  }, [authenticatedApi])

  // A backend older than this feature has no such method, and an account that has never run a
  // model has nothing worth a section. Either way, say nothing rather than show zeroes.
  if (failed) return null
  if (usage !== null && usage.requests === 0 && usage.limit === null && usage.spendLimitUsd === null) {
    return null
  }

  return (
    <section className="flex flex-col gap-3">
      <SectionLabel>Model usage</SectionLabel>
      <div className="rounded-xl border border-kumo-line bg-kumo-base p-5">
        {usage === null ? <Loader /> : (
          <div className="flex flex-col gap-4">
            <UsageMeter
              label="Requests today"
              used={usage.used}
              limit={usage.limit}
              format={count}
              footnote={usage.limit === null
                ? 'No daily limit is set on this account.'
                : `Resets at ${new Date(usage.resetAt).toLocaleString()} (UTC midnight).`}
            />
            <UsageMeter
              label="Spent of allowance"
              used={usage.spentUsd}
              limit={usage.spendLimitUsd}
              format={money}
              footnote={usage.spendLimitUsd === null
                ? 'No spending allowance is set on this account.'
                : 'An administrator can raise this if you need more.'}
            />
            <TokenTotals usage={usage} />
            <p className="text-[13px] leading-[18px] text-kumo-subtle">
              Lifetime totals. The money is an estimate of what your model requests cost this
              deployment, not a bill, and it counts work in the workspaces you own — including
              turns your collaborators run there.
            </p>
          </div>
        )}
      </div>
    </section>
  )
}
