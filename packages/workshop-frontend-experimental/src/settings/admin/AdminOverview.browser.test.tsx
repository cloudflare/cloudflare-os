/* eslint-disable react/react-in-jsx-scope */
// The Overview in Chromium: what it says of a deployment whose backend says less than this app
// knows to ask for, and of a figure the audit log gives only the top of.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AdminAuditStats, AdminSettingsView } from '@gadgets/workshop-shared/api'
import { AdminCapabilityProvider, type AdminCapability } from './AdminContext'
import { AdminOverview } from './AdminOverview'
import { AdminSummaryPreview, AdminSummaryProvider } from './AdminSummary'

vi.mock('@/feedbackReports/FeedbackReportsContext', async (original) => ({
  ...(await original<typeof import('@/feedbackReports/FeedbackReportsContext')>()),
  useFeedbackReportsShown: () => false,
}))
vi.mock('./updates/probeRouterTag', () => ({ probeRouterTag: async () => {} }))
vi.mock('@/rpc/serverConfig', async (original) => ({
  ...(await original<typeof import('@/rpc/serverConfig')>()),
  useServerConfig: () => undefined,
}))
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

// A week in which `admins` of them did something.
const statsOf = (admins: number): AdminAuditStats => ({
  days: 7, totalEvents: 40, byDay: [], writes: 0, contentReads: 2,
  topAdmins: Array.from({ length: admins }, (_, index) => ({ admin: `admin-${index}`, count: 4 })),
})

const show = async (settings: Partial<AdminSettingsView>, stats: AdminAuditStats) => {
  const admin = { getAdminAuditStats: async () => stats } as unknown as AdminCapability
  await act(async () => root.render(
    <AdminCapabilityProvider admin={admin}>
      <AdminSummaryPreview summary={{ settings: settings as AdminSettingsView, update: null, pending: [] }}>
        <AdminOverview onOpen={() => {}} />
      </AdminSummaryPreview>
    </AdminCapabilityProvider>,
  ))
  await vi.waitFor(() => expect(container.textContent).toContain('40'))
}

it('says what a backend older than the audit log says, and nothing of how far admins may look', async () => {
  await show({ superAdmin: true, gatewayModels: undefined }, statsOf(2))
  expect(container.textContent).toContain('Super admin')
  expect(container.textContent).not.toContain('The most admins may see')
})

it('says how far admins may look where the backend says', async () => {
  await show({
    superAdmin: false, adminWorkspaceAccess: { effective: 'metadata', chosen: 'metadata', max: 'content' },
    adminAuditRetentionDays: { effective: 365, chosen: 365, min: 90 },
  }, statsOf(2))
  expect(container.textContent).toContain('The most admins may see')
})

it('counts the admins active while the audit log’s ranking of them is short of its length', async () => {
  await show({}, statsOf(3))
  expect(container.textContent).toContain('3admins active')
})

it('says at least as many admins were active as the ranking holds once it is full, as it may leave some out', async () => {
  await show({}, statsOf(10))
  expect(container.textContent).toContain('10+admins active')
})

it('says what it could not check for something that waits, rather than go on checking, and checks again when asked', async () => {
  let fails = true
  const listContentAccessRequests = vi.fn<() => Promise<never[]>>(async () => {
    if (fails) throw new Error('No such method.')
    return []
  })
  const admin = {
    getAdminAuditStats: async () => statsOf(2),
    getSettings: async () => ({}) as AdminSettingsView,
    getUpdateStatus: async () => null,
    listContentAccessRequests,
  } as unknown as AdminCapability
  await act(async () => root.render(
    <AdminCapabilityProvider admin={admin}>
      <AdminSummaryProvider>
        <AdminOverview onOpen={() => {}} />
      </AdminSummaryProvider>
    </AdminCapabilityProvider>,
  ))
  await vi.waitFor(() => expect(container.textContent).toContain('Couldn’t check requests to read content.'))
  expect(container.textContent).not.toContain('Checking what needs you')
  expect(container.textContent).not.toContain('Nothing needs you right now.')

  fails = false
  await act(async () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Try again')!.click())
  await vi.waitFor(() => expect(container.textContent).toContain('Nothing needs you right now.'))
  expect(listContentAccessRequests).toHaveBeenCalledTimes(2)
})

