/* eslint-disable react/react-in-jsx-scope */

// The admin Workspaces tab in Chromium, for what jsdom does not model: where focus goes when the
// transfer dialog closes over a row that no longer offers a transfer. What the tab shows and the
// calls it makes are tested in its jsdom suite.

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { RpcStub } from 'capnweb'
import type { AdminApi, AdminContentRequest, AdminWorkspaceRecord } from '@gadgets/workshop-shared/api'
import '../../styles.css'

vi.mock('@cloudflare/kumo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cloudflare/kumo')>()),
  useKumoToastManager: () => ({ add: () => {} }),
}))

import { AdminWorkspacesPanel, NO_TRANSFER_OUTCOMES } from './AdminWorkspacesPanel'

const LAUNCH: AdminWorkspaceRecord = {
  id: 'ws-launch', title: 'Launch tracker', owner: { id: 'owner@example.test', name: 'Owen' },
}

const transferred: AdminContentRequest = {
  id: 'request-1',
  workspaceId: LAUNCH.id,
  workspaceTitle: LAUNCH.title,
  workspaceOwner: LAUNCH.owner.id,
  transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true },
  reason: 'Its owner moved teams',
  requestedBy: 'bob@example.test',
  via: 'api',
  requestedAt: new Date('2026-10-21T11:45:00Z'),
  expiresAt: new Date('2026-10-22T11:45:00Z'),
  state: 'approved',
}

const admin = {
  getSettings: async () => ({ superAdmin: true }),
  listWorkspaces: async () => ({ workspaces: [LAUNCH] }),
  listContentAccessRequests: async () => [],
  requestOwnershipTransfer: async () => transferred,
} as unknown as RpcStub<AdminApi>

const Held = () => {
  const [outcomes, setOutcomes] = useState(NO_TRANSFER_OUTCOMES)
  return (
    <AdminWorkspacesPanel
      admin={admin} userId="bob@example.test" superAdmin outcomes={outcomes} onOutcomesChange={setOutcomes}
    />
  )
}

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
})

it('moves focus to the results once a transfer asked for from the keyboard has answered', async () => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => root!.render(<Held />))

  const open = page.getByRole('button', { name: 'Transfer Launch tracker' })
  await expect.element(open).toBeVisible()
  ;(open.element() as HTMLElement).focus()
  await userEvent.keyboard('{Enter}')
  await userEvent.fill(page.getByLabelText('New owner'), 'alice@example.test')
  await userEvent.fill(page.getByLabelText('Reason'), 'Its owner moved teams')
  ;(page.getByRole('button', { name: 'Transfer', exact: true }).element() as HTMLElement).focus()
  await userEvent.keyboard('{Enter}')

  const heading = page.getByRole('heading', { name: 'Last transfer' })
  await expect.element(heading).toBeVisible()
  await expect.poll(() => document.activeElement === heading.element()).toBe(true)
  // It stays there: the listing that follows takes the row's button away.
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(document.activeElement).toBe(heading.element())
})
