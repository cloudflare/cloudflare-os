// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type ReactElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn<(options: { to: string; state?: unknown }) => void>(),
  // Replaced before each test: the count is kept with the session that read it, so a fresh
  // session starts each test without the last one's count.
  authenticatedApi: { getUnseenIssueReportCount: (): Promise<number> => Promise.resolve(0) },
  serverConfig: null as unknown,
  flags: {} as Record<string, boolean>,
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
// The menu always open, an item as a button, and the trigger as the element the menu gives it.
vi.mock('@cloudflare/kumo', () => {
  const DropdownMenu = Object.assign(
    ({ children }: { children: ReactNode }) => <div>{children}</div>,
    {
      Trigger: ({ render }: { render: ReactElement }) => render,
      Content: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
      Item: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
        <button type="button" role="menuitem" onClick={onClick}>{children}</button>
      ),
      Separator: () => <hr />,
    },
  )
  const Badge = ({ children }: { children: ReactNode }) => <span>{children}</span>
  return { Badge, DropdownMenu }
})
vi.mock('../AuthContext', () => ({
  useAuthenticatedApi: () => ({
    authenticatedApi: mocks.authenticatedApi,
    logout: () => {},
    currentUser: { id: 'rita', name: 'Rita Reporter' },
    isAdmin: false,
  }),
}))
vi.mock('../useAvatar', () => ({ useAvatar: () => null }))
// The panel as what it was opened with: where the menu is, and what takes focus once it closes.
vi.mock('../features/issue-reports/IssuesPanel', () => ({
  IssuesPanel: ({ context, opener }: { context: unknown; opener: HTMLElement | null }) => (
    <div data-testid="issues-panel" data-opener={opener?.getAttribute('aria-label')}>{JSON.stringify(context)}</div>
  ),
}))
vi.mock('../ServerConfigContext', () => ({ useServerConfig: () => mocks.serverConfig }))
// Each flag by its name, as `flags` says: off, but for issue reports, unless a test says so.
vi.mock('../FeatureFlagsContext', () => ({
  useUiFeatureFlag: (name: string) => ({ enabled: mocks.flags[name] ?? name === 'issue-reports' }),
}))

import UserMenu from './UserMenu'
import { useIssueReportCount } from '../features/issue-reports/useIssueReportCount'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

const getCount = vi.fn<() => Promise<number>>()
let container: HTMLDivElement
let root: Root | undefined

beforeEach(() => {
  mocks.navigate.mockReset()
  getCount.mockReset().mockResolvedValue(0)
  mocks.authenticatedApi = { getUnseenIssueReportCount: getCount }
  mocks.serverConfig = { issueReports: true }
  mocks.flags = {}
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  container.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const items = () => [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)
const item = (name: string) => {
  const found = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((candidate) => candidate.textContent?.startsWith(name))
  if (found === undefined) throw new Error(`no "${name}" item`)
  return found
}
const issuesItem = () => item('Issues')
const badge = () => issuesItem().querySelector('[role="img"]')
const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Open profile menu"]')!
const dot = () => trigger().querySelector('span[aria-hidden="true"]')
const panel = () => container.querySelector<HTMLElement>('[data-testid="issues-panel"]')

describe('UserMenu, Issues', () => {
  it('offers one Issues item above signing out, and no Report issue of its own', async () => {
    await act(async () => { root!.render(<UserMenu />) })
    expect(items()).toEqual(['Profile', 'Providers', 'Issues', 'Sign out'])
  })

  it('opens the Issues panel in place, about where its host says it is', async () => {
    const report = { workspace: { id: 'w1', owned: true, title: 'Plans' }, chatId: 7, gadgetId: 3 }
    await act(async () => { root!.render(<UserMenu report={report} />) })
    expect(panel()).toBeNull()

    await act(async () => { issuesItem().click() })

    expect(JSON.parse(panel()!.textContent!)).toEqual(report)
    expect(panel()!.dataset.opener).toBe('Open profile menu')
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('drops an open panel once issue reports are hidden, so that showing them again opens none', async () => {
    await act(async () => { root!.render(<UserMenu />) })
    await act(async () => { issuesItem().click() })
    expect(panel()).not.toBeNull()

    mocks.serverConfig = {}
    await act(async () => { root!.render(<UserMenu />) })
    mocks.serverConfig = { issueReports: true }
    await act(async () => { root!.render(<UserMenu />) })

    expect(panel()).toBeNull()
  })

  it('keeps where the menu was when the panel opened, whatever its host shows next', async () => {
    const first = { workspace: { id: 'w1', owned: true, title: 'Plans' }, chatId: 7 }
    await act(async () => { root!.render(<UserMenu report={first} />) })
    await act(async () => { issuesItem().click() })

    await act(async () => { root!.render(<UserMenu report={{ ...first, chatId: 8 }} />) })

    expect(JSON.parse(panel()!.textContent!)).toEqual(first)
  })

  it('opens it about the home page, naming no workspace, when its host names none', async () => {
    await act(async () => { root!.render(<UserMenu />) })
    await act(async () => { issuesItem().click() })

    expect(JSON.parse(panel()!.textContent!)).toEqual({})
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
})

describe('UserMenu, the count of new replies', () => {
  // Something else on the page that changes the count, as filing a report does.
  const Filer = () => {
    const { refresh } = useIssueReportCount()
    return <button type="button" onClick={refresh}>File</button>
  }

  const render = async () => {
    root ??= createRoot(container)
    await act(async () => { root!.render(<><UserMenu /><Filer /></>) })
  }

  it('carries the count of reports that hold a new reply, and marks the avatar', async () => {
    getCount.mockResolvedValue(2)
    await render()

    expect(issuesItem().textContent).toBe('Issues2')
    expect(badge()?.getAttribute('aria-label')).toBe('2 issues have a new reply')
    expect(dot()).not.toBeNull()
    expect(trigger().getAttribute('aria-label')).toBe('Open profile menu, 2 issue reports with a new reply')
    expect(getCount).toHaveBeenCalledOnce()
  })

  it('names a single report in the singular', async () => {
    getCount.mockResolvedValue(1)
    await render()

    expect(badge()?.getAttribute('aria-label')).toBe('1 issue has a new reply')
    expect(trigger().getAttribute('aria-label')).toBe('Open profile menu, 1 issue report with a new reply')
  })

  it('shows no count and no mark for a count of zero', async () => {
    await render()

    expect(issuesItem().textContent).toBe('Issues')
    expect(badge()).toBeNull()
    expect(dot()).toBeNull()
    expect(trigger().getAttribute('aria-label')).toBe('Open profile menu')
  })

  it('reads the count again when the window regains focus', async () => {
    await render()
    getCount.mockResolvedValue(3)

    await act(async () => { window.dispatchEvent(new Event('focus')) })

    expect(getCount).toHaveBeenCalledTimes(2)
    expect(issuesItem().textContent).toBe('Issues3')
  })

  it('reads the count again when another part of the page asks', async () => {
    await render()
    getCount.mockResolvedValue(1)

    await act(async () => { [...container.querySelectorAll('button')].find((b) => b.textContent === 'File')!.click() })

    expect(getCount).toHaveBeenCalledTimes(2)
    expect(issuesItem().textContent).toBe('Issues1')
  })

  it('reads the count every minute while the document is visible, and not while it is hidden', async () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    await render()

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(getCount).toHaveBeenCalledTimes(2)

    visibility.mockReturnValue('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000) })
    expect(getCount).toHaveBeenCalledTimes(2)

    visibility.mockReturnValue('visible')
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(getCount).toHaveBeenCalledTimes(3)
  })

  it('stops reading once it is unmounted', async () => {
    vi.useFakeTimers()
    await render()
    await act(async () => root?.unmount())
    root = undefined

    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(120_000)

    expect(getCount).toHaveBeenCalledOnce()
  })

  it('keeps the count it last showed when a read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    getCount.mockResolvedValue(2)
    await render()
    getCount.mockRejectedValue(new Error('Unavailable'))

    await act(async () => { window.dispatchEvent(new Event('focus')) })

    expect(issuesItem().textContent).toBe('Issues2')
  })

  it('drops an answer that a later read overtook', async () => {
    await render()
    const slow = Promise.withResolvers<number>()
    getCount.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(4)

    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(issuesItem().textContent).toBe('Issues4')

    await act(async () => { slow.resolve(9) })
    expect(issuesItem().textContent).toBe('Issues4')
  })

  it('shows no count read over another session', async () => {
    getCount.mockResolvedValue(2)
    await render()
    await act(async () => root?.unmount())
    root = undefined

    // Another session, whose own read has not answered.
    mocks.authenticatedApi = { getUnseenIssueReportCount: () => new Promise<number>(() => {}) }
    await render()

    expect(issuesItem().textContent).toBe('Issues')
    expect(dot()).toBeNull()
  })
})

describe('UserMenu, while issue reports are hidden', () => {
  it.each([
    ['the deployment takes none', () => { mocks.serverConfig = {} }],
    ['the user’s issue-reports flag is off', () => { mocks.flags = { 'issue-reports': false } }],
    ['the server config is still loading', () => { mocks.serverConfig = null }],
  ])('has no Issues item, count or mark, and reads no count, while %s', async (_while, hide) => {
    hide()
    getCount.mockResolvedValue(2)
    await act(async () => { root!.render(<UserMenu />) })
    await act(async () => { window.dispatchEvent(new Event('focus')) })

    expect(items()).toEqual(['Profile', 'Providers', 'Sign out'])
    expect(dot()).toBeNull()
    expect(trigger().getAttribute('aria-label')).toBe('Open profile menu')
    expect(getCount).not.toHaveBeenCalled()
  })
})
