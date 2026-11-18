// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import type { AdminApi, AdminResourceVendor, AdminSettingsView } from '@gadgets/workshop-shared/api'

const { getAdminApi, addToast } = vi.hoisted(() => ({
  getAdminApi: vi.fn<() => Promise<unknown>>(),
  addToast: vi.fn<(toast: { title: string; variant: string }) => void>(),
}))
const authenticatedApi = { getAdminApi }
vi.mock('./AuthContext', () => ({ useAuthenticatedApi: () => ({ authenticatedApi, isAdmin: true }) }))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn<() => void>(), useSearch: () => ({ tab: 'gatekeepers' }),
}))
vi.mock('@cloudflare/kumo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cloudflare/kumo')>()),
  useKumoToastManager: () => ({ add: addToast }),
}))
vi.mock('./features/deployment-updates/probeRouterTag', () => ({ probeRouterTag: async () => null }))

import AdminPage from './AdminPage'
import { ServerConfigRefreshContext } from './ServerConfigContext'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => vi.clearAllMocks())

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
  const row = { vendorId: 'deployment-admin', displayName: 'Deployment admin (read-only Admin API)',
    enabled: false, autoProvisions: false, resources: [] } satisfies AdminResourceVendor
  const settings: AdminSettingsView = {
    signupsEnabled: true, userSearchEnabled: false, snapshotSharingEnabled: true, siteName: '',
    instanceInstructions: '',
    announcement: '', banner: { text: '', color: 'neutral' }, accentColor: '', formats: [],
    restrictedWebFetchHosts: [], restrictedWebFetchApprovals: false,
    adminWorkspaceAccess: { effective: 'metadata', chosen: 'metadata', max: 'metadata' },
    adminAuditRetentionDays: { effective: 30, chosen: 30, min: 30 },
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
