/* eslint-disable react/react-in-jsx-scope */
// The question a chat's changes wait on, opened to what keeping does: each action's row has a
// Deny of its own, in Chromium, where the rows are real buttons beside real buttons.

import { AnimatePresence } from 'motion/react'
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

it('warns beside its answers that the workspace has read sensitive data, open or folded, where keeping carries out actions', async () => {
  const note = () => container.querySelector('[role="note"]')
  const approve = () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Approve')
  render({ requests: [{ id: 4, ...EDIT }, EMAIL], onDenyRequests: () => {}, restricted: true, open: false })
  await vi.waitFor(() => expect(note()?.textContent).toContain('sensitive data'))
  // The answer that approves them all is described by it.
  expect(approve()?.getAttribute('aria-describedby')).toBe(note()?.id)
  render({ requests: [{ id: 4, ...EDIT }, EMAIL], onDenyRequests: () => {}, restricted: true })
  await vi.waitFor(() => expect(container.querySelectorAll('li')).toHaveLength(2))
  expect(note()).not.toBeNull()
  // Changes to gadgets alone carry nothing out, and warn of nothing.
  render({ apps: [{ gadgetId: 1, title: 'Tip Jar', files: 2 }], restricted: true })
  await vi.waitFor(() => expect(note()).toBeNull())
})

it('takes no answer as it leaves, once what it asked about was answered elsewhere', async () => {
  const onKeepAlways = vi.fn<() => void>()
  const card = <KeepChangesCard key="keep" changes={[]} requests={[EMAIL]} onDenyRequests={() => {}} onKeep={() => {}} onKeepAlways={onKeepAlways} onDiscard={() => {}} open={false} onToggle={() => {}} />
  const always = () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Approve, and let the agent go ahead without asking')
  root.render(<AnimatePresence>{card}</AnimatePresence>)
  await vi.waitFor(() => expect(always()).toBeDefined())
  root.render(<AnimatePresence>{null}</AnimatePresence>)
  // Still drawn as it goes, and inert.
  await vi.waitFor(() => expect(always()?.closest('[inert]')).not.toBeNull())
  always()?.click()
  expect(onKeepAlways).not.toHaveBeenCalled()
})

it('says beside its answers that part of what an action sends is not shown, naming it among several', async () => {
  const note = () => container.querySelector('[role="note"]')
  const approve = () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Approve')
  render({ requests: [{ id: 4, ...EDIT }, { ...EMAIL, incomplete: true }], onDenyRequests: () => {}, open: false })
  await vi.waitFor(() => expect(note()?.textContent).toBe('Part of what “Send email: Launch notes” will send isn’t shown.'))
  expect(approve()?.getAttribute('aria-describedby')).toBe(note()?.id)
  render({ requests: [{ ...EMAIL, incomplete: true }], onDenyRequests: () => {}, open: false })
  await vi.waitFor(() => expect(note()?.textContent).toBe('Part of what this action will send isn’t shown.'))
  render({ requests: [{ id: 4, ...EDIT }, EMAIL], onDenyRequests: () => {}, open: false })
  await vi.waitFor(() => expect(note()).toBeNull())
})
