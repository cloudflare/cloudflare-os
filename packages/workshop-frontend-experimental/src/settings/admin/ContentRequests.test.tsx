// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AdminContentRequest } from '@gadgets/workshop-shared/api'
import { AdminCapabilityProvider, type AdminCapability } from './AdminContext'
import { AdminSummaryProvider, useAdminSummary } from './AdminSummary'
import { ContentRequests } from './ContentRequests'

vi.mock('@/feedbackReports/FeedbackReportsContext', () => ({ useFeedbackReportsShown: () => false }))
vi.mock('./updates/probeRouterTag', () => ({ probeRouterTag: async () => {} }))

const mocks = vi.hoisted(() => ({ reconnecting: false }))
vi.mock('@/rpc/ApiContext', () => ({ useApi: () => ({ user: { id: 'sam' }, reconnecting: mocks.reconnecting }) }))

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
testGlobal.IS_REACT_ACT_ENVIRONMENT = true

const NOW = Date.UTC(2026, 11, 21, 12)

let root: Root | undefined
let host: HTMLElement
beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  mocks.reconnecting = false
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  vi.useRealTimers()
})

// An approval whose grant the workspace has not confirmed, made `minutesAgo` by the server's clock.
const unconfirmed = (minutesAgo: number): AdminContentRequest => ({
  id: 'request-1', workspaceId: 'w-1', workspaceTitle: 'Budget', workspaceOwner: 'Rita', reason: 'A blank chart',
  requestedBy: 'Sam', via: 'api', requestedAt: new Date(NOW - 3_600_000), expiresAt: new Date(NOW + 3_600_000),
  state: 'approved', resolvedBy: 'Ada', resolvedAt: new Date(NOW - minutesAgo * 60_000),
})

// A deployment that answers each read of the requests with the next of `answers`, and the last
// from then on.
const show = async (answers: AdminContentRequest[][]) => {
  let read = 0
  const listContentAccessRequests = vi.fn<() => Promise<AdminContentRequest[]>>(async () => answers[Math.min(read++, answers.length - 1)])
  const admin = { listContentAccessRequests } as unknown as AdminCapability
  host = document.createElement('div')
  root = createRoot(host)
  await act(async () => root!.render(<ContentRequests admin={admin} contentLevel superAdmin />))
  return listContentAccessRequests
}

// A second at a time, as what a read schedules is only set up once React has settled.
const after = async (milliseconds: number) => {
  for (let passed = 0; passed < milliseconds; passed += 1_000) await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
}

it('goes on reading while the deployment says an approval is being confirmed, however long ago this browser’s clock puts it', async () => {
  // By this browser's clock the approval is past when the deployment gives up, which the
  // deployment, on its own clock, has not yet done.
  const reads = await show([[unconfirmed(20)], [unconfirmed(20)], [{ ...unconfirmed(20), grantId: 'grant-1' }]])
  expect(host.textContent).toContain('Being confirmed')
  expect(reads).toHaveBeenCalledTimes(1)

  await after(3_000)
  expect(reads).toHaveBeenCalledTimes(2)
  await after(3_000)
  expect(reads).toHaveBeenCalledTimes(3)
  expect(host.textContent).not.toContain('Being confirmed')

  // Settled, so nothing more is read.
  await after(120_000)
  expect(reads).toHaveBeenCalledTimes(3)
})

it('reads often while an approval is new to the page, and seldom after', async () => {
  const reads = await show([[unconfirmed(0)]])
  await after(60_000)
  const often = reads.mock.calls.length
  expect(often).toBe(21)

  await after(60_000)
  expect(reads.mock.calls.length - often).toBe(2)
})

it('tells the ways to the part how many wait as each read finds them, so that they do not go on counting one another admin decided', async () => {
  const waiting: AdminContentRequest = { ...unconfirmed(0), id: 'request-2', state: 'pending', resolvedBy: undefined, resolvedAt: undefined }
  // The queue lists them all, and is read again while an approval is being confirmed. The
  // summary asks for those that wait alone, once.
  let read = 0
  const queue = [[waiting, unconfirmed(0)], [{ ...waiting, state: 'denied' as const, resolvedBy: 'Ada', resolvedAt: new Date(NOW) }, unconfirmed(0)]]
  const admin = {
    getSettings: async () => ({}),
    getUpdateStatus: async () => null,
    listContentAccessRequests: async (options?: { pending?: boolean }) => (options?.pending ? [waiting] : queue[Math.min(read++, queue.length - 1)]),
  } as unknown as AdminCapability
  let counted: number | undefined
  const Probe = () => {
    counted = useAdminSummary().summary.pending?.length
    return null
  }
  host = document.createElement('div')
  root = createRoot(host)
  await act(async () => root!.render(
    <AdminCapabilityProvider admin={admin}>
      <AdminSummaryProvider>
        <Probe />
        <ContentRequests admin={admin} contentLevel superAdmin />
      </AdminSummaryProvider>
    </AdminCapabilityProvider>,
  ))
  expect(counted).toBe(1)

  // Another admin denies it, which the next read of the queue finds.
  await after(3_000)
  expect(host.textContent).toContain('No request is waiting.')
  expect(counted).toBe(0)
})

it('has the summary count those that wait again when a decision settles after the part was left', async () => {
  const waiting: AdminContentRequest = { ...unconfirmed(0), id: 'request-2', state: 'pending', requestedBy: 'Rita', resolvedBy: undefined, resolvedAt: undefined }
  let denied = false
  let answer!: () => void
  const answered = new Promise<void>((resolve) => { answer = resolve })
  const admin = {
    getSettings: async () => ({}),
    getUpdateStatus: async () => null,
    listContentAccessRequests: async () => (denied ? [] : [waiting]),
    denyContentAccess: async () => {
      await answered
      denied = true
    },
  } as unknown as AdminCapability
  let counted: number | undefined
  const Probe = () => {
    counted = useAdminSummary().summary.pending?.length
    return null
  }
  const page = (queue: boolean) => (
    <AdminCapabilityProvider admin={admin}>
      <AdminSummaryProvider>
        <Probe />
        {queue && <ContentRequests admin={admin} contentLevel superAdmin />}
      </AdminSummaryProvider>
    </AdminCapabilityProvider>
  )
  host = document.createElement('div')
  root = createRoot(host)
  await act(async () => root!.render(page(true)))
  expect(counted).toBe(1)

  // Denied, and another part is gone to before the deployment answers: the queue is not there
  // to read the requests again.
  await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Deny')!.click())
  await act(async () => root!.render(page(false)))
  expect(counted).toBe(1)
  await act(async () => {
    answer()
    await answered
  })
  await after(1_000)
  expect(counted).toBe(0)
})

it('reads nothing again over a lost connection', async () => {
  mocks.reconnecting = true
  const reads = await show([[unconfirmed(0)]])
  await after(60_000)
  expect(reads).toHaveBeenCalledTimes(1)
})
