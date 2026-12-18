/* eslint-disable react/react-in-jsx-scope */
// Deleting a chat in Chromium: it says what goes with it besides the conversation once that is
// read, and offers the way to the chat to keep its changes first.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { DeleteChatDialog, lossLines, type ChatDeletionLosses } from './DeleteChatDialog'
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

const NOTHING: ChatDeletionLosses = { newGadgets: [], unkept: [], workingCopies: [], pendingActions: 0, agentWorking: false }

const render = (loadLosses: () => Promise<ChatDeletionLosses>) => {
  const onConfirm = vi.fn<() => Promise<void>>(async () => {})
  const onOpenChat = vi.fn<() => void>()
  act(() => root.render(
    <DeleteChatDialog open onOpenChange={() => {}} title="Paris slideshow" loadLosses={loadLosses} onConfirm={onConfirm} onOpenChat={onOpenChat} />,
  ))
  return { onConfirm, onOpenChat }
}

it('says each thing that goes with the chat in plain words', () => {
  expect(lossLines({ newGadgets: ['Paris'], unkept: ['Budget', 'Trip', 'Packing', 'Notes'], workingCopies: ['cloudflare-os'], pendingActions: 2, agentWorking: true })).toEqual([
    'New gadget Paris, not kept yet',
    'Changes you haven’t kept to Budget, Trip and 2 more',
    '2 actions waiting for approval (they won’t run)',
    'Its working copy of cloudflare-os, including changes you’ve kept',
    'The agent’s work in progress (it stops)',
  ])
  expect(lossLines({ ...NOTHING, newGadgets: ['A', 'B'], unkept: ['Budget', ''], pendingActions: 1, workingCopies: ['a', 'b'] })).toEqual([
    'New gadgets A and B, not kept yet',
    'Changes you haven’t kept to Budget and Untitled',
    '1 action waiting for approval (it won’t run)',
    'Its working copies of a and b, including changes you’ve kept',
  ])
  expect(lossLines(NOTHING)).toEqual([])
})

it('waits for what else goes before it can be deleted', async () => {
  let found!: (losses: ChatDeletionLosses) => void
  const { onConfirm } = render(() => new Promise((resolve) => { found = resolve }))

  await expect.element(page.getByText('Checking what else is in this chat…')).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Delete chat' })).toBeDisabled()
  found(NOTHING)

  await userEvent.click(page.getByRole('button', { name: 'Delete chat' }))
  expect(onConfirm).toHaveBeenCalledOnce()
  expect(page.getByText('This also deletes:').query()).toBeNull()
})

it('lists what hasn’t been kept and offers to open the chat to keep it', async () => {
  const { onConfirm, onOpenChat } = render(async () => ({ ...NOTHING, unkept: ['Budget'], pendingActions: 1 }))

  const also = page.getByRole('region', { name: 'Also deleted' })
  await expect.element(also.getByRole('listitem').first()).toHaveTextContent('Changes you haven’t kept to Budget')
  await userEvent.click(page.getByRole('button', { name: 'Open chat' }))

  expect(onOpenChat).toHaveBeenCalledOnce()
  expect(onConfirm).not.toHaveBeenCalled()
})

it('offers no way to the chat where nothing in it could be kept', async () => {
  render(async () => ({ ...NOTHING, workingCopies: ['cloudflare-os'] }))

  await expect.element(page.getByText('Its working copy of cloudflare-os, including changes you’ve kept')).toBeVisible()
  expect(page.getByRole('button', { name: 'Open chat' }).query()).toBeNull()
})

it('still lets it be deleted when what else goes couldn’t be read, and checks again', async () => {
  const loadLosses = vi.fn<() => Promise<ChatDeletionLosses>>()
    .mockRejectedValueOnce(new Error('The workspace couldn’t be reached.'))
    .mockResolvedValue({ ...NOTHING, agentWorking: true })
  render(loadLosses)

  await expect.element(page.getByText('Couldn’t check what else is in this chat: The workspace couldn’t be reached.')).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Delete chat' })).toBeEnabled()
  await userEvent.click(page.getByRole('button', { name: 'Check again' }))

  await expect.element(page.getByText('The agent’s work in progress (it stops)')).toBeVisible()
})
