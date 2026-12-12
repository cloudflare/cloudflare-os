/* eslint-disable react/react-in-jsx-scope */
// The question a chat's changes wait on, opened to what keeping does: each action's row has a
// Deny of its own, in Chromium, where the rows are real buttons beside real buttons.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KeepChangesCard, type KeepChangesCardProps } from './KeepChangesCard'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const EDIT = { title: 'Edit Google Doc', resource: { title: 'Launch plan' }, service: { name: 'Google Docs' } }
const EMAIL = { id: 6, title: 'Send email: Launch notes', resource: { title: 'Gmail Inbox' }, service: { name: 'Gmail' } }

const render = (props: Partial<KeepChangesCardProps>) => {
  const onDenyRequest = vi.fn<NonNullable<KeepChangesCardProps['onDenyRequest']>>()
  root.render(<KeepChangesCard changes={[]} onKeep={() => {}} onDiscard={() => {}} open onToggle={() => {}} onDenyRequest={onDenyRequest} {...props} />)
  return onDenyRequest
}

const denies = () => [...container.querySelectorAll<HTMLButtonElement>('li button')].filter((button) => button.textContent?.startsWith('Deny'))

it('has a Deny on each action’s row, which denies what the row stands for and nothing else', async () => {
  const onDenyRequest = render({
    apps: [{ gadgetId: 1, title: 'Tip Jar', files: 2 }],
    requests: [{ id: 4, ...EDIT }, EMAIL, { id: 7, ...EDIT }],
  })
  await vi.waitFor(() => expect(denies()).toHaveLength(2))
  // Two edits to one doc are one row, which says it denies both.
  expect(denies().map((button) => [button.textContent, button.getAttribute('aria-label')])).toEqual([
    ['Deny all', 'Deny Edit Google Doc, all 2'], ['Deny', 'Deny Send email: Launch notes'],
  ])
  denies()[0].click()
  expect(onDenyRequest).toHaveBeenCalledExactlyOnceWith([4, 7])
})

it('has none where one row is all there is to answer, which the answers are about', async () => {
  render({ requests: [EMAIL], onDenyRequests: () => {} })
  await vi.waitFor(() => expect(container.querySelector('li')).not.toBeNull())
  expect(denies()).toHaveLength(0)
})

it('has none on a row that stands for an action answered on its own card, as one that failed is', async () => {
  render({ requests: [{ id: 4, ...EDIT }, { ...EDIT }, EMAIL, { ...EMAIL, id: undefined, title: 'Send email: Budget' }] })
  await vi.waitFor(() => expect(container.querySelectorAll('li')).toHaveLength(3))
  expect(denies().map((button) => button.getAttribute('aria-label'))).toEqual(['Deny Send email: Launch notes'])
})

it('holds the other answers while one row is being denied', async () => {
  render({ requests: [{ id: 4, ...EDIT }, EMAIL], onDenyRequest: () => new Promise<void>(() => {}), onDenyRequests: () => {} })
  await vi.waitFor(() => expect(denies()).toHaveLength(2))
  denies()[1].click()
  await vi.waitFor(() => expect(denies()[1].getAttribute('aria-busy')).toBe('true'))
  const answers = [...container.querySelectorAll<HTMLButtonElement>('[data-answers] button')]
  expect(answers.map((button) => [button.textContent, button.disabled])).toEqual([['Deny', true], ['Approve', true]])
  expect(denies()[0].disabled).toBe(true)
})
