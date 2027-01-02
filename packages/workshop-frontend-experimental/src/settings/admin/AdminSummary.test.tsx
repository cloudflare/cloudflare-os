// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AdminFeedbackReport, AdminFeedbackReportQuery, AdminSettingsView } from '@gadgets/workshop-shared/api'
import { AdminCapabilityProvider, AdminProvider, type AdminCapability } from './AdminContext'
import { AdminSummaryProvider, useAdminSummary } from './AdminSummary'
import { useAdminSettings } from './useAdminSettings'

vi.mock('@/feedbackReports/FeedbackReportsContext', () => ({ useFeedbackReportsShown: () => true }))
vi.mock('./updates/probeRouterTag', () => ({ probeRouterTag: async () => {} }))
// The connection `AdminProvider` asks for its capability over, where a test holds one that way.
const connection = vi.hoisted(() => ({ session: { api: {}, reconnecting: false } as { api: object; reconnecting: boolean } }))
vi.mock('@/rpc/ApiContext', async (original) => ({ ...(await original<object>()), useApi: () => connection.session }))

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
testGlobal.IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
})

const report = (id: string, status: AdminFeedbackReport['status'], daysAgo: number): AdminFeedbackReport => ({
  id, status, text: 'The chart is blank', filedAt: new Date(Date.UTC(2026, 11, 21 - daysAgo)), updatedAt: new Date(Date.UTC(2026, 11, 21 - daysAgo)),
  reporter: { id: 'rita', name: 'Rita' }, context: {}, images: [], links: [],
})

// A deployment whose unassigned reports are `reports`, listed a page at a time as the server lists them.
const fakeAdmin = (reports: AdminFeedbackReport[], settings: Partial<AdminSettingsView> = {}) => {
  let stored = settings as AdminSettingsView
  const listFeedbackReports = vi.fn<(query: AdminFeedbackReportQuery) => Promise<{ reports: AdminFeedbackReport[]; nextCursor?: string }>>(async ({ status, limit = 50 }) => {
    const matching = reports.filter((listed) => status === undefined || listed.status === status)
    return { reports: matching.slice(0, limit), ...(matching.length > limit && { nextCursor: 'more' }) }
  })
  const admin = {
    getSettings: async () => stored,
    getUpdateStatus: async () => null,
    listContentAccessRequests: async () => [],
    listFeedbackReports,
    setSiteName: async (siteName: string) => { stored = { ...stored, siteName } },
  } as unknown as AdminCapability
  return { admin, listFeedbackReports }
}

// The summary's own ways in, as the probe last saw them.
let told: ReturnType<typeof useAdminSummary> | undefined
const seenSummary = () => told!

const render = async (admin: AdminCapability) => {
  const seen: { summary: ReturnType<typeof useAdminSummary>['summary']; settings: ReturnType<typeof useAdminSettings> }[] = []
  const Probe = () => {
    told = useAdminSummary()
    seen.push({ summary: told.summary, settings: useAdminSettings() })
    return null
  }
  root = createRoot(document.createElement('div'))
  await act(async () => root!.render(<AdminCapabilityProvider admin={admin}><AdminSummaryProvider><Probe /></AdminSummaryProvider></AdminCapabilityProvider>))
  return seen
}

it('counts an open report nobody holds that a page of closed ones would hide', async () => {
  // Sixty closed since, each newer than the one still open.
  const closed = Array.from({ length: 60 }, (_, index) => report(`closed-${index}`, 'closed', index))
  const { admin, listFeedbackReports } = fakeAdmin([...closed, report('open-1', 'new', 90)])
  const seen = await render(admin)
  expect(seen.at(-1)!.summary.unassigned).toEqual({ count: 1, more: false, oldest: report('open-1', 'new', 90).filedAt, status: 'new' })
  // Asked status by status, and never for the closed.
  for (const [query] of listFeedbackReports.mock.calls) expect(query).toMatchObject({ unassigned: true })
  expect(listFeedbackReports.mock.calls.map(([query]) => query.status)).not.toContain('closed')
  expect(listFeedbackReports.mock.calls.map(([query]) => query.status)).not.toContain(undefined)
})

it('says there are more where a status holds more than a page, and names no status where they differ', async () => {
  const many = Array.from({ length: 51 }, (_, index) => report(`new-${index}`, 'new', index))
  const seen = await render(fakeAdmin([...many, report('waiting', 'waitingOnReporter', 3)]).admin)
  expect(seen.at(-1)!.summary.unassigned).toMatchObject({ count: 51, more: true })
  expect(seen.at(-1)!.summary.unassigned?.status).toBeUndefined()
})

it('is told the settings a part shows after a change, so that the rest of the admin area goes by them', async () => {
  const seen = await render(fakeAdmin([], { siteName: 'Workshop' }).admin)
  expect(seen.at(-1)!.summary.settings?.siteName).toBe('Workshop')
  await act(async () => seen.at(-1)!.settings.change((shown) => ({ ...shown, siteName: 'Studio' }), (admin) => admin.setSiteName('Studio')))
  expect(seen.at(-1)!.summary.settings?.siteName).toBe('Studio')
})

it('leaves out a read of the settings that started before a part told it newer ones', async () => {
  // The summary's own read answers only once the test says so.
  let answer!: (settings: AdminSettingsView) => void
  const admin = {
    getSettings: () => new Promise<AdminSettingsView>((resolve) => { answer = resolve }),
    getUpdateStatus: async () => null,
    listContentAccessRequests: async () => [],
    listFeedbackReports: async () => ({ reports: [] }),
  } as unknown as AdminCapability
  const seen: ReturnType<typeof useAdminSummary>[] = []
  const Probe = () => {
    seen.push(useAdminSummary())
    return null
  }
  root = createRoot(document.createElement('div'))
  await act(async () => root!.render(<AdminCapabilityProvider admin={admin}><AdminSummaryProvider><Probe /></AdminSummaryProvider></AdminCapabilityProvider>))

  await act(async () => seen.at(-1)!.reading('settings')({ siteName: 'Saved since' } as AdminSettingsView))
  await act(async () => answer({ siteName: 'Read before' } as AdminSettingsView))
  expect(seen.at(-1)!.summary.settings?.siteName).toBe('Saved since')
})

it('goes by the read that started later, whichever answers first', async () => {
  const admin = {
    getSettings: async () => ({ siteName: 'At first' }) as AdminSettingsView,
    getUpdateStatus: async () => null,
    listContentAccessRequests: async () => [],
    listFeedbackReports: async () => ({ reports: [] }),
  } as unknown as AdminCapability
  const seen: ReturnType<typeof useAdminSummary>[] = []
  const Probe = () => {
    seen.push(useAdminSummary())
    return null
  }
  root = createRoot(document.createElement('div'))
  await act(async () => root!.render(<AdminCapabilityProvider admin={admin}><AdminSummaryProvider><Probe /></AdminSummaryProvider></AdminCapabilityProvider>))
  const { reading } = seen.at(-1)!
  const named = (siteName: string) => ({ siteName }) as AdminSettingsView

  // One part's read after it saved, which is slow, and then another's after a later save.
  const older = reading('settings')
  const newer = reading('settings')
  await act(async () => newer(named('Saved second')))
  await act(async () => older(named('Saved first')))
  expect(seen.at(-1)!.summary.settings?.siteName).toBe('Saved second')

  // Answering in the order they started, each is taken in turn.
  const first = reading('settings')
  const second = reading('settings')
  await act(async () => first(named('Third')))
  expect(seen.at(-1)!.summary.settings?.siteName).toBe('Third')
  await act(async () => second(named('Fourth')))
  expect(seen.at(-1)!.summary.settings?.siteName).toBe('Fourth')
})

it('takes a change a part shows by the fields it changed, leaving what another part told since', async () => {
  const seen = await render(fakeAdmin([], { siteName: 'Workshop', signupsEnabled: false }).admin)
  // Another part saved since this one read the settings, which this one's own copy does not have.
  await act(async () => seenSummary().reading('settings')({ siteName: 'Workshop', signupsEnabled: true } as AdminSettingsView))
  expect(seen.at(-1)!.summary.settings?.signupsEnabled).toBe(true)

  await act(async () => seen.at(-1)!.settings.change((shown) => ({ ...shown, siteName: 'Studio' }), (admin) => admin.setSiteName('Studio')))
  expect(seen.at(-1)!.summary.settings).toMatchObject({ siteName: 'Studio', signupsEnabled: true })
})

it('takes what a read that started before a change answers of every setting but the one changed', async () => {
  const seen = await render(fakeAdmin([], { siteName: 'Workshop', signupsEnabled: false }).admin)
  // Another part saved sign-ups and reads the settings again, which is slow to answer.
  const reload = seenSummary().reading('settings')
  // Meanwhile this part saves the site name.
  await act(async () => seen.at(-1)!.settings.change((shown) => ({ ...shown, siteName: 'Studio' }), (admin) => admin.setSiteName('Studio')))
  // The reload answers: it started before the name was saved, and after sign-ups were.
  await act(async () => reload({ siteName: 'Workshop', signupsEnabled: true } as AdminSettingsView))
  expect(seen.at(-1)!.summary.settings).toMatchObject({ siteName: 'Studio', signupsEnabled: true })

  // A read that starts after the change is taken whole.
  await act(async () => seenSummary().reading('settings')({ siteName: 'Atelier', signupsEnabled: true } as AdminSettingsView))
  expect(seen.at(-1)!.summary.settings?.siteName).toBe('Atelier')
})

it('says which of what it reads could not be read, apart from what is still on its way, and asks again when told to', async () => {
  let fails = true
  const admin = {
    getSettings: async () => ({ siteName: 'Workshop' }) as AdminSettingsView,
    getUpdateStatus: async () => null,
    // As on a backend older than the requests, or over a call that failed.
    listContentAccessRequests: async () => {
      if (fails) throw new Error('No such method.')
      return []
    },
    listFeedbackReports: async () => ({ reports: [] }),
  } as unknown as AdminCapability
  const seen: ReturnType<typeof useAdminSummary>[] = []
  const Probe = () => {
    seen.push(useAdminSummary())
    return null
  }
  root = createRoot(document.createElement('div'))
  await act(async () => root!.render(<AdminCapabilityProvider admin={admin}><AdminSummaryProvider><Probe /></AdminSummaryProvider></AdminCapabilityProvider>))
  expect([...seen.at(-1)!.unread]).toEqual(['pending'])
  expect(seen.at(-1)!.summary.pending).toBeUndefined()

  fails = false
  await act(async () => seen.at(-1)!.refresh())
  expect([...seen.at(-1)!.unread]).toEqual([])
  expect(seen.at(-1)!.summary.pending).toEqual([])
})

it('no longer says a part could not be read once a later read of it answers, and is not told so by an older one that fails after', async () => {
  // The update status cannot be read as the admin area opens.
  const admin = {
    getSettings: async () => ({ siteName: 'Workshop' }) as AdminSettingsView,
    getUpdateStatus: async () => { throw new Error('The router did not answer.') },
    listContentAccessRequests: async () => [],
    listFeedbackReports: async () => ({ reports: [] }),
  } as unknown as AdminCapability
  const seen: ReturnType<typeof useAdminSummary>[] = []
  const Probe = () => {
    seen.push(useAdminSummary())
    return null
  }
  root = createRoot(document.createElement('div'))
  await act(async () => root!.render(<AdminCapabilityProvider admin={admin}><AdminSummaryProvider><Probe /></AdminSummaryProvider></AdminCapabilityProvider>))
  expect([...seen.at(-1)!.unread]).toEqual(['update'])

  // The Updates part reads it since, and says so.
  const older = seen.at(-1)!.reading('update')
  await act(async () => seen.at(-1)!.reading('update')(null))
  expect([...seen.at(-1)!.unread]).toEqual([])
  expect(seen.at(-1)!.summary.update).toBeNull()

  // A read that started before that one fails late: what was read since stands.
  await act(async () => older.failed())
  expect([...seen.at(-1)!.unread]).toEqual([])
})


it('reads nothing over a lost connection, though asked to, and reads it all again over the next', async () => {
  // A connection whose capability answers until the connection is lost, and fails from then on.
  const connected = () => {
    const state = { lost: false }
    const listContentAccessRequests = vi.fn<() => Promise<never[]>>(async () => {
      if (state.lost) throw new Error('The connection was lost.')
      return []
    })
    const admin = {
      getSettings: async () => ({}),
      getUpdateStatus: async () => null,
      listContentAccessRequests,
      listFeedbackReports: async () => ({ reports: [] }),
      [Symbol.dispose]: () => { state.lost = true },
    }
    return { api: { getAdminApi: () => admin }, listContentAccessRequests }
  }
  const seen: ReturnType<typeof useAdminSummary>[] = []
  const Probe = () => {
    seen.push(useAdminSummary())
    return null
  }
  const page = () => <AdminProvider enabled><AdminSummaryProvider><Probe /></AdminSummaryProvider></AdminProvider>
  const first = connected()
  connection.session = { api: first.api, reconnecting: false }
  root = createRoot(document.createElement('div'))
  await act(async () => root!.render(page()))
  expect(seen.at(-1)!.summary.pending).toEqual([])
  expect(first.listContentAccessRequests).toHaveBeenCalledTimes(1)

  // The connection is lost, and a decision that settles then asks for what waits to be read again.
  connection.session = { api: first.api, reconnecting: true }
  await act(async () => root!.render(page()))
  await act(async () => seen.at(-1)!.refresh())
  expect(first.listContentAccessRequests).toHaveBeenCalledTimes(1)
  // What was read is not said to be unreadable.
  expect([...seen.at(-1)!.unread]).toEqual([])

  const second = connected()
  connection.session = { api: second.api, reconnecting: false }
  await act(async () => root!.render(page()))
  expect(second.listContentAccessRequests).toHaveBeenCalledTimes(1)
  expect([...seen.at(-1)!.unread]).toEqual([])
})
