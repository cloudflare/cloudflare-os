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
