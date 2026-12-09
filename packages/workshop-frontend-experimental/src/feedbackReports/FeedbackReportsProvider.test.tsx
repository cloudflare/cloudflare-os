// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const count = vi.fn<() => Promise<number>>()
  return {
    serverConfig: undefined as unknown,
    flags: {} as Record<string, boolean>,
    count,
    api: { getUnseenFeedbackReportCount: count },
  }
})

vi.mock('@/rpc/ApiContext', () => ({
  useApi: () => ({ api: mocks.api, reconnecting: false }),
}))
vi.mock('@/rpc/serverConfig', () => ({ useServerConfig: () => mocks.serverConfig }))
// Each flag by its name: on unless a test turns it off.
vi.mock('@/rpc/FeatureFlagsContext', () => ({
  useUiFeatureFlag: (name: string) => ({ enabled: mocks.flags[name] ?? true, loading: false }),
}))
vi.mock('@/rpc/ConnectionNoticeContext', () => ({ useConnectionNotice: () => undefined }))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => () => {},
  useRouter: () => ({ buildLocation: () => ({ href: '/feedback' }) }),
  useRouterState: () => false,
}))

import { useFeedbackReportCount, useFeedbackReportsShown } from './FeedbackReportsContext'
import { FeedbackReportsProvider } from './FeedbackReportsProvider'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// What the provider gives what is beneath it.
const Reader = () => {
  const shown = useFeedbackReportsShown()
  const { count } = useFeedbackReportCount()
  return <p>{shown ? `shown, ${count}` : `hidden, ${count}`}</p>
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  mocks.serverConfig = { feedbackReports: true }
  mocks.flags = {}
  mocks.count.mockReset().mockResolvedValue(2)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const render = async () => {
  await act(async () => { root.render(<FeedbackReportsProvider><Reader /></FeedbackReportsProvider>) })
  await act(async () => { window.dispatchEvent(new Event('focus')) })
}

describe('FeedbackReportsProvider', () => {
  it('shows feedback reports and reads the count while the deployment and the flag both allow them', async () => {
    await render()
    expect(host.textContent).toBe('shown, 2')
    expect(mocks.count).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['the deployment takes none', () => { mocks.serverConfig = {} }],
    ['the user’s feedback-reports flag is off', () => { mocks.flags = { 'feedback-reports': false } }],
    ['the server config is still loading', () => { mocks.serverConfig = undefined }],
  ])('hides them, with no count and no read of it, while %s', async (_while, hide) => {
    hide()
    await render()
    expect(host.textContent).toBe('hidden, 0')
    expect(mocks.count).not.toHaveBeenCalled()
  })
})
