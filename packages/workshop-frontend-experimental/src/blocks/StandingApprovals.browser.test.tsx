/* eslint-disable react/react-in-jsx-scope */
// Approving a kind of action ahead of time, in Chromium: it is chosen from a real menu, and the
// question it asks is a real dialog.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { StandingApprovals, type StandingApprovalsProps } from './StandingApprovals'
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

const POST = { key: '1:post', label: 'Post a message', connection: '#planning' }
// Two connections that offer a kind of one name.
const OFFERS: StandingApprovalsProps['offers'] = [
  { key: '1', connection: '#planning', kinds: [POST] },
  { key: '2', connection: '#platform-leads', kinds: [{ key: '2:post', label: 'Post a message', connection: '#platform-leads' }] },
]

const render = (props: Partial<StandingApprovalsProps> = {}) => {
  const onApprove = vi.fn<StandingApprovalsProps['onApprove']>()
  root.render(<StandingApprovals approved={[]} offers={OFFERS} onApprove={onApprove} onStop={() => {}} {...props} />)
  return onApprove
}

const add = () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Always approve')
const offered = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent)
const question = () => document.querySelector<HTMLElement>('[role="dialog"]')
const answer = (label: string) => [...question()!.querySelectorAll('button')].find((button) => button.textContent === label)!

it('sets a rule only once the question it asks is confirmed', async () => {
  const onApprove = render()
  await vi.waitFor(() => expect(add()).toBeDefined())
  await userEvent.click(add()!)
  // Each says which connection it is on, for whoever cannot see the line it is under.
  await vi.waitFor(() => expect(offered()).toEqual(['Post a message on #planning', 'Post a message on #platform-leads']))
  await userEvent.click(document.querySelectorAll<HTMLElement>('[role="menuitem"]')[1]!)

  await vi.waitFor(() => expect(question()?.textContent).toContain('Always approve “Post a message”?'))
  expect(question()!.textContent).toContain('on #platform-leads')
  // What a rule covers, and that it changes nothing else, so that it is not taken for more.
  expect(question()!.textContent).toContain('chats in Review mode may do this')
  expect(question()!.textContent).toContain('changes nothing for a chat in Auto mode, or for what a gadget does outside a chat')
  expect(container.textContent).toContain('Nothing here changes a chat in Auto mode, or what a gadget does outside a chat')
  expect(onApprove).not.toHaveBeenCalled()

  await userEvent.click(answer('Cancel'))
  await vi.waitFor(() => expect(question()).toBeNull())
  expect(onApprove).not.toHaveBeenCalled()

  await userEvent.click(add()!)
  await vi.waitFor(() => expect(offered()).toHaveLength(2))
  await userEvent.click(document.querySelectorAll<HTMLElement>('[role="menuitem"]')[0]!)
  await vi.waitFor(() => expect(question()?.textContent).toContain('on #planning'))
  await userEvent.click(answer('Always approve'))
  expect(onApprove.mock.calls).toEqual([['1:post']])
})

it('offers nothing more in a workspace that has read sensitive data, where what is approved can still be stopped', async () => {
  const onStop = vi.fn<StandingApprovalsProps['onStop']>()
  render({ approved: [POST], restricted: true, onStop })
  await vi.waitFor(() => expect(container.textContent).toContain('This workspace has read sensitive data'))
  expect(add()).toBeUndefined()
  await userEvent.click(container.querySelector<HTMLButtonElement>('button[aria-label="Stop approving Post a message on #planning"]')!)
  expect(onStop.mock.calls).toEqual([['1:post']])
})
