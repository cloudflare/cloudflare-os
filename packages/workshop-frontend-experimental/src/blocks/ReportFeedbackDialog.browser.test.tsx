/* eslint-disable react/react-in-jsx-scope */
// The Report feedback dialog in Chromium: its focus (where it starts, where a removed image's
// button leaves it, the confirmation it moves to once filed), what it says of content, and its
// pills and its link to Feedback, which keep a draft.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FeedbackPillReport } from './FeedbackReportPills'
import { ReportFeedbackDialog, type ReportFeedbackDialogProps, type ReportRecent } from './ReportFeedbackDialog'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const render = (props: Partial<ReportFeedbackDialogProps> = {}) => act(() => root.render(
  <ReportFeedbackDialog open onOpenChange={() => {}} access={{ workspace: 'given', account: true }}
    onSubmit={async () => ({ failures: [] })} onOpenFeedback={() => {}} {...props} />,
))

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
const description = () => document.getElementById(dialog().getAttribute('aria-describedby')!)!
const buttonNamed = (name: string) => [...dialog().querySelectorAll<HTMLButtonElement>('button')].find((button) => (button.getAttribute('aria-label') ?? button.textContent) === name)
const type = (text: string) => {
  const field = dialog().querySelector('textarea')!
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(field, text)
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

// A tiny PNG, which the dialog takes as it is.
const png = () => new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))], 'shot.png', { type: 'image/png' })

const attach = async (...files: File[]) => {
  const input = dialog().querySelector<HTMLInputElement>('input[type="file"]')!
  const list = new DataTransfer()
  for (const file of files) list.items.add(file)
  input.files = list.files
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
  await vi.waitFor(() => expect(dialog().querySelectorAll('[aria-label="Attached images"] li')).toHaveLength(files.length))
}

it('starts in the field that says what went wrong', async () => {
  await render()
  await vi.waitFor(() => expect(document.activeElement).toBe(dialog().querySelector('textarea')))
})

it('gives the last Remove focus when picked files fill the last slot, as Add images goes', async () => {
  await render()
  buttonNamed('Add images')!.focus()
  await attach(...Array.from({ length: 5 }, (_, index) => new File([png()], `shot-${index + 1}.png`, { type: 'image/png' })))
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Remove shot-5.png')))
})

it('moves focus to the next image’s Remove, then to Add images, as each goes', async () => {
  await render()
  await attach(png(), new File([png()], 'second.png', { type: 'image/png' }))
  await act(async () => buttonNamed('Remove shot.png')!.click())
  expect(document.activeElement).toBe(buttonNamed('Remove second.png'))
  await act(async () => buttonNamed('Remove second.png')!.click())
  expect(document.activeElement).toBe(buttonNamed('Add images'))
})

it('sends the draft, then moves focus to the confirmation and says what did not go', async () => {
  const onSubmit = vi.fn<ReportFeedbackDialogProps['onSubmit']>(async () => ({ failures: ['shot.png: Not recognised.'] }))
  await render({ onSubmit })
  await act(async () => type('The chart is blank.'))
  await attach(png())
  await act(async () => buttonNamed('Send feedback')!.click())

  await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('Your feedback is with the admins.'))
  expect(onSubmit).toHaveBeenCalledWith({ text: 'The chart is blank.', allWorkspaces: false, images: [expect.objectContaining({ name: 'shot.png' })] })
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('shot.png: Not recognised.')
})

it('keeps the draft, and says why, when the report is refused', async () => {
  await render({ onSubmit: async () => { throw new Error('Too many reports today.') } })
  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send feedback')!.click())

  await vi.waitFor(() => expect(dialog().textContent).toContain('Couldn’t send your feedback: Too many reports today.'))
  expect(dialog().querySelector('textarea')!.value).toBe('The chart is blank.')
})

it('gives Send feedback focus back when the report is refused, as it is disabled while sent', async () => {
  const refusal = Promise.withResolvers<never>()
  await render({ onSubmit: () => refusal.promise })
  await act(async () => type('The chart is blank.'))
  buttonNamed('Send feedback')!.focus()
  await act(async () => buttonNamed('Send feedback')!.click())
  expect(buttonNamed('Sending…')!.disabled).toBe(true)

  await act(async () => refusal.reject(new Error('Too many reports today.')))

  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Send feedback')))
})

it('says what the report is about, and nothing where it names no workspace', async () => {
  const about = () => [...dialog().querySelectorAll('p')].find((p) => p.textContent?.startsWith('About:'))?.textContent
  await render({ about: 'Plans, its open chat' })
  expect(about()).toBe('About: Plans, its open chat')
  await render({ about: undefined })
  expect(about()).toBeUndefined()
})

it('links to Feedback, and names it as plain text where there is nowhere to go', async () => {
  const onOpenFeedback = vi.fn<() => void>()
  await render({ onOpenFeedback, feedbackHref: '/feedback' })
  expect(description().textContent).toBe('Tell this deployment’s admins what went wrong or what could be better. They answer in Feedback.')
  const link = description().querySelector('a')!
  expect(link.getAttribute('href')).toBe('/feedback')
  await act(async () => link.click())
  expect(onOpenFeedback).toHaveBeenCalledOnce()

  await render({ onOpenFeedback: undefined })
  expect(description().textContent).toBe('Tell this deployment’s admins what went wrong or what could be better. They answer in Feedback.')
  expect(description().querySelector('a')).toBeNull()
})

it('names Feedback without a link while the report is sent, so that what went with it is seen', async () => {
  let filed!: (result: { failures: string[] }) => void
  await render({ onSubmit: () => new Promise((resolve) => { filed = resolve }), feedbackHref: '/feedback' })
  const feedbackLink = () => dialog().querySelector('a[href="/feedback"]')
  expect(feedbackLink()).not.toBeNull()
  await act(async () => type('The export button does nothing'))
  await act(async () => buttonNamed('Send feedback')!.click())
  expect(feedbackLink()).toBeNull()
  await act(async () => filed({ failures: [] }))
})

it('says how many reports hold a new reply beside Feedback, where any does', async () => {
  await render({ feedbackHref: '/feedback', unseen: 2 })
  expect(description().textContent).toBe('Tell this deployment’s admins what went wrong or what could be better. They answer in Feedback (2 with a new reply).')
  expect(description().querySelector('a')!.textContent).toBe('Feedback')

  await render({ onOpenFeedback: undefined, unseen: 2 })
  expect(description().textContent).toBe('Tell this deployment’s admins what went wrong or what could be better. They answer in Feedback (2 with a new reply).')
})

// What the dialog says of content, the checkbox it has for all of the reporter's workspaces
// outside a workspace, and the select an owner chooses with in one.
const accessGroup = () => dialog().querySelector<HTMLElement>('[role="group"][aria-labelledby="report-feedback-access"]')
const checkbox = () => dialog().querySelector<HTMLElement>('[role="checkbox"]')
const accessSelect = () => [...dialog().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.getAttribute('aria-label')?.startsWith('Give admins access to: '))
const GRANT_TERMS = 'That lasts 72 hours, and you can end it sooner in Feedback. Everything an admin reads is recorded.'

it('says nothing of content where the deployment lets none be read', async () => {
  await render({ access: { workspace: 'none', account: false } })
  expect(accessGroup()).toBeNull()
  expect(checkbox()).toBeNull()
  expect(accessSelect()).toBeUndefined()
})

it('outside a workspace, offers all of the reporter’s workspaces, unticked, and sends what is ticked', async () => {
  const onSubmit = vi.fn<ReportFeedbackDialogProps['onSubmit']>(async () => ({ failures: [] }))
  await render({ access: { workspace: 'none', account: true }, onSubmit })
  expect(accessGroup()!.textContent).toBe(`Admin accessLet admins read the content of all my workspaces${GRANT_TERMS}`)
  expect(accessSelect()).toBeUndefined()
  expect(checkbox()!.getAttribute('aria-label')).toBe('Let admins read the content of all my workspaces')
  expect(checkbox()!.getAttribute('aria-checked')).toBe('false')

  await act(async () => checkbox()!.click())
  expect(checkbox()!.getAttribute('aria-checked')).toBe('true')
  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send feedback')!.click())
  await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ text: 'The chart is blank.', images: [], allWorkspaces: true }))
})

it('lets the owner choose between the workspace’s content, chosen as it opens, and all of theirs, and never neither', async () => {
  const onSubmit = vi.fn<ReportFeedbackDialogProps['onSubmit']>(async () => ({ failures: [] }))
  await render({ access: { workspace: 'given', account: true }, onSubmit })
  expect(accessGroup()!.textContent).toBe(`Give admins access toContent of this workspace${GRANT_TERMS}`)
  expect(checkbox()).toBeNull()

  await act(async () => accessSelect()!.click())
  await vi.waitFor(() => expect(document.querySelector('[role="menuitemradio"]')).not.toBeNull())
  const options = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
  expect(options.map((option) => [option.textContent, option.getAttribute('aria-checked')]))
    .toEqual([['Content of this workspace', 'true'], ['Content of all my workspaces', 'false']])
  await act(async () => options[1].click())
  await vi.waitFor(() => expect(accessSelect()!.getAttribute('aria-label')).toBe('Give admins access to: Content of all my workspaces'))

  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send feedback')!.click())
  await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ text: 'The chart is blank.', images: [], allWorkspaces: true }))
})

it('sends the workspace’s content alone where the owner leaves the choice as it opened', async () => {
  const onSubmit = vi.fn<ReportFeedbackDialogProps['onSubmit']>(async () => ({ failures: [] }))
  await render({ access: { workspace: 'given', account: true }, onSubmit })
  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send feedback')!.click())
  await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ text: 'The chart is blank.', images: [], allWorkspaces: false }))
})

it('shows an editor the workspace’s content as the one choice, chosen, and sends it', async () => {
  const onSubmit = vi.fn<ReportFeedbackDialogProps['onSubmit']>(async () => ({ failures: [] }))
  await render({ access: { workspace: 'given', account: false }, onSubmit })
  expect(accessGroup()!.textContent).toBe(`Give admins access toContent of this workspace${GRANT_TERMS}`)
  expect(checkbox()).toBeNull()

  await act(async () => accessSelect()!.click())
  await vi.waitFor(() => expect(document.querySelector('[role="menuitemradio"]')).not.toBeNull())
  expect([...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map((option) => [option.textContent, option.getAttribute('aria-checked')]))
    .toEqual([['Content of this workspace', 'true']])
  await act(async () => document.querySelector<HTMLElement>('[role="menuitemradio"]')!.click())

  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send feedback')!.click())
  await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ text: 'The chart is blank.', images: [], allWorkspaces: false }))
})

it('tells a viewer the workspace’s content is not theirs to give, with nothing to tick or choose', async () => {
  await render({ access: { workspace: 'unavailable', account: false } })
  expect(accessGroup()!.textContent).toBe('Admin accessAdmins get your feedback, but not this workspace’s content. Only its owner or someone who can edit it can give them that.')
  expect(checkbox()).toBeNull()
  expect(accessSelect()).toBeUndefined()
})

it('holds the checkbox while the report is sent', async () => {
  await render({ access: { workspace: 'none', account: true }, onSubmit: () => new Promise(() => {}) })
  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send feedback')!.click())
  const box = checkbox()!
  expect(box.hasAttribute('disabled') || box.getAttribute('aria-disabled') === 'true' || box.hasAttribute('data-disabled')).toBe(true)
})

it('says what the owner chose in place of the select while the report is sent', async () => {
  await render({ access: { workspace: 'given', account: true }, onSubmit: () => new Promise(() => {}) })
  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send feedback')!.click())
  expect(accessSelect()).toBeUndefined()
  expect(accessGroup()!.textContent).toBe(`Give admins access toContent of this workspace${GRANT_TERMS}`)
})

const PILLS: FeedbackPillReport[] = [
  { id: 'r-1', text: 'The chart is blank', status: 'answered', unseen: true },
  { id: 'r-2', text: 'Typo in the legend', status: 'closed', unseen: false },
]
const listed = (change: Partial<Extract<ReportRecent, { state: 'listed' }>> = {}): ReportRecent =>
  ({ state: 'listed', reports: PILLS, hrefOf: (id) => `/feedback?report=${id}`, onOpen: () => {}, ...change })
const pillRow = () => dialog().querySelector<HTMLElement>('ul[aria-label="Your feedback about this workspace"]')
const pillNamed = (name: string) => pillRow()!.querySelector<HTMLElement>(`[aria-label="${name}"]`)!

it('shows the reporter’s earlier reports about the workspace as pills, closed ones too, and none outside one', async () => {
  await render({ about: 'Plans', recent: listed() })
  expect([...pillRow()!.querySelectorAll('a')].map((pill) => pill.getAttribute('aria-label')))
    .toEqual(['The chart is blank, Answered, new reply', 'Typo in the legend, Closed'])

  await render({ recent: undefined })
  expect(pillRow()).toBeNull()
})

it('has no row where the reporter filed nothing about the workspace', async () => {
  await render({ about: 'Plans', recent: listed({ reports: [] }) })
  expect(pillRow()).toBeNull()
})

it('holds the row’s place while the pills are read, and says quietly when they could not be, in the same place', async () => {
  const fieldTop = () => dialog().querySelector('textarea')!.getBoundingClientRect().top - dialog().getBoundingClientRect().top
  await render({ about: 'Plans', recent: listed() })
  const withPills = fieldTop()

  await render({ about: 'Plans', recent: { state: 'loading' } })
  expect(pillRow()).toBeNull()
  expect(fieldTop()).toBe(withPills)

  await render({ about: 'Plans', recent: { state: 'failed' } })
  expect(fieldTop()).toBe(withPills)
  const said = [...dialog().querySelectorAll('p')].find((p) => p.textContent === 'Couldn’t load your earlier feedback about this workspace.')!
  expect(said).toBeDefined()
  // Quiet: it is not announced, has nothing to press and takes no focus.
  expect(said.closest('[role="alert"], [role="status"]')).toBeNull()
  expect(dialog().querySelector('[role="alert"]')).toBeNull()
  expect(document.activeElement).toBe(dialog().querySelector('textarea'))
})

it.each([
  ['are still read', { state: 'loading' }],
  ['could not be read', { state: 'failed' }],
] as const)('sends the report while the pills %s', async (_while, recent) => {
  const onSubmit = vi.fn<ReportFeedbackDialogProps['onSubmit']>(async () => ({ failures: [] }))
  await render({ about: 'Plans', recent, onSubmit })
  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send feedback')!.click())
  await vi.waitFor(() => expect(dialog().textContent).toContain('Your feedback is with the admins.'))
  expect(onSubmit).toHaveBeenCalledOnce()
})

it('goes to a report from its pill, closing the dialog, while nothing is drafted', async () => {
  const onOpen = vi.fn<(id: string) => void>()
  const onOpenChange = vi.fn<(open: boolean) => void>()
  await render({ about: 'Plans', recent: listed({ onOpen }), onOpenChange })
  const pill = pillNamed('Typo in the legend, Closed')
  expect(pill.hasAttribute('target')).toBe(false)

  await act(async () => pill.click())

  expect(onOpenChange).toHaveBeenCalledWith(false)
  expect(onOpen).toHaveBeenCalledWith('r-2')
})

// Presses a link that opens in another tab without letting the tab open: resolves whether the
// dialog had left the press to the browser.
const pressNewTabLink = async (link: HTMLElement) => {
  let left: boolean | undefined
  const stop = (event: MouseEvent) => { left = !event.defaultPrevented; event.preventDefault() }
  document.addEventListener('click', stop)
  await act(async () => link.click())
  document.removeEventListener('click', stop)
  return left
}

it.each([
  ['text', async () => { await act(async () => type('The chart is blank.')) }],
  ['an image', async () => { await attach(png()) }],
])('with %s drafted, opens a pill and Feedback in another tab and keeps the dialog and the draft', async (_what, draft) => {
  const onOpen = vi.fn<(id: string) => void>()
  const onOpenFeedback = vi.fn<() => void>()
  const onOpenChange = vi.fn<(open: boolean) => void>()
  await render({ about: 'Plans', recent: listed({ onOpen }), onOpenFeedback, feedbackHref: '/feedback', onOpenChange })
  await draft()

  const pill = pillNamed('The chart is blank, Answered, new reply')
  const feedback = description().querySelector('a')!
  for (const [link, href] of [[pill, '/feedback?report=r-1'], [feedback, '/feedback']] as const) {
    expect(link.getAttribute('href')).toBe(href)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(await pressNewTabLink(link)).toBe(true)
  }

  expect(onOpen).not.toHaveBeenCalled()
  expect(onOpenFeedback).not.toHaveBeenCalled()
  expect(onOpenChange).not.toHaveBeenCalled()
  expect(dialog().querySelector('textarea')).not.toBeNull()
})

it('goes to Feedback in place again once the draft is emptied', async () => {
  const onOpenFeedback = vi.fn<() => void>()
  await render({ onOpenFeedback, feedbackHref: '/feedback' })
  await act(async () => type('The chart'))
  expect(description().querySelector('a')!.getAttribute('target')).toBe('_blank')
  await act(async () => type('  '))
  expect(description().querySelector('a')!.hasAttribute('target')).toBe(false)
  await act(async () => description().querySelector('a')!.click())
  expect(onOpenFeedback).toHaveBeenCalledOnce()
})

it('draws the pills as plain text while the report is sent', async () => {
  await render({ about: 'Plans', recent: listed(), onSubmit: () => new Promise(() => {}) })
  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send feedback')!.click())
  expect(pillRow()!.querySelectorAll('li')).toHaveLength(2)
  expect(pillRow()!.querySelectorAll('a, button')).toHaveLength(0)
})
