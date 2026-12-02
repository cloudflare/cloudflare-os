import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import type { RpcStub } from 'capnweb'
import { Button, Input, Loader, Switch } from '@cloudflare/kumo'
import type {
  AdminApi, AdminSettingsView, AdminUserEntitlementView,
} from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import { useDocumentTitle } from '../../useDocumentTitle'
import { logRpcFailure } from '../../rpcErrors'
import { count, maskIdentity, money, TokenTotals, UsageMeter } from './usage'

/** The largest values AdminApi.setUserModelEntitlement() accepts (see UserModelEntitlement). */
const MAX_DAILY_CALLS = 1_000_000
const MAX_SPEND_USD = 1_000_000

/**
 * One account's page: what it has used, and the three limits on it. Addressed by the opaque token
 * the account list shows, so a URL in a browser history or a pasted link carries no email address.
 */
export function AdminUserDetail({ token }: { token: string }) {
  const { authenticatedApi } = useAuthenticatedApi()
  const [admin, setAdmin] = useState<{ api: RpcStub<AdminApi> } | null>(null)
  const [denied, setDenied] = useState(false)
  useDocumentTitle('Account')

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const stub = await authenticatedApi?.getAdminApi()
        if (cancelled) return
        if (!stub) { setDenied(true); return }
        setAdmin({ api: stub as RpcStub<AdminApi> })
      } catch (err) {
        logRpcFailure('admin.getAdminApi', err)
        if (!cancelled) setDenied(true)
      }
    })()
    return () => { cancelled = true }
  }, [authenticatedApi])

  return (
    <div className="mx-auto w-full max-w-3xl px-6 py-10 space-y-6">
      <Link to="/admin" search={{ tab: 'users' }} className="text-sm underline">
        &larr; All accounts
      </Link>
      {denied ? (
        <p role="alert">This page is for deployment administrators.</p>
      ) : admin === null ? <Loader /> : <Detail admin={admin.api} token={token} />}
    </div>
  )
}

function Detail({ admin, token }: { admin: RpcStub<AdminApi>; token: string }) {
  const [view, setView] = useState<AdminUserEntitlementView | null>(null)
  const [models, setModels] = useState<AdminSettingsView['gatewayModels']>(undefined)
  const [reveal, setReveal] = useState(false)
  const [missing, setMissing] = useState(false)

  const [ids, setIds] = useState<string[]>([])
  const [limit, setLimit] = useState('0')
  const [spend, setSpend] = useState('')
  const [draftId, setDraftId] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [message, setMessage] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)

  function adopt(next: AdminUserEntitlementView) {
    setView(next)
    setIds(next.policy?.allowedModelIds ?? [])
    setLimit(String(next.policy?.dailyCallLimit ?? 0))
    setSpend(next.policy?.spendLimitUsd == null ? '' : String(next.policy.spendLimitUsd))
  }

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [entitlement, settings] = await Promise.all([
          admin.getUserModelEntitlement(token),
          admin.getSettings(),
        ])
        if (cancelled) return
        adopt(entitlement)
        setModels(settings.gatewayModels)
      } catch (err) {
        logRpcFailure('admin.getUserModelEntitlement', err)
        if (!cancelled) setMissing(true)
      }
    })()
    return () => { cancelled = true }
  }, [admin, token])

  async function save(clear = false) {
    const dailyCallLimit = Number(limit)
    if (!clear && (limit.trim() === '' || !Number.isSafeInteger(dailyCallLimit) ||
        dailyCallLimit < 0 || dailyCallLimit > MAX_DAILY_CALLS)) {
      setFailed(true)
      setMessage('Enter a whole-number request limit between 0 and 1,000,000.')
      return
    }
    // Blank leaves spend uncapped, which is a deliberate choice and not the same as zero.
    const spendLimitUsd = spend.trim() === '' ? null : Number(spend)
    if (!clear && spendLimitUsd !== null && (!Number.isFinite(spendLimitUsd) ||
        spendLimitUsd < 0 || spendLimitUsd > MAX_SPEND_USD)) {
      setFailed(true)
      setMessage('Enter an allowance between 0 and 1,000,000 dollars, or leave it empty for no cap.')
      return
    }
    setBusy(true)
    setMessage('')
    try {
      await admin.setUserModelEntitlement(
        token, clear ? null : { allowedModelIds: ids, dailyCallLimit, spendLimitUsd })
      // Re-read: the account may have spent more while this was open, and the stored policy is
      // what the next edit should start from.
      adopt(await admin.getUserModelEntitlement(token))
      setConfirmRemove(false)
      setFailed(false)
      setMessage('Saved.')
    } catch (err) {
      logRpcFailure('admin.setUserModelEntitlement', err)
      setFailed(true)
      setMessage('Not saved. Check model availability and your admin access, then retry.')
    } finally {
      setBusy(false)
    }
  }

  if (missing) return <p role="alert">No account answers to that handle.</p>
  if (!view) return <Loader />

  // The deployment's enabled models, plus any already-allowed id the catalog does not name: one
  // the user added, or one the deployment has since stopped offering. Either stays visible, so
  // clearing it is deliberate rather than a silent loss.
  const offered = (models?.models ?? [])
    .filter((model) => model.mode !== 'disabled')
    .map((model) => ({ id: model.id, label: model.name }))
  const extra = ids.filter((id) => !offered.some((model) => model.id === id))
    .map((id) => ({ id, label: `${id} (not in the deployment's catalog)` }))
  const assigned = view.policy !== null
  const runnable = assigned && view.policy!.allowedModelIds.length > 0

  return (
    <>
      <header className="space-y-2">
        <p className="font-mono text-xs text-kumo-subtle break-all">{view.user.token}</p>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold text-kumo-strong break-all">
            {reveal ? view.user.name : maskIdentity(view.user.name)}
            {view.user.isAdmin && (
              <span className="ml-2 align-middle rounded-full border border-kumo-line px-2 py-0.5 text-xs font-normal text-kumo-subtle">
                deployment admin
              </span>
            )}
          </h1>
          <label className="flex items-center gap-2 text-sm whitespace-nowrap">
            <Switch aria-label="Show name and email" checked={reveal} onCheckedChange={setReveal} />
            Show name and email
          </label>
        </div>
        <p className="text-sm text-kumo-subtle break-all">
          {reveal ? view.user.id : maskIdentity(view.user.id)}
        </p>
      </header>

      <section className="bg-kumo-elevated border border-kumo-line rounded-xl p-6 space-y-4">
        <h2 className="text-lg font-semibold text-kumo-strong">Usage</h2>
        {view.user.isAdmin && (
          <p className="text-sm text-kumo-subtle">
            A deployment admin is never stopped by these limits. The figures below are still real.
          </p>
        )}
        <UsageMeter
          label="Requests today"
          used={view.usage.used}
          limit={view.usage.limit}
          format={count}
          footnote={`Resets at ${new Date(view.usage.resetAt).toLocaleString()} (UTC midnight).`}
        />
        <UsageMeter
          label="Spent of allowance"
          used={view.usage.spentUsd}
          limit={view.usage.spendLimitUsd}
          format={money}
          footnote={view.usage.spendLimitUsd === null
            ? 'No allowance set, so spend is uncapped. Set one below.'
            : 'Raise the allowance below to give this account more.'}
        />
        <TokenTotals usage={view.usage} />
        <p className="text-sm text-kumo-subtle">
          Lifetime totals, and the money is an estimate: it is this deployment&rsquo;s own
          accounting, not a billing record. Costs are attributed to the account that owns the
          workspace a request ran in, not to whoever sent the message.
        </p>
      </section>

      <section className="bg-kumo-elevated border border-kumo-line rounded-xl p-6 space-y-4">
        <h2 className="text-lg font-semibold text-kumo-strong">Limits</h2>
        <p role="status" className={`text-sm ${failed ? 'text-kumo-danger' : 'text-kumo-subtle'}`}>
          {message || (assigned
            ? (runnable
              ? `This account may run ${view.policy!.allowedModelIds.length === 1
                ? 'one model' : `${view.policy!.allowedModelIds.length} models`}.`
              : 'No model is allowed: this account cannot run a model until one is added below.')
            : 'No per-user policy: this account keeps the deployment defaults.')}
        </p>

        <fieldset disabled={busy} className="space-y-2">
          <legend className="text-sm font-medium">
            Allowed models (none selected denies every model)
          </legend>
          {offered.length === 0 && extra.length === 0 && (
            <p className="text-sm text-kumo-subtle">
              This deployment offers no catalog of its own, so there is nothing to tick. Add a
              model by its ID below.
            </p>
          )}
          {[...offered, ...extra].map((model) => (
            <label key={model.id} className="flex gap-2 items-start text-sm">
              <input
                type="checkbox"
                checked={ids.includes(model.id)}
                onChange={(event) => setIds((previous) => event.target.checked
                  ? [...previous, model.id]
                  : previous.filter((id) => id !== model.id))}
              />
              <span className="break-all">{model.label}</span>
            </label>
          ))}

          {/* A model the user added is not reported here (that is the audited user view's job),
            * and a deployment outside AI Gateway mode has no catalog at all -- so an allowed
            * model can always be named by its ID. The server refuses one the account cannot run. */}
          <div className="pt-1">
            <label htmlFor="entitlement-model-id" className="block text-sm font-medium mb-1">
              Allow a model by ID
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="entitlement-model-id"
                aria-label="Model ID to allow"
                value={draftId}
                maxLength={200}
                placeholder="my-own-model"
                onChange={(event) => setDraftId(event.target.value)}
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={draftId.trim() === '' || ids.includes(draftId.trim())}
                onClick={() => { setIds((p) => [...p, draftId.trim()]); setDraftId('') }}
              >
                Add model
              </Button>
            </div>
          </div>

          <div className="pt-2">
            <label htmlFor="entitlement-spend" className="block text-sm font-medium mb-1">
              Spending allowance (USD)
            </label>
            <Input
              id="entitlement-spend"
              aria-label="Spending allowance in US dollars"
              type="number" min="0" max={String(MAX_SPEND_USD)} step="0.01"
              value={spend}
              placeholder="No cap"
              aria-describedby="entitlement-spend-hint"
              onChange={(event) => setSpend(event.target.value)}
            />
            <p id="entitlement-spend-hint" className="text-sm text-kumo-subtle mt-1">
              Total, not per day, and it does not reset. Leave empty for no cap. Because a
              request&rsquo;s cost is only known once it answers, the request that crosses the line
              is paid for rather than refused.
            </p>
          </div>

          <div className="pt-2">
            <label htmlFor="entitlement-daily-cap" className="block text-sm font-medium mb-1">
              Model requests per day
            </label>
            <Input
              id="entitlement-daily-cap"
              aria-label="Daily model request cap"
              type="number" min="0" max={String(MAX_DAILY_CALLS)} step="1"
              value={limit}
              onChange={(event) => setLimit(event.target.value)}
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button variant="primary" size="sm" loading={busy} onClick={() => void save()}>
              Save limits
            </Button>
          </div>
        </fieldset>

        {assigned && (
          <Button variant="ghost" size="sm" disabled={busy}
            onClick={() => setConfirmRemove(!confirmRemove)}>
            Remove this policy&hellip;
          </Button>
        )}
        {assigned && confirmRemove && (
          <div role="group" aria-label="Confirm removal" className="space-y-2">
            <p className="text-sm text-kumo-subtle">
              Removing the policy leaves this account <strong>unrestricted</strong> — the state of
              accounts that predate per-user limits. It is not a deny-all policy: for an account
              created with one, removing it grants full model access. To deny every model instead,
              save with nothing allowed.
            </p>
            <Button variant="destructive" size="sm" disabled={busy} onClick={() => void save(true)}>
              Remove policy
            </Button>
          </div>
        )}
      </section>
    </>
  )
}
