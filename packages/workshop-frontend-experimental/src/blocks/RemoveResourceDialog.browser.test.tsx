/* eslint-disable react/react-in-jsx-scope */
// Removing a protected resource in Chromium: it is removed only once no chat has read from it, and
// otherwise the chats that have are listed to be deleted first, each asked about on its own, never
// deleted along with it.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { RemoveResourceDialog, type AffectedChat } from './RemoveResourceDialog'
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

const NOTHING = { newGadgets: [], unkept: [], workingCopies: [], pendingActions: 0, agentWorking: false }
// Reads the chat it is given at once, as the workspace's reader does, so one called without a chat
// throws. Chat 4 changed a gadget nobody kept, which a chat's own dialog would offer to open it for.
const loadChatLosses = ({ id }: AffectedChat) => Promise.resolve({ ...NOTHING, unkept: id === 4 ? ['Budget'] : [] })

const render = (
  chats: () => Promise<readonly AffectedChat[]>,
  onConfirm = vi.fn<() => Promise<void>>(async () => {}),
  onDeleteChat = vi.fn<(chat: AffectedChat) => Promise<void>>(async () => {}),
) => {
  act(() => root.render(
    <RemoveResourceDialog
      open
      onOpenChange={() => {}}
      title="cloudflare/cloudflare-os"
      loadChats={chats}
      onConfirm={onConfirm}
      loadChatLosses={loadChatLosses}
      onDeleteChat={onDeleteChat}
    />,
  ))
  return { onConfirm, onDeleteChat }
}

it('removes the resource once no chat has read from it', async () => {
  const { onConfirm } = render(async () => [])

  await userEvent.click(page.getByRole('button', { name: 'Remove', exact: true }))

  expect(onConfirm).toHaveBeenCalledOnce()
})

it('lists the chats that read from it to be deleted first, offering no removal', async () => {
  const { onConfirm } = render(async () => [
    { id: 4, title: 'Adding Cloudflare-OS GitHub Repository' },
    { id: 5, title: '' },
  ])

  await expect.element(page.getByRole('heading', { name: 'Can’t remove cloudflare/cloudflare-os yet' })).toBeVisible()
  await expect.element(page.getByRole('dialog')).toHaveAccessibleDescription(
    'These 2 chats contain data from it. Delete them first, then remove the resource.')
  await expect.element(page.getByRole('button', { name: 'Remove', exact: true })).not.toBeInTheDocument()
  await expect.element(page.getByRole('button', { name: 'Delete Untitled chat' })).toBeVisible()
  expect(onConfirm).not.toHaveBeenCalled()
})

it('deletes each chat in the way from there, asking first, then offers the removal', async () => {
  let chats: AffectedChat[] = [{ id: 4, title: 'Adding Cloudflare-OS GitHub Repository' }, { id: 5, title: 'Triage' }]
  const { onConfirm, onDeleteChat } = render(async () => chats, undefined, vi.fn(async (chat: AffectedChat) => {
    chats = chats.filter(({ id }) => id !== chat.id)
  }))

  await userEvent.click(page.getByRole('button', { name: 'Delete Adding Cloudflare-OS GitHub Repository' }))
  await expect.element(page.getByRole('heading', { name: 'Delete “Adding Cloudflare-OS GitHub Repository”?' })).toBeVisible()
  await userEvent.click(page.getByRole('button', { name: 'Delete chat' }))

  expect(onDeleteChat).toHaveBeenCalledWith({ id: 4, title: 'Adding Cloudflare-OS GitHub Repository' })
  await expect.element(page.getByRole('button', { name: 'Delete Adding Cloudflare-OS GitHub Repository' })).not.toBeInTheDocument()
  await expect.element(page.getByRole('dialog', { name: 'Can’t remove cloudflare/cloudflare-os yet' })).toHaveAccessibleDescription(
    'This chat contains data from it. Delete it first, then remove the resource.')

  await userEvent.click(page.getByRole('button', { name: 'Delete Triage' }))
  await userEvent.click(page.getByRole('button', { name: 'Delete chat' }))

  await expect.element(page.getByRole('heading', { name: 'Remove cloudflare/cloudflare-os?' })).toBeVisible()
  await userEvent.click(page.getByRole('button', { name: 'Remove', exact: true }))
  expect(onConfirm).toHaveBeenCalledOnce()
})

it('asks about a chat in the dialog’s place, with no way to it, and goes back to the list when cancelled', async () => {
  const { onDeleteChat } = render(async () => [{ id: 4, title: 'Triage' }])

  await userEvent.click(page.getByRole('button', { name: 'Delete Triage' }))
  await expect.element(page.getByRole('button', { name: 'Delete chat' })).toBeEnabled()
  // One dialog, now asking about the chat.
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  await expect.element(page.getByRole('dialog', { name: 'Delete “Triage”?' })).toBeVisible()
  await expect.element(page.getByText('Changes you haven’t kept to Budget')).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Open chat' })).not.toBeInTheDocument()
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toHaveFocus()
  await userEvent.click(page.getByRole('button', { name: 'Cancel' }))

  await expect.element(page.getByRole('heading', { name: 'Delete “Triage”?' })).not.toBeInTheDocument()
  await expect.element(page.getByRole('button', { name: 'Delete Triage' })).toHaveFocus()
  expect(onDeleteChat).not.toHaveBeenCalled()
})

it('offers to check again beside the chats still listed when the check after a deletion fails', async () => {
  let calls = 0
  render(async () => {
    if (++calls > 1) throw new Error('The workspace couldn’t be reached.')
    return [{ id: 4, title: 'Triage' }, { id: 5, title: 'Research' }]
  })

  await userEvent.click(page.getByRole('button', { name: 'Delete Triage' }))
  await userEvent.click(page.getByRole('button', { name: 'Delete chat' }))

  await expect.element(page.getByRole('dialog')).toHaveAccessibleDescription(
    'Couldn’t check which chats use this resource: The workspace couldn’t be reached.')
  await expect.element(page.getByRole('button', { name: 'Delete Research' })).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible()
})

it('keeps the chat listed when deleting it fails, saying why in its confirmation', async () => {
  render(async () => [{ id: 4, title: 'Triage' }], undefined, vi.fn(async () => {
    throw new Error('The workspace couldn’t be reached.')
  }))

  await userEvent.click(page.getByRole('button', { name: 'Delete Triage' }))
  await userEvent.click(page.getByRole('button', { name: 'Delete chat' }))

  await expect.element(page.getByText('The workspace couldn’t be reached.')).toBeVisible()
  await userEvent.click(page.getByRole('button', { name: 'Cancel' }).last())
  await expect.element(page.getByRole('button', { name: 'Delete Triage' })).toBeVisible()
})

it('lists a chat that read from it meanwhile when the server refuses the removal', async () => {
  let chats: AffectedChat[] = []
  render(async () => chats, vi.fn<() => Promise<void>>(async () => {
    chats = [{ id: 6, title: 'New research' }]
    throw new Error('A chat still uses this resource.')
  }))

  await userEvent.click(page.getByRole('button', { name: 'Remove', exact: true }))

  await expect.element(page.getByRole('button', { name: 'Delete New research' })).toBeVisible()
  await expect.element(page.getByRole('dialog')).toHaveAccessibleDescription(
    'This chat contains data from it. Delete it first, then remove the resource.')
  await expect.element(page.getByText('A chat still uses this resource.')).not.toBeInTheDocument()
  await expect.element(page.getByRole('button', { name: 'Cancel', exact: true })).toHaveFocus()
})

it('checks again when the first check fails', async () => {
  const loadChats = vi.fn<() => Promise<AffectedChat[]>>()
    .mockRejectedValueOnce(new Error('The workspace couldn’t be reached.'))
    .mockResolvedValue([])
  render(loadChats)

  await expect.element(page.getByRole('dialog')).toHaveAccessibleDescription(
    'Couldn’t check which chats use this resource: The workspace couldn’t be reached.')
  await userEvent.click(page.getByRole('button', { name: 'Try again' }))

  await expect.element(page.getByRole('button', { name: 'Remove', exact: true })).toBeEnabled()
})
