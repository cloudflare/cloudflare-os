/* eslint-disable react/react-in-jsx-scope */
// Removing a protected resource in Chromium: it is removed only once no chat has read from it, and
// otherwise the chats that have are listed to be opened and deleted first, never deleted for the user.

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

const render = (chats: () => Promise<readonly AffectedChat[]>, onConfirm = vi.fn<() => Promise<void>>(async () => {})) => {
  const onOpenChat = vi.fn<(chat: AffectedChat) => void>()
  act(() => root.render(
    <RemoveResourceDialog open onOpenChange={() => {}} title="cloudflare/cloudflare-os" loadChats={chats} onConfirm={onConfirm} onOpenChat={onOpenChat} />,
  ))
  return { onConfirm, onOpenChat }
}

it('removes the resource once no chat has read from it', async () => {
  const { onConfirm } = render(async () => [])

  await userEvent.click(page.getByRole('button', { name: 'Remove', exact: true }))

  expect(onConfirm).toHaveBeenCalledOnce()
})

it('lists the chats that read from it to be opened and deleted first, offering no removal', async () => {
  const { onConfirm, onOpenChat } = render(async () => [
    { id: 4, title: 'Adding Cloudflare-OS GitHub Repository' },
    { id: 5, title: '' },
  ])

  await expect.element(page.getByRole('heading', { name: 'Can’t remove cloudflare/cloudflare-os yet' })).toBeVisible()
  await expect.element(page.getByRole('dialog')).toHaveAccessibleDescription(
    'These 2 chats contain data from it. Delete the chats first, then come back here to remove the resource.')
  await expect.element(page.getByRole('button', { name: 'Remove', exact: true })).not.toBeInTheDocument()
  await expect.element(page.getByRole('button', { name: 'Open Untitled chat' })).toBeVisible()
  await userEvent.click(page.getByRole('button', { name: 'Open Adding Cloudflare-OS GitHub Repository' }))

  expect(onOpenChat).toHaveBeenCalledWith({ id: 4, title: 'Adding Cloudflare-OS GitHub Repository' })
  expect(onConfirm).not.toHaveBeenCalled()
})

it('lists a chat that read from it meanwhile when the server refuses the removal', async () => {
  let chats: AffectedChat[] = []
  render(async () => chats, vi.fn<() => Promise<void>>(async () => {
    chats = [{ id: 6, title: 'New research' }]
    throw new Error('A chat still uses this resource.')
  }))

  await userEvent.click(page.getByRole('button', { name: 'Remove', exact: true }))

  await expect.element(page.getByRole('button', { name: 'Open New research' })).toBeVisible()
  await expect.element(page.getByRole('dialog')).toHaveAccessibleDescription(
    'This chat contains data from it. Delete the chat first, then come back here to remove the resource.')
  await expect.element(page.getByText('A chat still uses this resource.')).not.toBeInTheDocument()
  await expect.element(page.getByRole('button', { name: 'OK', exact: true })).toHaveFocus()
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
