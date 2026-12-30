import { useState } from 'react'
import { ADMIN_GRANT_ERROR_CODES, createAdminGrantError, type AdminContentRequest, type AdminSettingsView, type AdminWorkspaceRecord } from '@gadgets/workshop-shared/api'
import { Button } from '@gadgets/ui'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { AdminCapabilityProvider } from '@/settings/admin/AdminContext'
import { AdminWorkspaceSettings } from '@/settings/admin/AdminWorkspaceSettings'
import { never, PREVIEW_ADMIN_SETTINGS, previewAdmin, previewDelay } from './adminPreview'
import { Section } from './Section'

// Told from now: a transfer held for over a day is over, and would not be shown as held.
const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000)

// The admin the part is shown to.
const SESSION: ApiSession = {
  api: {} as ApiSession['api'],
  user: { type: 'user', id: 'ada', name: 'Ada Lovelace' },
  userChanged: () => {},
  reconnecting: false,
}

const MARGARET = { id: 'margaret', name: 'Margaret Hamilton' }
const LINUS = { id: 'linus', name: 'Linus' }

const WORKSPACES: AdminWorkspaceRecord[] = [
  { id: '1f0c9a52e7d44b8f9c3a6d5e2b7f1a40c8e3d6b9a2f5c7e1d4b8a3f6c9e2d5b7', title: 'Roadmap', owner: MARGARET, lastActive: at(3) },
  { id: '2a7d4e91c3f85b6a0d2e7c4f9b1a6d3e8c5f2a7b4d9e1c6f3a8b5d2e7c4f9a1b', title: 'Launch tracker', owner: MARGARET, lastActive: at(30) },
  { id: '3c8e5f2a7b4d9e1c6f3a8b5d2e7c4f9a1b6d3e8c5f2a7b4d9e1c6f3a8b5d2e7c', title: 'Standup notes', owner: MARGARET },
  { id: '4d9f6a3b8c5e2f7a4b9d1e6c3f8a5b2d7e4c9f1a6b3d8e5c2f7a4b9d1e6c3f8a', title: 'Quarterly report', owner: LINUS, lastActive: at(50) },
  { id: '5e1a7b4c9d6f3a8b5c2e7d4f9a1b6c3e8d5f2a7b4c9d6e1f3a8b5c2d7e4f9a1b', title: '', owner: LINUS, lastActive: at(200) },
]

const request = (workspace: AdminWorkspaceRecord, patch: Partial<AdminContentRequest>): AdminContentRequest => ({
  id: crypto.randomUUID(), workspaceId: workspace.id, workspaceTitle: workspace.title, workspaceOwner: workspace.owner.id,
  reason: 'Margaret moved teams; Grace runs these now', requestedBy: 'grace', via: 'api', requestedAt: at(0.5), expiresAt: at(-23.5), state: 'pending',
  transfer: { newOwner: 'grace', keepPreviousOwner: true },
  ...patch,
})

const STATES = {
  ready: 'A super admin',
  regular: 'Not a super admin',
  waiting: 'With transfers waiting',
  held: 'Held for a new owner',
  empty: 'With none',
  loading: 'Loading',
  failed: 'Couldn’t load',
  requests: 'Couldn’t load the requests',
} as const
type State = keyof typeof STATES

// A fake deployment for one state, which keeps what is changed in it, narrows its workspaces as
// the server would and pages them two to a page.
const fakeFor = (state: State) => {
  const settings: AdminSettingsView = { ...PREVIEW_ADMIN_SETTINGS, superAdmin: state !== 'regular' }
  let workspaces = state === 'empty' ? [] : WORKSPACES
  let requests: AdminContentRequest[] = state === 'waiting'
    ? [request(WORKSPACES[1]!, {}), request(WORKSPACES[3]!, { requestedBy: 'ada', reason: 'Linus asked to hand it over', transfer: { newOwner: 'margaret', keepPreviousOwner: false } })]
    : state === 'held'
      ? [
          request(WORKSPACES[0]!, { state: 'approved', resolvedBy: 'ada', resolvedAt: at(1), transfer: { newOwner: 'grace', keepPreviousOwner: true, completed: false } }),
          request(WORKSPACES[2]!, { state: 'failed', error: 'The workspace gave no answer.', resolvedBy: 'ada', resolvedAt: at(2) }),
        ]
      : []
  // Carries a transfer out, where nothing in the workspace asks its new owner for an account.
  const complete = (made: AdminContentRequest): AdminContentRequest => {
    const { newOwner, keepPreviousOwner } = made.transfer!
    workspaces = workspaces.map((workspace) => (workspace.id === made.workspaceId ? { ...workspace, owner: { id: newOwner, name: newOwner } } : workspace))
    const settled: AdminContentRequest = { ...made, state: 'approved', resolvedBy: 'ada', resolvedAt: new Date(), transfer: { newOwner, keepPreviousOwner, completed: true } }
    requests = [...requests.filter(({ id }) => id !== made.id), settled]
    return settled
  }
  return previewAdmin({
    getSettings: async () => settings,
    listWorkspaces: async (query = {}) => {
      if (state === 'loading') return never()
      await previewDelay()
      if (state === 'failed') throw new Error('The deployment didn’t answer.')
      const words = query.query?.toLowerCase()
      const matching = workspaces.filter((workspace) =>
        (!query.owner || workspace.owner.id === query.owner)
        && (!words || [workspace.id, workspace.title, workspace.owner.id].some((text) => text.toLowerCase().includes(words))))
      const from = Number(query.cursor ?? 0)
      return { workspaces: matching.slice(from, from + 2), ...(from + 2 < matching.length && { nextCursor: String(from + 2) }) }
    },
    listContentAccessRequests: async () => {
      await previewDelay()
      if (state === 'requests') throw new Error('The deployment didn’t answer.')
      return requests
    },
    requestOwnershipTransfer: async (workspaceId, newOwner, keepPreviousOwner, reason) => {
      await previewDelay()
      if (newOwner === 'nobody') throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.newOwnerNotFound)
      const made = request(workspaces.find(({ id }) => id === workspaceId)!, { requestedBy: 'ada', reason, requestedAt: new Date(), transfer: { newOwner, keepPreviousOwner } })
      requests = [...requests, made]
      // A super admin's own is approved as it is asked for.
      return settings.superAdmin ? complete(made) : made
    },
    approveOwnershipTransfer: async (id) => {
      await previewDelay()
      const made = requests.find((stored) => stored.id === id && stored.state === 'pending')
      if (!made) throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestNotPending)
      return complete(made)
    },
    denyOwnershipTransfer: async (id) => {
      await previewDelay()
      requests = requests.map((stored) => (stored.id === id ? { ...stored, state: 'denied', resolvedBy: 'ada', resolvedAt: new Date() } : stored))
    },
  })
}

/** The deployment's Workspaces part, over a fake deployment, in each of its states. */
export const AdminWorkspacesPreview = () => {
  const [state, setState] = useState<State>('ready')
  return (
    <Section title="AdminWorkspaceSettings (an admin’s Workspaces part: the deployment’s workspaces two to a page, narrowed by owner or by words; one or several transferred from a dialog that says what a transfer does, a new owner called nobody being refused; a super admin’s transfer carried out as it is asked for and anyone else’s left waiting; the transfers waiting for a super admin, approved after asking or denied; a workspace held for its new owner, with the way to copy its link, and one whose last approval was not confirmed; with none; while it loads; and when the workspaces, or the requests, could not be loaded)">
      <div className="flex w-full flex-col gap-3">
        <div className="flex flex-wrap gap-1.5">
          {Object.entries(STATES).map(([key, label]) => (
            <Button key={key} variant={key === state ? 'primary' : 'secondary'} onClick={() => setState(key as State)}>{label}</Button>
          ))}
        </div>
        <div className="flex w-full max-w-3xl flex-col gap-12 rounded-3xl bg-kumo-base py-6 ring-1 ring-kumo-line">
          {/* A deployment of its own for each state, as the part reads it once. */}
          <ApiContext value={SESSION}>
            <AdminCapabilityProvider key={state} admin={fakeFor(state)}>
              <AdminWorkspaceSettings />
            </AdminCapabilityProvider>
          </ApiContext>
        </div>
      </div>
    </Section>
  )
}
