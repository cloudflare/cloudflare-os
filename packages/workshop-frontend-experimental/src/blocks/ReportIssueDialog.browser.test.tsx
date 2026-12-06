/* eslint-disable react/react-in-jsx-scope */
// The Report issue dialog's focus, in Chromium: where it starts, where a removed image's button
// leaves it, and the confirmation it moves to once filed.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ReportIssueDialog, type ReportIssueDialogProps } from './ReportIssueDialog'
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

const render = (props: Partial<ReportIssueDialogProps> = {}) => act(() => root.render(
  <ReportIssueDialog open onOpenChange={() => {}} offers={{ workspace: true, account: true }}
    onSubmit={async () => ({ failures: [] })} onOpenMyIssues={() => {}} {...props} />,
))

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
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
  const onSubmit = vi.fn<ReportIssueDialogProps['onSubmit']>(async () => ({ failures: ['shot.png: Not recognised.'] }))
  await render({ onSubmit })
  await act(async () => type('The chart is blank.'))
  await attach(png())
  await act(async () => buttonNamed('Send report')!.click())

  await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('Your report is with the admins.'))
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ text: 'The chart is blank.', priority: 'medium', access: 'metadata', images: [expect.objectContaining({ name: 'shot.png' })] }))
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('shot.png: Not recognised.')
})

it('keeps the draft, and says why, when the report is refused', async () => {
  await render({ onSubmit: async () => { throw new Error('Too many reports today.') } })
  await act(async () => type('The chart is blank.'))
  await act(async () => buttonNamed('Send report')!.click())

  await vi.waitFor(() => expect(dialog().textContent).toContain('Couldn’t file your report: Too many reports today.'))
  expect(dialog().querySelector('textarea')!.value).toBe('The chart is blank.')
})

it('gives Send report focus back when the report is refused, as it is disabled while sent', async () => {
  const refusal = Promise.withResolvers<never>()
  await render({ onSubmit: () => refusal.promise })
  await act(async () => type('The chart is blank.'))
  buttonNamed('Send report')!.focus()
  await act(async () => buttonNamed('Send report')!.click())
  expect(buttonNamed('Sending…')!.disabled).toBe(true)

  await act(async () => refusal.reject(new Error('Too many reports today.')))

  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Send report')))
})

it('says what the report is about, and nothing where it names no workspace', async () => {
  const about = () => [...dialog().querySelectorAll('p')].find((p) => p.textContent?.startsWith('About:'))?.textContent
  await render({ about: 'Plans, its open chat' })
  expect(about()).toBe('About: Plans, its open chat')
  await render({ about: undefined })
  expect(about()).toBeUndefined()
})

it('links to Issues, and names it as plain text where there is nowhere to go', async () => {
  const description = () => document.getElementById(dialog().getAttribute('aria-describedby')!)!
  const onOpenMyIssues = vi.fn<() => void>()
  await render({ onOpenMyIssues, myIssuesHref: '/issues' })
  expect(description().textContent).toBe('Tell this deployment’s admins what went wrong. They answer in Issues.')
  const link = description().querySelector('a')!
  expect(link.getAttribute('href')).toBe('/issues')
  await act(async () => link.click())
  expect(onOpenMyIssues).toHaveBeenCalledOnce()

  await render({ onOpenMyIssues: undefined })
  expect(description().textContent).toBe('Tell this deployment’s admins what went wrong. They answer in Issues.')
  expect(description().querySelector('a')).toBeNull()
})

it('names Issues without a link while the report is sent, so that what went with it is seen', async () => {
  let filed!: (result: { failures: string[] }) => void
  await render({ onSubmit: () => new Promise((resolve) => { filed = resolve }), myIssuesHref: '/issues' })
  const issuesLink = () => dialog().querySelector('a[href="/issues"]')
  expect(issuesLink()).not.toBeNull()
  await act(async () => type('The export button does nothing'))
  await act(async () => buttonNamed('Send report')!.click())
  expect(issuesLink()).toBeNull()
  await act(async () => filed({ failures: [] }))
})
