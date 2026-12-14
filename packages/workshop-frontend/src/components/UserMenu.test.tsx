// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type ReactElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn<(options: { to: string; state?: unknown }) => void>(),
  openReport: vi.fn<(context: unknown, opener: HTMLElement | null) => void>(),
  // Replaced before each test: the count is kept with the session that read it, so a fresh
  // session starts each test without the last one's count.
  authenticatedApi: { getUnseenFeedbackReportCount: (): Promise<number> => Promise.resolve(0) },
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
vi.mock('../features/feedback-reports/ReportFeedbackHost', () => ({
  useReportFeedback: () => mocks.openReport,
}))
vi.mock('../ServerConfigContext', () => ({ useServerConfig: () => mocks.serverConfig }))
// Each flag by its name, as `flags` says: off, but for feedback reports, unless a test says so.
vi.mock('../FeatureFlagsContext', () => ({
  useUiFeatureFlag: (name: string) => ({ enabled: mocks.flags[name] ?? name === 'feedback-reports' }),
}))

import UserMenu from './UserMenu'
import type { ReportFeedbackContext } from '../features/feedback-reports/ReportFeedbackHost'
import { useFeedbackReportCount } from '../features/feedback-reports/useFeedbackReportCount'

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
  mocks.openReport.mockReset()
  getCount.mockReset().mockResolvedValue(0)
  mocks.authenticatedApi = { getUnseenFeedbackReportCount: getCount }
  mocks.serverConfig = { feedbackReports: true }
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
  vi.unstubAllGlobals()
})

const items = () => [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)
const item = (name: string) => {
  const found = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((candidate) => candidate.textContent?.startsWith(name))
  if (found === undefined) throw new Error(`no "${name}" item`)
  return found
}
const feedbackItem = () => item('Feedback')
const badge = () => feedbackItem().querySelector('[role="img"]')
const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Open profile menu"]')!
const dot = () => trigger().querySelector('span[aria-hidden="true"]')

describe('UserMenu, Feedback', () => {
  it('offers one Feedback item above signing out, and no Report feedback of its own', async () => {
    await act(async () => { root!.render(<UserMenu />) })
    expect(items()).toEqual(['Profile', 'Providers', 'Feedback', 'Sign out'])
  })

  it('opens the Report feedback dialog about where its host says it is, to give its trigger focus back', async () => {
    const report: ReportFeedbackContext =
      { workspace: { id: 'w1', access: 'owner', title: 'Plans' }, chatId: 7, gadgetId: 3 }
    await act(async () => { root!.render(<UserMenu report={report} />) })
    expect(mocks.openReport).not.toHaveBeenCalled()

    await act(async () => { feedbackItem().click() })

    expect(mocks.openReport).toHaveBeenCalledExactlyOnceWith(report, trigger())
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('opens it about the home page, naming no workspace, when its host names none', async () => {
    await act(async () => { root!.render(<UserMenu />) })
    await act(async () => { feedbackItem().click() })

    expect(mocks.openReport).toHaveBeenCalledExactlyOnceWith({}, trigger())
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
})

describe('UserMenu, the count of new replies', () => {
  // Something else on the page that changes the count, as filing a report does.
  const Filer = () => {
    const { refresh } = useFeedbackReportCount()
    return <button type="button" onClick={refresh}>File</button>
  }

  const render = async () => {
    root ??= createRoot(container)
    await act(async () => { root!.render(<><UserMenu /><Filer /></>) })
  }

  it('carries the count of reports that hold a new reply, and marks the avatar', async () => {
    getCount.mockResolvedValue(2)
    await render()

    expect(feedbackItem().textContent).toBe('Feedback2')
    expect(badge()?.getAttribute('aria-label')).toBe('2 reports have a new reply')
    expect(dot()).not.toBeNull()
    expect(trigger().getAttribute('aria-label')).toBe('Open profile menu, 2 feedback reports with a new reply')
    expect(getCount).toHaveBeenCalledOnce()
  })

  it('names a single report in the singular', async () => {
    getCount.mockResolvedValue(1)
    await render()

    expect(badge()?.getAttribute('aria-label')).toBe('1 report has a new reply')
    expect(trigger().getAttribute('aria-label')).toBe('Open profile menu, 1 feedback report with a new reply')
  })

  it('shows no count and no mark for a count of zero', async () => {
    await render()

    expect(feedbackItem().textContent).toBe('Feedback')
    expect(badge()).toBeNull()
    expect(dot()).toBeNull()
    expect(trigger().getAttribute('aria-label')).toBe('Open profile menu')
  })

  it('reads the count again when the window regains focus', async () => {
    await render()
    getCount.mockResolvedValue(3)

    await act(async () => { window.dispatchEvent(new Event('focus')) })

    expect(getCount).toHaveBeenCalledTimes(2)
    expect(feedbackItem().textContent).toBe('Feedback3')
  })

  it('reads the count again when another part of the page asks', async () => {
    await render()
    getCount.mockResolvedValue(1)

    await act(async () => { [...container.querySelectorAll('button')].find((b) => b.textContent === 'File')!.click() })

    expect(getCount).toHaveBeenCalledTimes(2)
    expect(feedbackItem().textContent).toBe('Feedback1')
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

    expect(feedbackItem().textContent).toBe('Feedback2')
  })

  it('drops an answer that a later read overtook', async () => {
    await render()
    const slow = Promise.withResolvers<number>()
    getCount.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(4)

    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(feedbackItem().textContent).toBe('Feedback4')

    await act(async () => { slow.resolve(9) })
    expect(feedbackItem().textContent).toBe('Feedback4')
  })

  it('shows no count read over another session', async () => {
    getCount.mockResolvedValue(2)
    await render()
    await act(async () => root?.unmount())
    root = undefined

    // Another session, whose own read has not answered.
    mocks.authenticatedApi = { getUnseenFeedbackReportCount: () => new Promise<number>(() => {}) }
    await render()

    expect(feedbackItem().textContent).toBe('Feedback')
    expect(dot()).toBeNull()
  })
})

describe('UserMenu, while feedback reports are hidden', () => {
  it.each([
    ['the deployment takes none', () => { mocks.serverConfig = {} }],
    ['the user’s feedback-reports flag is off', () => { mocks.flags = { 'feedback-reports': false } }],
    ['the server config is still loading', () => { mocks.serverConfig = null }],
  ])('has no Feedback item, count or mark, and reads no count, while %s', async (_while, hide) => {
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

describe('UserMenu, the new design', () => {
  const NEW_DESIGN = 'Try the new design'
  const itemNames = async () => {
    await act(async () => { root!.render(<UserMenu />) })
    return [...container.querySelectorAll('[role="menuitem"]')].map((candidate) => candidate.textContent?.trim())
  }

  it('offers the new design in a browser to a user the flag is on for', async () => {
    mocks.flags = { 'workshop-frontend-experimental': true }
    expect(await itemNames()).toContain(NEW_DESIGN)
  })

  it('offers nothing of it to a user the flag is off for', async () => {
    expect(await itemNames()).not.toContain(NEW_DESIGN)
  })

  it('does not offer the new design inside the native app, which it does not support', async () => {
    mocks.flags = { 'workshop-frontend-experimental': true }
    vi.stubGlobal('cloudflareOSNative', {
      version: 1, isAvailable: () => true, loginReady: () => {}, returnToInstalls: () => {},
    })
    expect(await itemNames()).not.toContain(NEW_DESIGN)
  })
})
