// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GadgetSummary, WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import type { ReportFeedbackContext } from './features/feedback-reports/ReportFeedbackHost'
import { AccessSignedOutContext } from './features/stale-session/AccessSignedOutContext'
import GadgetUseView from './GadgetUseView'

const mocks = vi.hoisted(() => ({ reports: [] as unknown[] }))

vi.mock('@tanstack/react-router', () => ({ Link: () => null }))
vi.mock('./components/UserMenu', () => ({
  default: ({ report }: { report: unknown }) => {
    mocks.reports.push(report)
    return null
  },
}))
vi.mock('./components/GadgetPresence', () => ({ GadgetPresence: () => null }))
// Feedback reports on, as the deployment and the user's flag say (see useFeedbackReportsShown()).
vi.mock('./features/feedback-reports/useFeedbackReportsShown', () => ({ useFeedbackReportsShown: () => true }))
vi.mock('./components/SiteLogo', () => ({ default: () => null }))
vi.mock('./GadgetExportMenu', () => ({ default: () => null }))
vi.mock('./GadgetUI', () => ({ default: () => null }))
vi.mock('./TopBarNotice', () => ({ default: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Props = ComponentProps<typeof GadgetUseView>

const GADGETS = [{ id: 1, title: 'Planner' }, { id: 2, title: 'Tracker' }] as GadgetSummary[]

let host: HTMLDivElement | undefined
let root: Root | undefined

/** Shows the view, as it is while the viewer's Cloudflare Access session has run out where `signedOut`. */
const show = async (
  { selectedGadgetId, gadgets }: Pick<Props, 'selectedGadgetId' | 'gadgets'>,
  signedOut = false,
): Promise<HTMLDivElement> => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <AccessSignedOutContext.Provider value={signedOut}>
        <GadgetUseView
          selectedGadgetId={selectedGadgetId}
          gadgets={gadgets}
          overseer={{} as Props['overseer']}
          gadget={null}
          snapshot={null}
          gadgetOpenFailure={null}
          gadgetFocus={undefined}
          onRetryGadget={() => {}}
          onSelectGadget={() => {}}
          empty={{ message: 'This workspace has no gadgets yet.' }}
          metadata={{ id: 'w1', title: 'Shared plan' } as WorkspaceMetadata}
          authenticatedApi={{} as Props['authenticatedApi']}
          currentUserId="profile-uma"
        />
      </AccessSignedOutContext.Provider>,
    )
  })
  return host
}

/** The context the view's Report feedback item was last given. */
const reportFrom = async (shown: Parameters<typeof show>[0]): Promise<ReportFeedbackContext> => {
  await show(shown)
  return mocks.reports.at(-1) as ReportFeedbackContext
}

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  mocks.reports.length = 0
})

describe('Report feedback from the use-only view', () => {
  it('names the workspace and the gadget that is open, for a collaborator who can only use it', async () => {
    expect(await reportFrom({ selectedGadgetId: 2, gadgets: GADGETS }))
      .toEqual({ workspace: { id: 'w1', access: 'view', title: 'Shared plan' }, gadgetId: 2 })
  })

  it('names the workspace alone while no gadget is open', async () => {
    expect(await reportFrom({ selectedGadgetId: null, gadgets: [] }))
      .toEqual({ workspace: { id: 'w1', access: 'view', title: 'Shared plan' } })
  })
})

const signIn = (view: HTMLDivElement) =>
  [...view.querySelectorAll('button')].find(button => button.textContent === 'Sign in')

describe('Signing in again from the use-only view', () => {
  it('is offered once the Cloudflare Access session has run out', async () => {
    expect(signIn(await show({ selectedGadgetId: 2, gadgets: GADGETS }, true))).toBeDefined()
  })

  it('is not offered before', async () => {
    expect(signIn(await show({ selectedGadgetId: 2, gadgets: GADGETS }))).toBeUndefined()
  })
})
