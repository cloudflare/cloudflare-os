// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
  FEEDBACK_REPORT_ERROR_CODES,
  MAX_FEEDBACK_REPORT_TEXT_LENGTH,
  createAdminAccessError,
  createFeedbackReportError,
  type AdminAccessGrant,
  type AuthenticatedApi,
  type FeedbackReportImage,
  type Overseer,
  type OwnFeedbackReport,
  type ServerConfig,
} from '@gadgets/workshop-shared/api'

const mocks = vi.hoisted(() => ({
  authenticatedApi: {} as unknown,
  serverConfig: {} as unknown,
  refreshCount: vi.fn<() => void>(),
  prepare: vi.fn<(image: Blob) => Promise<Blob>>(async (image) => image),
  pathname: '/',
  unseen: 0,
}))

vi.mock('../../AuthContext', () => ({
  useAuthenticatedApi: () => ({ authenticatedApi: mocks.authenticatedApi }),
}))
vi.mock('../../ServerConfigContext', () => ({
  useServerConfig: () => mocks.serverConfig,
}))
vi.mock('@tanstack/react-router', () => ({
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) =>
    select({ location: { pathname: mocks.pathname } }),
  // A link as the router renders it, which goes nowhere: a click reaches its handler alone.
  Link: ({ to, search, children, onClick, ...rest }: {
    to: string
    search?: { report: string }
    children: ReactNode
    onClick?: (event: ReactMouseEvent) => void
  }) => (
    <a
      {...rest}
      href={search === undefined ? to : `${to}?report=${search.report}`}
      onClick={(event) => { event.preventDefault(); onClick?.(event) }}
    >
      {children}
    </a>
  ),
}))
vi.mock('./useFeedbackReportCount', () => ({
  useFeedbackReportCount: () => ({ count: mocks.unseen, read: 0, refresh: mocks.refreshCount }),
}))
vi.mock('./reportImage', async (original) => ({
  ...(await original<typeof import('./reportImage')>()),
  prepareReportImage: mocks.prepare,
}))

import { ReportFeedbackDialog } from './ReportFeedbackDialog'
import type { ReportFeedbackContext } from './ReportFeedbackHost'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

const REPORT: OwnFeedbackReport = {
  id: 'report-1',
  filedAt: new Date('2026-10-12T09:30:00Z'),
  reporter: { id: 'profile-rita', name: 'Rita Reporter' },
  text: 'The export button does nothing',
  context: {},
  status: 'new',
  images: [],
  unseen: false,
}

const GRANT: AdminAccessGrant = {
  id: 'grant-1',
  level: 'content',
  source: 'owner',
  scope: 'workspace',
  grantedBy: { id: 'profile-rita', name: 'Rita Reporter' },
  grantedAt: new Date('2026-10-12T09:30:00Z'),
  expiresAt: new Date('2026-10-15T09:30:00Z'),
}

const OWNED: ReportFeedbackContext = { workspace: { id: 'w1', access: 'owner' } }
const EDITOR: ReportFeedbackContext = { workspace: { id: 'w1', access: 'owner' }, chatId: 7, gadgetId: 3 }
// A workspace shared with the reporter: one they can edit, and one they cannot give access to.
const EDITABLE: ReportFeedbackContext = { workspace: { id: 'w1', access: 'edit' } }
const VIEWED: ReportFeedbackContext = { workspace: { id: 'w1', access: 'view' } }
const HOME: ReportFeedbackContext = {}

const CONTENT: ServerConfig = { adminContentGrants: true, backendVersion: '1.2.3' } as ServerConfig
const METADATA_ONLY: ServerConfig = { backendVersion: '1.2.3' } as ServerConfig

/**
 * The reporter's API, with the workspace openWorkspace() promises. `calls` records every call
 * that files or gives something in the order it was made, an image by the length it was sent
 * with. The reporter has filed nothing yet.
 */
const fakeApi = () => {
  const calls: string[] = []
  const overseer = {
    grantAdminAccess: vi.fn<Overseer['grantAdminAccess']>(async () => {
      calls.push('grantAdminAccess')
      return GRANT
    }),
    [Symbol.dispose]: vi.fn<() => void>(() => { calls.push('dispose') }),
  }
  const api = {
    submitFeedbackReport: vi.fn<AuthenticatedApi['submitFeedbackReport']>(async () => {
      calls.push('submit')
      return REPORT
    }),
    addFeedbackReportImage: vi.fn<AuthenticatedApi['addFeedbackReportImage']>(async (_id, _image, byteLength) => {
      calls.push(`image:${byteLength}`)
      return { id: `image-${byteLength}`, type: 'image/png', byteLength } as FeedbackReportImage
    }),
    openWorkspace: vi.fn<(id: string) => typeof overseer>(() => {
      calls.push('openWorkspace')
      return overseer
    }),
    grantAccountAdminAccess: vi.fn<AuthenticatedApi['grantAccountAdminAccess']>(async () => {
      calls.push('grantAccountAdminAccess')
      return { ...GRANT, scope: 'account' }
    }),
    listFeedbackReports: vi.fn<AuthenticatedApi['listFeedbackReports']>(async () => ({ reports: [] })),
  }
  return { api, overseer, calls }
}
type FakeApi = ReturnType<typeof fakeApi>

// jsdom's Blob has no stream(): each image gets one that returns a stream of its own, so a test
// can tell whose stream was sent.
const imageFile = (name: string, bytes: number, type = 'image/png') => {
  const file = new File([new Uint8Array(bytes)], name, { type })
  const stream = new ReadableStream<Uint8Array>()
  Object.defineProperty(file, 'stream', { value: () => stream })
  return { file, stream }
}

let host: HTMLDivElement | undefined
let root: Root | undefined
const onClosed = vi.fn<() => void>()

const renderDialog = async (fake: FakeApi, context: ReportFeedbackContext, config: ServerConfig = CONTENT) => {
  mocks.authenticatedApi = fake.api
  mocks.serverConfig = config
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => { root!.render(<ReportFeedbackDialog context={context} onClosed={onClosed} />) })
}

const dialog = () => {
  const element = document.body.querySelector<HTMLElement>('[role="dialog"]')
  if (element === null) throw new Error('no dialog')
  return element
}
const button = (name: string) => {
  const found = [...dialog().querySelectorAll('button')]
    .find((element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === name)
  if (found === undefined) throw new Error(`no button "${name}"`)
  return found
}
// The one checkbox the dialog can hold, outside a workspace: whether admins may read every
// workspace the reporter owns.
const everyWorkspace = () => dialog().querySelector<HTMLElement>('[role="checkbox"]')
const everyWorkspaceLabel = () => everyWorkspace()?.closest('label')?.textContent?.trim()
const checkEveryWorkspace = () => act(async () => { everyWorkspace()!.click() })
// What an owner chooses between, in a workspace, and the one choice an editor has.
const radios = () => [...dialog().querySelectorAll<HTMLElement>('fieldset [role="radio"]')]
const radioName = (radio: HTMLElement) => radio.closest('label')!.textContent!.trim()
const chosen = () => radios().filter((radio) => radio.getAttribute('aria-checked') === 'true').map(radioName)
// Through the radio's own input: the visible control clicks it with a PointerEvent, which jsdom
// does not have.
const choose = (name: string) => act(async () => {
  radios().find((radio) => radioName(radio) === name)!.closest('label')!.querySelector('input')!.click()
})
const ALL_WORKSPACES = 'Content of all my workspaces'

const typeText = (value: string) => act(async () => {
  const field = dialog().querySelector('textarea')!
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
  field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
})

const attach = (...files: File[]) => act(async () => {
  const input = dialog().querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(input, 'files', { configurable: true, value: files })
  input.dispatchEvent(new Event('change', { bubbles: true }))
})

const send = () => act(async () => { button('Send feedback').click() })

const NO_WORKSPACE_ACCESS =
  'Admins get your feedback, but not this workspace’s content. Only its owner or someone who can edit it can give them that.'
const GRANT_TERMS = 'For 72 hours; you can end it sooner in Feedback. Everything an admin reads is recorded.'
const paragraphs = () => [...dialog().querySelectorAll('form p')].map((p) => p.textContent)

const sendReport = async () => {
  await typeText('The export button does nothing')
  await send()
  expect(dialog().textContent).toContain('Feedback sent.')
}

// A report the reporter filed about the workspace the dialog is opened in.
const filedAbout = (id: string, change: Partial<OwnFeedbackReport> = {}): OwnFeedbackReport =>
  ({ ...REPORT, id, context: { workspaceId: 'w1' }, ...change })
// The API with `reports` as the newest page of the reporter's reports.
const listing = (fake: FakeApi, ...reports: OwnFeedbackReport[]) => {
  fake.api.listFeedbackReports.mockResolvedValue({ reports })
  return fake
}

beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:preview-${Math.random()}`)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  vi.restoreAllMocks()
  mocks.refreshCount.mockClear()
  mocks.prepare.mockReset().mockImplementation(async (image) => image)
  onClosed.mockClear()
  mocks.pathname = '/'
  mocks.unseen = 0
})

describe('what admins may read with a report', () => {
  const workspaceGrant = ['submit', 'openWorkspace', 'grantAdminAccess', 'dispose']

  it.each([['an owner', OWNED], ['a collaborator who can edit', EDITABLE], ['a collaborator who cannot', VIEWED], ['the home page', HOME]])(
    'is nothing, said or asked of %s, where the deployment does not allow content', async (_who, context) => {
      const fake = fakeApi()
      await renderDialog(fake, context, METADATA_ONLY)
      expect(everyWorkspace()).toBeNull()
      expect(radios()).toEqual([])
      expect(dialog().querySelector('form')!.textContent).not.toContain('content')

      await sendReport()
      expect(fake.calls).toEqual(['submit'])
    },
  )

  it('is nothing from the home page unless the reporter lets admins read all their workspaces', async () => {
    const fake = fakeApi()
    await renderDialog(fake, HOME)
    expect(everyWorkspaceLabel()).toBe('Let admins read the content of all my workspaces')
    expect(everyWorkspace()!.getAttribute('aria-checked')).toBe('false')
    expect(radios()).toEqual([])
    expect(paragraphs()).toContain(GRANT_TERMS)

    await sendReport()
    expect(fake.calls).toEqual(['submit'])
  })

  it('is every workspace the reporter owns, from the home page, once they say so', async () => {
    const fake = fakeApi()
    await renderDialog(fake, HOME)
    await checkEveryWorkspace()
    expect(everyWorkspace()!.getAttribute('aria-checked')).toBe('true')

    await sendReport()
    expect(fake.calls).toEqual(['submit', 'grantAccountAdminAccess'])
    expect(fake.api.grantAccountAdminAccess).toHaveBeenCalledExactlyOnceWith({ reportId: 'report-1' })
  })

  it('is the workspace an owner reports about unless they choose all of theirs, and never nothing', async () => {
    const fake = fakeApi()
    await renderDialog(fake, OWNED)
    expect(dialog().querySelector('fieldset')!.textContent).toMatch(/^Give admins access to/)
    expect(radios().map(radioName)).toEqual(['Content of this workspace', ALL_WORKSPACES])
    expect(chosen()).toEqual(['Content of this workspace'])
    expect(everyWorkspace()).toBeNull()
    expect(paragraphs()).toContain(GRANT_TERMS)

    await sendReport()
    expect(fake.calls).toEqual(workspaceGrant)
    expect(fake.overseer.grantAdminAccess).toHaveBeenCalledExactlyOnceWith({ reportId: 'report-1' })
    expect(fake.api.grantAccountAdminAccess).not.toHaveBeenCalled()
  })

  it('is every workspace an owner owns once they say so, under the one grant that covers them all', async () => {
    const fake = fakeApi()
    await renderDialog(fake, OWNED)
    await choose(ALL_WORKSPACES)
    expect(chosen()).toEqual([ALL_WORKSPACES])

    await sendReport()
    expect(fake.calls).toEqual(['submit', 'grantAccountAdminAccess'])
    expect(fake.api.grantAccountAdminAccess).toHaveBeenCalledExactlyOnceWith({ reportId: 'report-1' })
    expect(fake.api.openWorkspace).not.toHaveBeenCalled()
  })

  it('is the workspace a collaborator who can edit it reports about, and no other', async () => {
    const fake = fakeApi()
    await renderDialog(fake, EDITABLE)
    expect(radios().map(radioName)).toEqual(['Content of this workspace'])
    expect(chosen()).toEqual(['Content of this workspace'])
    expect(everyWorkspace()).toBeNull()
    expect(paragraphs()).toContain(GRANT_TERMS)

    await sendReport()
    expect(fake.calls).toEqual(workspaceGrant)
    expect(fake.overseer.grantAdminAccess).toHaveBeenCalledExactlyOnceWith({ reportId: 'report-1' })
  })

  it('is nothing of a workspace its reporter cannot give access to, which the dialog says', async () => {
    const fake = fakeApi()
    await renderDialog(fake, VIEWED)
    expect(paragraphs()).toContain(NO_WORKSPACE_ACCESS)
    expect(paragraphs()).not.toContain(GRANT_TERMS)
    expect(everyWorkspace()).toBeNull()
    expect(radios()).toEqual([])

    await sendReport()
    expect(fake.calls).toEqual(['submit'])
  })

  it('cannot be changed while the report is sent', async () => {
    const fake = fakeApi()
    let file!: (report: OwnFeedbackReport) => void
    fake.api.submitFeedbackReport.mockImplementation(() => new Promise((resolve) => { file = resolve }))
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await send()
    expect(radios().map((radio) => radio.hasAttribute('data-disabled'))).toEqual([true, true])

    await act(async () => { file(REPORT) })
  })

  it('carries no session in its context', () => {
    expectTypeOf<keyof ReportFeedbackContext>().toEqualTypeOf<'workspace' | 'chatId' | 'gadgetId'>()
    expectTypeOf<NonNullable<ReportFeedbackContext['workspace']>>()
      .toEqualTypeOf<{ id: string; access: 'owner' | 'edit' | 'view'; title?: string }>()
  })
})

describe('what the dialog says of where it is', () => {
  const about = () => [...dialog().querySelectorAll('p')].find((p) => p.textContent?.startsWith('About:'))
  const description = () => document.getElementById(dialog().getAttribute('aria-describedby')!)!

  it.each<[string, ReportFeedbackContext, string]>([
    ['the editor', { workspace: { id: 'w1', access: 'owner', title: 'Plans' }, chatId: 7, gadgetId: 3 }, 'About: Plans, its open chat, its gadget'],
    ['a workspace’s menu', { workspace: { id: 'w1', access: 'view', title: 'Plans' } }, 'About: Plans'],
    ['a workspace with no title', OWNED, 'About: A workspace'],
  ])('names what a report from %s is about', async (_where, context, expected) => {
    await renderDialog(fakeApi(), context)
    expect(about()?.textContent).toBe(expected)
  })

  it('names nothing from the home page', async () => {
    await renderDialog(fakeApi(), HOME)
    expect(about()).toBeUndefined()
  })

  it('links to Feedback, where the admins answer', async () => {
    await renderDialog(fakeApi(), OWNED)
    expect(description().textContent).toBe('Tell this deployment’s admins what went wrong or what could be better. They answer in Feedback.')
    expect(description().querySelector('a')?.getAttribute('href')).toBe('/feedback')
  })

  it('names Feedback without a link while the report is sent, so that what went with it is seen', async () => {
    const fake = fakeApi()
    let file!: (report: OwnFeedbackReport) => void
    fake.api.submitFeedbackReport.mockImplementation(() => new Promise((resolve) => { file = resolve }))
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await send()
    expect(description().querySelector('a')).toBeNull()

    await act(async () => { file(REPORT) })
  })

  it('says how many reports hold a new reply, in the link and where Feedback is no link', async () => {
    mocks.unseen = 2
    await renderDialog(fakeApi(), OWNED)
    expect(description().textContent).toBe('Tell this deployment’s admins what went wrong or what could be better. They answer in Feedback (2 with a new reply).')
    expect(description().querySelector('a')?.textContent).toBe('Feedback (2 with a new reply)')

    await act(async () => root!.unmount())
    host!.remove()
    mocks.pathname = '/feedback'
    await renderDialog(fakeApi(), OWNED)
    expect(description().textContent).toBe('Tell this deployment’s admins what went wrong or what could be better. They answer in Feedback (2 with a new reply).')
    expect(description().querySelector('a')).toBeNull()
  })

  it('closes for Feedback while nothing is drafted, unless the browser opens it elsewhere', async () => {
    await renderDialog(fakeApi(), OWNED)
    const link = description().querySelector('a')!
    expect(link.hasAttribute('target')).toBe(false)

    await act(async () => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
    })
    await act(async () => {})
    expect(onClosed).not.toHaveBeenCalled()

    await act(async () => { link.click() })
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
  })

  it.each([
    ['text', () => typeText('The export button does nothing')],
    ['an image', () => attach(imageFile('one.png', 1).file)],
  ])('opens Feedback in another tab and stays open, the draft kept, once it holds %s', async (_what, draft) => {
    await renderDialog(fakeApi(), OWNED)
    await draft()
    const link = description().querySelector('a')!
    expect(link.target).toBe('_blank')
    expect(link.rel).toBe('noopener noreferrer')

    await act(async () => { link.click() })
    await act(async () => {})
    expect(onClosed).not.toHaveBeenCalled()
    expect(dialog().querySelector('form')).not.toBeNull()
  })

  it('names Feedback without a link on the Feedback page', async () => {
    mocks.pathname = '/feedback'
    await renderDialog(fakeApi(), OWNED)
    expect(description().textContent).toBe('Tell this deployment’s admins what went wrong or what could be better. They answer in Feedback.')
    expect(description().querySelector('a')).toBeNull()
  })
})

describe('the feedback already sent about the workspace', () => {
  const LABEL = 'Your feedback about this workspace'
  const FAILED = 'Couldn’t load your feedback about this workspace.'
  const row = () => [...dialog().querySelectorAll<HTMLElement>('ul[aria-labelledby]')]
    .find((list) => document.getElementById(list.getAttribute('aria-labelledby')!)?.textContent === LABEL)
  const pills = () => [...row()?.querySelectorAll<HTMLElement>(':scope > li > *') ?? []]
  const links = () => pills().map((pill) => pill.getAttribute('href'))

  it('is neither read nor shown outside a workspace', async () => {
    const fake = listing(fakeApi(), filedAbout('a'))
    await renderDialog(fake, HOME)

    expect(fake.api.listFeedbackReports).not.toHaveBeenCalled()
    expect(row()).toBeUndefined()
    expect(dialog().textContent).not.toContain(LABEL)
  })

  it('is read once, and shown in its order: the reports about this workspace, closed ones included', async () => {
    const fake = listing(
      fakeApi(),
      filedAbout('a', { text: 'The export button does nothing at all when pressed\nIts second line.', status: 'answered', unseen: true }),
      filedAbout('b', { context: { workspaceId: 'w2' } }),
      filedAbout('c', { text: 'Too slow', status: 'closed' }),
      filedAbout('d', { context: {} }),
    )
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')

    expect(fake.api.listFeedbackReports).toHaveBeenCalledExactlyOnceWith()
    expect(links()).toEqual(['/feedback?report=a', '/feedback?report=c'])
    const [unseen, closed] = pills()
    // The start of its first line, then its status, with a reply not seen yet marked.
    expect(unseen.textContent).toBe('The export button does noth…Answered')
    expect(unseen.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('New reply')
    expect(unseen.getAttribute('aria-label'))
      .toBe('The export button does nothing at all when pressed, Answered, new reply')
    expect(closed.textContent).toBe('Too slowClosed')
    expect(closed.querySelector('[role="img"]')).toBeNull()
    expect(closed.getAttribute('aria-label')).toBe('Too slow, Closed')
  })

  it('is not shown where no report is about this workspace', async () => {
    await renderDialog(listing(fakeApi(), filedAbout('b', { context: { workspaceId: 'w2' } })), OWNED)

    expect(row()).toBeUndefined()
    expect(dialog().textContent).not.toContain(LABEL)
  })

  it('keeps its row’s place while it is read', async () => {
    const fake = fakeApi()
    const read = Promise.withResolvers<{ reports: OwnFeedbackReport[] }>()
    fake.api.listFeedbackReports.mockReturnValue(read.promise)
    await renderDialog(fake, OWNED)

    expect(row()?.getAttribute('aria-busy')).toBe('true')
    expect(pills()).toEqual([])

    await act(async () => { read.resolve({ reports: [filedAbout('a')] }) })
    expect(row()?.getAttribute('aria-busy')).toBe('false')
    expect(links()).toEqual(['/feedback?report=a'])
  })

  it('says in one quiet line that it could not be read, which holds no report up', async () => {
    const fake = fakeApi()
    const read = Promise.withResolvers<{ reports: OwnFeedbackReport[] }>()
    fake.api.listFeedbackReports.mockReturnValue(read.promise)
    await renderDialog(fake, OWNED)
    const focused = document.activeElement

    await act(async () => { read.reject(new Error('Unavailable')) })
    expect(paragraphs()).toContain(FAILED)
    expect(row()).toBeUndefined()
    expect(dialog().querySelector('[role="alert"]')).toBeNull()
    expect(document.activeElement).toBe(focused)

    await typeText('The export button does nothing')
    await send()
    expect(fake.calls).toEqual(['submit', 'openWorkspace', 'grantAdminAccess', 'dispose'])
    expect(dialog().textContent).toContain('Feedback sent.')
    expect(fake.api.listFeedbackReports).toHaveBeenCalledOnce()
  })

  it('closes for a report while nothing is drafted', async () => {
    await renderDialog(listing(fakeApi(), filedAbout('a')), OWNED)
    const [pill] = pills()
    expect(pill.hasAttribute('target')).toBe(false)

    await act(async () => { pill.click() })
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
  })

  it('opens a report in another tab and stays open, the draft kept, once something is drafted', async () => {
    await renderDialog(listing(fakeApi(), filedAbout('a')), OWNED)
    await typeText('The export button does nothing')
    const [pill] = pills()
    expect(pill.getAttribute('target')).toBe('_blank')
    expect(pill.getAttribute('rel')).toBe('noopener noreferrer')

    await act(async () => { pill.click() })
    await act(async () => {})
    expect(onClosed).not.toHaveBeenCalled()
    expect(dialog().querySelector('textarea')!.value).toBe('The export button does nothing')
  })

  it('links nowhere while the report is sent', async () => {
    const fake = listing(fakeApi(), filedAbout('a'))
    let file!: (report: OwnFeedbackReport) => void
    fake.api.submitFeedbackReport.mockImplementation(() => new Promise((resolve) => { file = resolve }))
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await send()

    expect(pills().map((pill) => pill.textContent)).toEqual(['The export button does noth…New'])
    expect(row()!.querySelector('a')).toBeNull()

    await act(async () => { file(REPORT) })
  })
})

describe('what a report says of where its reporter was', () => {
  it.each([
    ['the editor', EDITOR, { workspaceId: 'w1', chatId: 7, gadgetId: 3, appVersion: '1.2.3' }],
    ['a workspace’s menu', OWNED, { workspaceId: 'w1', appVersion: '1.2.3' }],
    ['the home page', HOME, { appVersion: '1.2.3' }],
  ])('from %s', async (_where, context, expected) => {
    const fake = fakeApi()
    await renderDialog(fake, context)
    await typeText('  The export button does nothing  ')
    await send()

    expect(fake.api.submitFeedbackReport).toHaveBeenCalledExactlyOnceWith({
      text: 'The export button does nothing',
      context: expected,
    })
    const sent = fake.api.submitFeedbackReport.mock.calls[0][0].context!
    expect(Object.keys(sent).toSorted()).toEqual(Object.keys(expected).toSorted())
  })
})

describe('what a report says of the app its reporter ran', () => {
  it('names the frontend build the page runs before the backend it is connected to', async () => {
    // The page's entry script, as a build names it.
    const entry = document.head.appendChild(document.createElement('script'))
    entry.type = 'module'
    entry.setAttribute('src', '/assets/index-OLDBUILD.js')
    try {
      const fake = fakeApi()
      // A newer backend than the page: the connection moved to it and the page was not reloaded.
      await renderDialog(fake, HOME, { backendVersion: 'backend-new' } as ServerConfig)
      await typeText('The export button does nothing')
      await send()

      expect(fake.api.submitFeedbackReport.mock.calls[0][0].context)
        .toEqual({ appVersion: '/assets/index-OLDBUILD.js @ backend-new' })
    } finally {
      entry.remove()
    }
  })
})

describe('a report from an editor whose chat or gadget is gone', () => {
  const gone = () => createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.contextNotFound)

  it('is filed for the workspace alone, with its images and its grant', async () => {
    const fake = fakeApi()
    fake.api.submitFeedbackReport.mockRejectedValueOnce(gone())
    await renderDialog(fake, EDITOR)
    await typeText('The export button does nothing')
    await attach(imageFile('one.png', 1).file)
    await send()

    expect(fake.api.submitFeedbackReport.mock.calls.map(([input]) => input.context)).toEqual([
      { workspaceId: 'w1', chatId: 7, gadgetId: 3, appVersion: '1.2.3' },
      { workspaceId: 'w1', appVersion: '1.2.3' },
    ])
    expect(fake.api.addFeedbackReportImage).toHaveBeenCalledOnce()
    expect(fake.overseer.grantAdminAccess).toHaveBeenCalledExactlyOnceWith({ reportId: 'report-1' })
    expect(dialog().querySelector('textarea')).toBeNull()
  })

  it('stays a draft when the workspace is what cannot be opened', async () => {
    const fake = fakeApi()
    fake.api.submitFeedbackReport.mockRejectedValue(gone())
    await renderDialog(fake, EDITOR)
    await typeText('The export button does nothing')
    await send()

    expect(fake.api.submitFeedbackReport).toHaveBeenCalledTimes(2)
    expect(dialog().querySelector('[role="alert"]')?.textContent)
      .toBe('This report names a workspace, chat or gadget you cannot open.')
    expect(dialog().querySelector('textarea')!.value).toBe('The export button does nothing')
  })

  it('is not sent again when it named neither', async () => {
    const fake = fakeApi()
    fake.api.submitFeedbackReport.mockRejectedValue(gone())
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await send()

    expect(fake.api.submitFeedbackReport).toHaveBeenCalledOnce()
  })
})

describe('a capture whose prompt is still unanswered', () => {
  it('is withdrawn when the dialog is unmounted without closing', async () => {
    const stop = vi.fn<() => void>()
    const stream = { getTracks: () => [{ stop, addEventListener: () => {} }] }
    let answerPrompt!: (stream: unknown) => void
    const getDisplayMedia = vi.fn<() => Promise<unknown>>(
      () => new Promise((resolve) => { answerPrompt = resolve }))
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia } })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    try {
      await renderDialog(fakeApi(), HOME)
      await act(async () => { button('Capture this tab').click() })
      expect(getDisplayMedia).toHaveBeenCalledOnce()

      // The shell around the dialog is replaced: no close, so nothing else withdraws the press.
      await act(async () => root!.unmount())
      root = undefined
      await act(async () => { answerPrompt(stream) })

      expect(stop).toHaveBeenCalledOnce()
      expect(play).not.toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(navigator, 'mediaDevices')
    }
  })
})

describe('sending', () => {
  it('files the report, then sends each image, then gives the grant with the report’s id', async () => {
    const fake = fakeApi()
    const one = imageFile('one.png', 1)
    const two = imageFile('two.png', 2)
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await attach(one.file, two.file)
    await send()

    expect(fake.calls).toEqual(['submit', 'image:1', 'image:2', 'openWorkspace', 'grantAdminAccess', 'dispose'])
    expect(fake.api.addFeedbackReportImage.mock.calls).toEqual([
      ['report-1', one.stream, 1],
      ['report-1', two.stream, 2],
    ])
    expect(fake.overseer.grantAdminAccess).toHaveBeenCalledExactlyOnceWith({ reportId: 'report-1' })
    expect(mocks.refreshCount).toHaveBeenCalledOnce()
  })

  it('sends a re-encoded image as the re-encoding, with its length', async () => {
    const fake = fakeApi()
    const large = imageFile('large.png', 64)
    const encoded = imageFile('encoded.webp', 9, 'image/webp')
    mocks.prepare.mockResolvedValueOnce(encoded.file)
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await attach(large.file)
    await send()

    expect(fake.api.addFeedbackReportImage.mock.calls).toEqual([['report-1', encoded.stream, 9]])
  })

  it('holds Send while an image is still being prepared, so that the report goes with it', async () => {
    const fake = fakeApi()
    const encoded = imageFile('encoded.webp', 9, 'image/webp')
    let finish!: (image: Blob) => void
    mocks.prepare.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await renderDialog(fake, HOME)
    await typeText('The export button does nothing')
    await attach(imageFile('large.png', 64).file)

    expect(button('Send feedback').disabled).toBe(true)
    expect(dialog().textContent).toContain('Preparing images…')
    // However the form is asked to submit, nothing is filed without the image.
    await act(async () => { dialog().querySelector('form')!.requestSubmit() })
    expect(fake.calls).toEqual([])

    await act(async () => { finish(encoded.file) })
    expect(dialog().textContent).not.toContain('Preparing images…')
    expect(button('Send feedback').disabled).toBe(false)
    await send()
    expect(fake.calls).toEqual(['submit', 'image:9'])
  })

  it.each([
    ['a refusal of the image', createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.imageNotRecognised),
      'Only PNG, JPEG and WebP images can be attached to a feedback report.'],
    ['too many uploads at once', createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.tooManyUploads),
      'You are uploading too many images to feedback reports at once. Try again in a few minutes.'],
    ['an upload the server cut off', new Error('The image upload took too long. Try again.'),
      'The image upload took too long. Try again.'],
  ])('lets the rest go after %s', async (_what, failure, message) => {
    const fake = fakeApi()
    fake.api.addFeedbackReportImage.mockImplementation(async (_id, _image, byteLength) => {
      fake.calls.push(`image:${byteLength}`)
      if (byteLength === 2) throw failure
      return { id: `image-${byteLength}`, type: 'image/png', byteLength } as FeedbackReportImage
    })
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await attach(imageFile('one.png', 1).file, imageFile('two.png', 2).file, imageFile('three.png', 3).file)
    await send()

    // Each call once: the image that failed is not tried again, and neither is anything else.
    expect(fake.calls)
      .toEqual(['submit', 'image:1', 'image:2', 'image:3', 'openWorkspace', 'grantAdminAccess', 'dispose'])
    expect(dialog().textContent).toContain('Feedback sent.')
    const failures = [...dialog().querySelectorAll('[role="alert"] li')].map((item) => item.textContent)
    expect(failures).toEqual([`two.png: ${message}`])
    expect(dialog().querySelector('a')?.getAttribute('href')).toBe('/feedback')
  })

  it('stays a draft, and files nothing twice, when the report itself is refused', async () => {
    const fake = fakeApi()
    fake.api.submitFeedbackReport
      .mockRejectedValueOnce(createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.tooManyReports))
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await attach(imageFile('one.png', 1).file)
    await send()

    expect(dialog().querySelector('[role="alert"]')?.textContent)
      .toBe('You have filed too many feedback reports today. Try again tomorrow.')
    expect(fake.api.addFeedbackReportImage).not.toHaveBeenCalled()
    expect(dialog().querySelector('textarea')!.value).toBe('The export button does nothing')
    expect(mocks.refreshCount).not.toHaveBeenCalled()
  })
})

// Images pasted from the clipboard are all called "image.png".
const sameName = () => [1, 2, 3].map((bytes) => imageFile('image.png', bytes).file)
const lines = () => [...dialog().querySelectorAll('[role="alert"] li')].map((item) => item.textContent)

describe('images that do not all fit', () => {
  const png = (name: string) => new File([new Uint8Array(8)], name, { type: 'image/png' })

  it('give a refused file’s place to the next, and say the limit only when one is left out', async () => {
    await renderDialog(fakeApi(), HOME)
    await attach(png('1.png'), png('2.png'), png('3.png'), png('4.png'))
    mocks.prepare.mockImplementation(async (image) => {
      if ((image as File).name === 'notes.txt') throw new Error('Only PNG, JPEG and WebP images can be attached.')
      return image
    })

    await attach(new File(['x'], 'notes.txt', { type: 'text/plain' }), png('5.png'))
    expect(dialog().querySelectorAll('img')).toHaveLength(5)
    expect(lines()).toEqual(['notes.txt: Only PNG, JPEG and WebP images can be attached.'])

    await act(async () => { button('Remove 1.png').click() })
    await attach(png('6.png'), png('7.png'))
    expect(dialog().querySelectorAll('img')).toHaveLength(5)
    expect(lines()).toEqual(['A report takes at most 5 images.'])
  })
})

describe('images that share a name', () => {
  it('are numbered, so that each Remove button and each failed upload names one image', async () => {
    const fake = fakeApi()
    const refusal = createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.imageQuotaReached)
    fake.api.addFeedbackReportImage.mockRejectedValue(refusal)
    await renderDialog(fake, HOME)
    await typeText('The export button does nothing')
    await attach(...sameName())

    expect([...dialog().querySelectorAll('li button')].map((remove) => remove.getAttribute('aria-label')))
      .toEqual(['Remove image.png', 'Remove image.png (2)', 'Remove image.png (3)'])

    await send()
    expect(dialog().textContent).toContain('Feedback sent.')
    expect(lines()).toEqual([
      `image.png: ${refusal.message}`,
      `image.png (2): ${refusal.message}`,
      `image.png (3): ${refusal.message}`,
    ])
    expect(console.error).not.toHaveBeenCalled()
  })

  it('are each listed when none of them can be attached', async () => {
    mocks.prepare.mockRejectedValue(new Error('Only PNG, JPEG and WebP images can be attached.'))
    await renderDialog(fakeApi(), HOME)
    await attach(...sameName())

    const refused = 'image.png: Only PNG, JPEG and WebP images can be attached.'
    expect(lines()).toEqual([refused, refused, refused])
    // React reports two list items under one key through console.error.
    expect(console.error).not.toHaveBeenCalled()
  })
})

describe('a grant that fails after the report is filed', () => {
  it('names the workspace’s grant as what failed, and disposes the session it opened', async () => {
    const fake = fakeApi()
    fake.overseer.grantAdminAccess.mockRejectedValue(createAdminAccessError('ADMIN_WORKSPACE_CONTENT_OFF'))
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await send()

    expect(fake.api.submitFeedbackReport).toHaveBeenCalledOnce()
    expect(fake.overseer.grantAdminAccess).toHaveBeenCalledOnce()
    expect(fake.overseer[Symbol.dispose]).toHaveBeenCalledOnce()
    expect(dialog().textContent).toContain('Feedback sent.')
    expect(dialog().querySelector('a')?.getAttribute('href')).toBe('/feedback')
    expect([...dialog().querySelectorAll('[role="alert"] li')].map((item) => item.textContent)).toEqual([
      'Access to this workspace’s content: Admin access to workspace content is turned off on this deployment.',
    ])
    // The form is gone, so nothing can be sent again.
    expect(dialog().querySelector('form')).toBeNull()
  })

  it('names the account-wide grant as what failed', async () => {
    const fake = fakeApi()
    fake.api.grantAccountAdminAccess.mockRejectedValue(createAdminAccessError('ADMIN_WORKSPACE_CONTENT_OFF'))
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await choose(ALL_WORKSPACES)
    await send()

    expect(fake.api.submitFeedbackReport).toHaveBeenCalledOnce()
    expect(fake.api.grantAccountAdminAccess).toHaveBeenCalledExactlyOnceWith({ reportId: 'report-1' })
    expect(fake.api.openWorkspace).not.toHaveBeenCalled()
    expect(dialog().textContent).toContain('Feedback sent.')
    expect([...dialog().querySelectorAll('[role="alert"] li')].map((item) => item.textContent)).toEqual([
      'Access to the content of all your workspaces: Admin access to workspace content is turned off on this deployment.',
    ])
    expect(dialog().querySelector('form')).toBeNull()
  })
})

describe('the session the dialog opens for a workspace’s grant', () => {
  it.each([['a workspace’s menu', OWNED], ['the editor', EDITOR], ['a collaborator who can edit it', EDITABLE]])(
    'is its own, opened from %s once the report is filed, and disposed', async (_where, context) => {
      const fake = fakeApi()
      let file!: (report: OwnFeedbackReport) => void
      fake.api.submitFeedbackReport.mockImplementation(() => new Promise((resolve) => { file = resolve }))
      await renderDialog(fake, context)
      await typeText('The export button does nothing')
        await send()
      expect(fake.api.openWorkspace).not.toHaveBeenCalled()

      await act(async () => { file(REPORT) })
      expect(fake.api.openWorkspace).toHaveBeenCalledExactlyOnceWith('w1')
      expect(fake.overseer.grantAdminAccess).toHaveBeenCalledExactlyOnceWith({ reportId: 'report-1' })
      expect(fake.overseer[Symbol.dispose]).toHaveBeenCalledOnce()
      expect(fake.calls).toEqual(['openWorkspace', 'grantAdminAccess', 'dispose'])
    },
  )

  it('is not opened for the account-wide grant', async () => {
    const fake = fakeApi()
    await renderDialog(fake, OWNED)
    await typeText('The export button does nothing')
    await choose(ALL_WORKSPACES)
    await send()

    expect(fake.calls).toEqual(['submit', 'grantAccountAdminAccess'])
    expect(fake.api.openWorkspace).not.toHaveBeenCalled()
  })
})

describe('the text bound', () => {
  it('counts the trimmed text in UTF-16 code units', async () => {
    const fake = fakeApi()
    await renderDialog(fake, HOME)
    expect(button('Send feedback').disabled).toBe(true)

    // An emoji is two code units: 1,999 letters and one emoji are one over.
    await typeText(`${'a'.repeat(MAX_FEEDBACK_REPORT_TEXT_LENGTH - 1)}😀`)
    expect(dialog().querySelector('[role="status"]')?.textContent)
      .toBe('2001 of 2000 characters: shorten your feedback to send it')
    expect(button('Send feedback').disabled).toBe(true)

    // At the bound once trimmed: the spaces around it do not count.
    const atBound = `${'a'.repeat(MAX_FEEDBACK_REPORT_TEXT_LENGTH - 2)}😀`
    await typeText(`  ${atBound}   `)
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe('2000 of 2000 characters')
    expect(button('Send feedback').disabled).toBe(false)

    await send()
    expect(fake.api.submitFeedbackReport.mock.calls[0][0].text).toBe(atBound)
  })

  it('takes no blank report', async () => {
    const fake = fakeApi()
    await renderDialog(fake, HOME)
    await typeText('   \n  ')
    expect(button('Send feedback').disabled).toBe(true)
  })
})

describe('closing', () => {
  it('tells its host once it has closed', async () => {
    await renderDialog(fakeApi(), HOME)
    await act(async () => { button('Close').click() })
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
  })
})
