import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import type { RpcStub } from 'capnweb'
import { Button, Input, Loader, Switch } from '@cloudflare/kumo'
import type { AdminApi, AdminUserPage, AdminUserRecord } from '@gadgets/workshop-shared/api'
import { logRpcFailure } from '../../rpcErrors'
import { maskIdentity } from './usage'

/**
 * The deployment's accounts, as the Admin area's Users tab lists them: who exists, under an
 * opaque handle, with names and email addresses masked until an admin asks for them. Opening one
 * goes to its own page, where that account's usage and limits live.
 *
 * The masking is a courtesy to whoever is standing behind the admin, not an access control: an
 * admin who can list accounts can reveal them, and the names are in the response either way.
 */
export function AdminUsersPanel({ admin }: { admin: RpcStub<AdminApi> }) {
  const [page, setPage] = useState<AdminUserPage | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reveal, setReveal] = useState(false)

  async function load(cursor?: string, search = query) {
    setBusy(true)
    setError('')
    try {
      const next = await admin.listUsers({ query: search, cursor, limit: 50 })
      setPage((previous) => (cursor && previous
        ? { ...next, users: [...previous.users, ...next.users] }
        : next))
    } catch (err) {
      logRpcFailure('admin.listUsers', err)
      setError('Could not load the account list. Try again.')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void load(undefined, '')
    // Once, on open: the search below reloads it deliberately.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [admin])

  return (
    <div className="bg-kumo-elevated border border-kumo-line rounded-xl p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-kumo-strong">Accounts</h2>
          <p className="text-sm text-kumo-subtle mt-0.5">
            Every account on this deployment. Open one to see what it has used and to set which
            models it may run, how many requests a day, and what it may spend. This does not decide
            who may sign in: if Cloudflare Access protects this deployment, admission stays in the
            Access policy.
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm whitespace-nowrap">
          <Switch
            aria-label="Show names and email addresses"
            checked={reveal}
            onCheckedChange={setReveal}
          />
          Show names and emails
        </label>
      </div>

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void load()
        }}
      >
        <Input
          aria-label="Find an account"
          value={query}
          maxLength={1000}
          disabled={busy}
          placeholder="Filter by name or email"
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button type="submit" variant="secondary" size="sm" loading={busy}>Search</Button>
      </form>

      {error && <p role="alert" className="text-sm text-kumo-danger">{error}</p>}

      {page === null ? <Loader /> : page.users.length === 0 ? (
        <p className="text-sm text-kumo-subtle">
          {query ? 'No account matches that.' : 'No accounts yet.'}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="text-left text-kumo-subtle border-b border-kumo-line">
                <th scope="col" className="py-2 pr-4 font-medium">Account</th>
                <th scope="col" className="py-2 pr-4 font-medium">Name</th>
                <th scope="col" className="py-2 pr-4 font-medium">Email</th>
                <th scope="col" className="py-2 font-medium"><span className="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody>
              {page.users.map((user) => <Row key={user.token} user={user} reveal={reveal} />)}
            </tbody>
          </table>
        </div>
      )}

      {page?.nextCursor && (
        <Button variant="ghost" size="sm" disabled={busy}
          onClick={() => void load(page.nextCursor)}>
          Load more accounts
        </Button>
      )}
    </div>
  )
}

function Row({ user, reveal }: { user: AdminUserRecord; reveal: boolean }) {
  return (
    <tr className="border-b border-kumo-line last:border-0">
      {/* The handle, not the address: what an admin can read aloud, paste into a ticket, or leave
          in a browser history without carrying someone's email with it. */}
      <td className="py-2 pr-4 font-mono text-xs break-all">{user.token.slice(0, 12)}</td>
      <td className="py-2 pr-4 break-all">
        {reveal ? user.name : maskIdentity(user.name)}
        {user.isAdmin && (
          <span className="ml-2 rounded-full border border-kumo-line px-2 py-0.5 text-xs text-kumo-subtle">
            admin
          </span>
        )}
      </td>
      <td className="py-2 pr-4 break-all text-kumo-subtle">
        {reveal ? user.id : maskIdentity(user.id)}
      </td>
      <td className="py-2 text-right whitespace-nowrap">
        <Link to="/admin/users/$token" params={{ token: user.token }} className="underline">
          Usage and limits
        </Link>
      </td>
    </tr>
  )
}
