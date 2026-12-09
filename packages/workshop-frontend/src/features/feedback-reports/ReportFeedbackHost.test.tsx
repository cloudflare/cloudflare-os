// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, useRef, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  // One object for every render: a dialog about a workspace reads the reports about it again
  // whenever its API changes.
  authenticatedApi: { listFeedbackReports: async () => ({ reports: [] }) },
  serverConfig: null as unknown,
  flags: {} as Record<string, boolean>,
}))
const SHOWN = { adminContentGrants: true, feedbackReports: true }

vi.mock('../../AuthContext', () => ({
  useAuthenticatedApi: () => ({ authenticatedApi: mocks.authenticatedApi }),
}))
vi.mock('../../ServerConfigContext', () => ({
  useServerConfig: () => mocks.serverConfig,
}))
// Each flag by its name: on unless a test turns it off.
vi.mock('../../FeatureFlagsContext', () => ({
  useUiFeatureFlag: (name: string) => ({ enabled: mocks.flags[name] ?? true, loading: false }),
}))
vi.mock('@tanstack/react-router', () => ({
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) =>
    select({ location: { pathname: '/' } }),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}))
// A menu item as a plain button: opening Kumo's menu takes pointer events jsdom does not have.
// The dialog is Kumo's own.
vi.mock('@cloudflare/kumo', async (original) => ({
  ...(await original<typeof import('@cloudflare/kumo')>()),
  DropdownMenu: {
    Item: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
      <button type="button" role="menuitem" onClick={onClick}>{children}</button>
    ),
  },
}))

import {
  ReportFeedbackProvider,
  feedbackReportContext,
  type ReportFeedbackContext,
} from './ReportFeedbackHost'
import { ReportFeedbackItem } from './ReportFeedbackItem'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

/**
 * A menu as Kumo's behaves: its content is mounted only while it is open, and choosing an item
 * closes it.
 */
const Menu = ({ name, context }: { name: string; context?: ReportFeedbackContext }) => {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <div>
      <button type="button" ref={trigger} onClick={() => setOpen(true)}>{name}</button>
      {open && (
        <div
          role="menu"
          aria-label={name}
          tabIndex={-1}
          onClick={() => setOpen(false)}
          onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false) }}
        >
          <ReportFeedbackItem context={context} opener={trigger} />
        </div>
      )}
    </div>
  )
}

let host: HTMLDivElement | undefined
let root: Root | undefined

const render = async (ui: ReactNode) => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => { root!.render(ui) })
}

beforeEach(() => {
  mocks.serverConfig = SHOWN
  mocks.flags = {}
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
})

const click = (element: HTMLElement) => act(async () => { element.click() })
const buttonNamed = (name: string) => {
  const found = [...document.body.querySelectorAll('button')]
    .find((element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === name)
  if (found === undefined) throw new Error(`no button "${name}"`)
  return found
}
const item = (menu: string) => {
  const found = document.body.querySelector<HTMLElement>(`[role="menu"][aria-label="${menu}"] [role="menuitem"]`)
  if (found === null) throw new Error(`no item in "${menu}"`)
  return found
}
const dialogs = () => [...document.body.querySelectorAll<HTMLElement>('[role="dialog"]')]
// How the dialog asks for all of the reporter's workspaces, which differs with where it was
// opened: a checkbox outside a workspace, one of two choices in a workspace they own.
const accountChoice = () => dialogs()[0].querySelector('[role="checkbox"], [role="radiogroup"]')!.getAttribute('role')

describe('ReportFeedbackProvider', () => {
  it('keeps the dialog open after the menu that asked for it has unmounted', async () => {
    await render(<ReportFeedbackProvider><Menu name="Home menu" /></ReportFeedbackProvider>)
    expect(dialogs()).toHaveLength(0)

    await click(buttonNamed('Home menu'))
    expect(item('Home menu').textContent).toBe('Report feedback')
    await click(item('Home menu'))

    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(dialogs()).toHaveLength(1)
    expect(dialogs()[0].textContent).toContain('Your feedback')
  })

  it('serves every item with one dialog, which takes the context of the last request', async () => {
    await render(
      <ReportFeedbackProvider>
        <Menu name="Home menu" />
        <Menu name="Workspace menu" context={{ workspace: { id: 'w1', access: 'owner' } }} />
      </ReportFeedbackProvider>,
    )
    await click(buttonNamed('Home menu'))
    await click(item('Home menu'))
    expect(accountChoice()).toBe('checkbox')

    await click(buttonNamed('Workspace menu'))
    await click(item('Workspace menu'))
    expect(dialogs()).toHaveLength(1)
    expect(accountChoice()).toBe('radiogroup')
  })

  it('gives focus back to the menu’s trigger once the dialog has closed', async () => {
    await render(<ReportFeedbackProvider><Menu name="Home menu" /></ReportFeedbackProvider>)
    await click(buttonNamed('Home menu'))
    await click(item('Home menu'))

    await click(buttonNamed('Close'))
    await vi.waitFor(() => expect(dialogs()).toHaveLength(0))
    expect(document.activeElement).toBe(buttonNamed('Home menu'))
  })
})

describe('ReportFeedbackItem while feedback reports are hidden', () => {
  it.each([
    ['the deployment takes none', () => { mocks.serverConfig = { adminContentGrants: true } }],
    ['the user’s feedback-reports flag is off', () => { mocks.flags = { 'feedback-reports': false } }],
    ['the server config is still loading', () => { mocks.serverConfig = null }],
  ])('renders nothing while %s', async (_while, hide) => {
    hide()
    await render(<ReportFeedbackProvider><Menu name="Workspace menu" /></ReportFeedbackProvider>)
    await click(buttonNamed('Workspace menu'))
    expect(document.body.querySelector('[role="menu"] [role="menuitem"]')).toBeNull()
  })
})

describe('ReportFeedbackItem outside a provider', () => {
  it('renders, and its click does nothing', async () => {
    await render(<Menu name="Lone menu" />)
    await click(buttonNamed('Lone menu'))
    await click(item('Lone menu'))
    expect(dialogs()).toHaveLength(0)
  })
})

describe('feedbackReportContext', () => {
  it('sends the ids it was given and the app’s version, and never what the reporter holds on the workspace', () => {
    expect(feedbackReportContext({ workspace: { id: 'w1', access: 'owner' }, chatId: 0, gadgetId: 3 }, '1.2.3'))
      .toEqual({ workspaceId: 'w1', chatId: 0, gadgetId: 3, appVersion: '1.2.3' })
  })

  it('leaves out a key it has nothing for', () => {
    expect(Object.keys(feedbackReportContext({}, undefined))).toEqual([])
    expect(Object.keys(feedbackReportContext({ workspace: { id: 'w1', access: 'view' } }, undefined)))
      .toEqual(['workspaceId'])
    expect(Object.keys(feedbackReportContext({}, '1.2.3'))).toEqual(['appVersion'])
  })
})
