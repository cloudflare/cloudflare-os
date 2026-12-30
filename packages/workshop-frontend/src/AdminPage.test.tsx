// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminApi, AdminResourceVendor, AdminSettingsView } from '@gadgets/workshop-shared/api'
import type * as AuditPanel from './features/admin-audit/AdminAuditPanel'
import type * as ReportsPanel from './features/admin-reports/AdminReportsPanel'

type AuditPanelProps = ComponentProps<typeof AuditPanel.AdminAuditPanel>
type ReportsPanelProps = ComponentProps<typeof ReportsPanel.AdminReportsPanel>

const { getAdminApi, addToast, route, panels, flags } = vi.hoisted(() => ({
  getAdminApi: vi.fn<() => Promise<unknown>>(),
  addToast: vi.fn<(toast: { title: string; variant: string }) => void>(),
  // The page's URL search, and the navigation it asks for.
  route: {
    search: { tab: 'gatekeepers' } as Record<string, unknown>,
    navigate: vi.fn<(to: unknown) => Promise<void>>(async () => {}),
  },
  // What the page last handed the Audit panel and the Reports panel.
  panels: { audit: undefined as unknown, reports: undefined as unknown },
  // The user's UI flags by name, each on unless a test turns it off.
  flags: {} as Record<string, boolean>,
}))
const authenticatedApi = { getAdminApi }
vi.mock('./AuthContext', () => ({ useAuthenticatedApi: () => ({ authenticatedApi, isAdmin: true }) }))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => route.navigate, useSearch: () => route.search,
}))
vi.mock('./features/admin-audit/AdminAuditPanel', () => ({
  AdminAuditPanel: (props: AuditPanelProps) => {
    panels.audit = props
    return <div data-testid="audit-panel" />
  },
}))
vi.mock('./features/admin-reports/AdminReportsPanel', () => ({
  AdminReportsPanel: (props: ReportsPanelProps) => {
    panels.reports = props
    return <div data-testid="reports-panel" />
  },
}))
vi.mock('@cloudflare/kumo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cloudflare/kumo')>()),
  useKumoToastManager: () => ({ add: addToast }),
}))
vi.mock('./features/deployment-updates/probeRouterTag', () => ({ probeRouterTag: async () => null }))
vi.mock('./FeatureFlagsContext', () => ({
  useUiFeatureFlag: (name: string) => ({ enabled: flags[name] ?? true, loading: false }),
}))

import AdminPage from './AdminPage'
import { ServerConfigRefreshContext } from './ServerConfigContext'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => {
  vi.clearAllMocks()
  route.search = { tab: 'gatekeepers' }
  panels.audit = undefined
  panels.reports = undefined
  for (const name of Object.keys(flags)) delete flags[name]
})

it.each([
  { outcome: 'succeeds', refreshFails: false },
  { outcome: 'fails', refreshFails: true },
])('reports a saved resource toggle accurately when policy refresh $outcome', async ({ refreshFails }) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const retired = 'https://example.com/retired/*'
  const current = [
    { resourceTypeId: 'repository', urlPattern: 'https://example.com/:repo', title: 'Repository',
      description: 'Read code', enabled: false },
    { resourceTypeId: 'issue', urlPattern: 'https://example.com/:repo/issues/:id', title: 'Issue',
      description: 'Read issues', enabled: false },
  ]
  const vendor = { vendorId: 'example', displayName: 'Example', enabled: true,
    autoProvisions: false, resources: [...current,
      { urlPattern: retired, title: 'Unavailable resource type', description: 'Old restriction', enabled: false }],
  } satisfies AdminResourceVendor
  const settings: AdminSettingsView = {
    superAdmin: false, admins: [], superAdmins: [], adminWorkspaceWrites: false,
    signupsEnabled: true, userSearchEnabled: false, snapshotSharingEnabled: true, siteName: '',
    instanceInstructions: '',
    announcement: '', banner: { text: '', color: 'neutral' }, accentColor: '', formats: [],
    restrictedWebFetchHosts: [], restrictedWebFetchApprovals: false,
    adminWorkspaceAccess: { effective: 'metadata', chosen: 'metadata', max: 'metadata' },
    adminAuditRetentionDays: { effective: 30, chosen: 30, min: 30 },
    feedbackReportRetentionDays: { effective: 30, chosen: 30, min: 30 },
    resourceVendors: [vendor],
  }
  const getSettings = vi.fn<AdminApi['getSettings']>().mockResolvedValueOnce(settings).mockResolvedValue({ ...settings,
    resourceVendors: [{ ...vendor, resources: current.map(r => ({ ...r, enabled: true })) }],
  })
  if (refreshFails) getSettings.mockRejectedValueOnce(new Error('Settings unavailable'))
  const setResourceEnabled = vi.fn<AdminApi['setResourceEnabled']>(async () => {})
  getAdminApi.mockResolvedValue({ getSettings, setResourceEnabled, getUpdateStatus: async () => null })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const row = (title: string) => [...container.querySelectorAll<HTMLElement>('[role="button"]')]
    .find(element => element.querySelector('p')?.textContent === title)!
  try {
    await act(async () => { root.render(<AdminPage />) })
    expect(row('Repository').querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false')
    await act(async () => { row('Unavailable resource type').click() })
    expect(setResourceEnabled).toHaveBeenCalledWith('example', retired, true)
    expect(row('Unavailable resource type') !== undefined).toBe(refreshFails)
    for (const title of ['Repository', 'Issue']) {
      expect(row(title).querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe(String(!refreshFails))
    }
    expect(addToast.mock.calls).toEqual(refreshFails ? [[{
        title: 'Change saved, but resource settings could not be refreshed. Reload this page.',
        variant: 'error',
    }]] : [])
    expect(getSettings).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
  }
})

it('turns the admin connection on and off from its row, which has no resource types to hide', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const row = { vendorId: 'deployment-admin', displayName: 'Deployment admin (Admin API)',
    enabled: false, autoProvisions: false, resources: [] } satisfies AdminResourceVendor
  const settings: AdminSettingsView = {
    superAdmin: false, admins: [], superAdmins: [], adminWorkspaceWrites: false,
    signupsEnabled: true, userSearchEnabled: false, snapshotSharingEnabled: true, siteName: '',
    instanceInstructions: '',
    announcement: '', banner: { text: '', color: 'neutral' }, accentColor: '', formats: [],
    restrictedWebFetchHosts: [], restrictedWebFetchApprovals: false,
    adminWorkspaceAccess: { effective: 'metadata', chosen: 'metadata', max: 'metadata' },
    adminAuditRetentionDays: { effective: 30, chosen: 30, min: 30 },
    feedbackReportRetentionDays: { effective: 30, chosen: 30, min: 30 },
    resourceVendors: [row],
  }
  const setGatekeeperMode = vi.fn<AdminApi['setGatekeeperMode']>(async () => {})
  const refreshServerConfig = vi.fn<() => void>()
  getAdminApi.mockResolvedValue({
    getSettings: async () => settings, setGatekeeperMode, getUpdateStatus: async () => null,
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => { root.render(
      <ServerConfigRefreshContext.Provider value={refreshServerConfig}><AdminPage /></ServerConfigRefreshContext.Provider>) })
    const header = [...container.querySelectorAll<HTMLElement>('[role="button"]')]
      .find(element => element.textContent?.includes('Deployment admin'))!
    expect(header.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false')
    expect(container.textContent).not.toContain('hidden while disabled')

    await act(async () => { header.click() })
    expect(setGatekeeperMode).toHaveBeenCalledWith('deployment-admin', 'enabled')
    // The rest of the app reads the switch from the server config.
    expect(refreshServerConfig).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
  }
})

// A whole settings view. Its type names every field, so one the page reads cannot be left out.
const settingsView = (overrides: Partial<AdminSettingsView> = {}): AdminSettingsView => ({
  superAdmin: false,
  admins: [],
  superAdmins: [],
  adminWorkspaceWrites: false,
  signupsEnabled: true,
  userSearchEnabled: false,
  snapshotSharingEnabled: true,
  adminWorkspaceAccess: { effective: 'metadata', chosen: 'metadata', max: 'metadata' },
  adminAuditRetentionDays: { effective: 90, chosen: 90, min: 90 },
  feedbackReportRetentionDays: { effective: 90, chosen: 90, min: 90 },
  siteName: 'Example OS',
  instanceInstructions: '',
  announcement: '',
  banner: { text: '', color: 'neutral' },
  accentColor: '',
  restrictedWebFetchHosts: [],
  restrictedWebFetchApprovals: false,
  resourceVendors: [],
  formats: [],
  ...overrides,
})

describe('AdminPage Reports tab', () => {
  let admin: { getSettings: ReturnType<typeof vi.fn<AdminApi['getSettings']>>, getUpdateStatus: () => Promise<null> }
  let root: ReturnType<typeof createRoot> | undefined
  let container: HTMLDivElement | undefined

  // Renders the page on `search` and waits for its settings.
  const renderPage = async (search: Record<string, unknown>, view: AdminSettingsView) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    route.search = search
    admin = { getSettings: vi.fn<AdminApi['getSettings']>().mockResolvedValue(view), getUpdateStatus: async () => null }
    getAdminApi.mockResolvedValue(admin)
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    await act(async () => {
      root!.render(<AdminPage />)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    return container
  }
  const tabs = (page: HTMLElement) => [...page.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
  const selectedTab = (page: HTMLElement) => page.querySelector('[role="tab"][aria-selected="true"]')?.textContent
  const reportsPanel = (page: HTMLElement) => page.querySelector('[data-testid="reports-panel"]')
  const reportsProps = () => panels.reports as ReportsPanelProps

  afterEach(async () => {
    await act(async () => { root?.unmount() })
    container?.remove()
    root = undefined
    container = undefined
    vi.unstubAllGlobals()
  })

  it('lists the tab after Audit and mounts its panel with the retention the settings carry', async () => {
    const page = await renderPage({ tab: 'reports' }, settingsView({
      feedbackReportRetentionDays: { effective: 120, chosen: 30, min: 120 },
    }))

    expect(tabs(page).slice(-2)).toEqual(['Audit', 'Reports'])
    expect(selectedTab(page)).toBe('Reports')
    expect(reportsPanel(page)).not.toBeNull()
    expect(reportsProps().retention).toEqual({ effective: 120, chosen: 30, min: 120 })
    // The page's own capability, not a second one minted for the panel.
    expect(reportsProps().admin).toBe(admin)
    expect(getAdminApi).toHaveBeenCalledTimes(1)
  })

  // A backend with no feedback report store, which the router can serve this frontend beside, or
  // one whose FEEDBACK_REPORTS is off.
  it('has no tab, and shows General for a link to it, on a backend whose settings lack the retention', async () => {
    const { feedbackReportRetentionDays: _, ...older } = settingsView()

    const page = await renderPage({ tab: 'reports' }, older as AdminSettingsView)

    expect(tabs(page)).not.toContain('Reports')
    expect(selectedTab(page)).toBe('General')
    expect(reportsPanel(page)).toBeNull()
    expect(panels.reports).toBeUndefined()
  })

  it('has no tab, and shows General for a link to it, while the user’s feedback-reports flag is off', async () => {
    flags['feedback-reports'] = false

    const page = await renderPage({ tab: 'reports' }, settingsView())

    expect(tabs(page)).not.toContain('Reports')
    expect(selectedTab(page)).toBe('General')
    expect(panels.reports).toBeUndefined()
  })

  it('keeps the panel to its tab', async () => {
    const page = await renderPage({ tab: 'audit' }, settingsView())

    expect(reportsPanel(page)).toBeNull()
    expect(page.querySelector('[data-testid="audit-panel"]')).not.toBeNull()
  })

  it('hands the panel its filters and the open report from the URL, and no other tab’s filter', async () => {
    await renderPage({
      tab: 'reports', status: 'withAdmin', priority: 'high', reporter: 'rita', workspace: 'ws-1', report: 'r-1',
      admin: 'ada', kind: 'write',
    }, settingsView())

    expect(reportsProps().filter).toEqual({ status: 'withAdmin', priority: 'high', reporter: 'rita', workspace: 'ws-1' })
    expect(reportsProps().reportId).toBe('r-1')
  })

  it('hands the Audit panel its own filters, and none of the Reports tab’s', async () => {
    await renderPage({ tab: 'audit', admin: 'ada', kind: 'write', workspace: 'ws-1', status: 'new', report: 'r-1' },
      settingsView())

    expect((panels.audit as AuditPanelProps).filter).toEqual({ admin: 'ada', kind: 'write', workspace: 'ws-1' })
  })

  it('writes a change of filter to the URL under the tab, in place, which closes the open report', async () => {
    await renderPage({ tab: 'reports', status: 'new', report: 'r-1' }, settingsView())

    act(() => reportsProps().onFilterChange({ priority: 'low' }))

    expect(route.navigate.mock.calls).toEqual([[
      { to: '/admin', search: { tab: 'reports', priority: 'low' }, replace: true },
    ]])
  })

  it('re-reads the settings after the panel changed one, and hands it the retention then held', async () => {
    await renderPage({ tab: 'reports' }, settingsView())
    admin.getSettings.mockResolvedValue(settingsView({
      feedbackReportRetentionDays: { effective: 180, chosen: 180, min: 90 },
    }))

    await act(async () => { await reportsProps().onSettingsChanged() })

    expect(admin.getSettings).toHaveBeenCalledTimes(2)
    expect(reportsProps().retention).toEqual({ effective: 180, chosen: 180, min: 90 })
  })
})
