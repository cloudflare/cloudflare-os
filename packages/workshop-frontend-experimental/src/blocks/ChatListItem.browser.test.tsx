/* eslint-disable react/react-in-jsx-scope */
// A chat's row in Chromium: the way to delete it is at its end beside the star, for whoever may.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { ChatListItem } from './ChatListItem'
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

it('asks to delete the chat from its row without opening or starring it', async () => {
  const onSelect = vi.fn<() => void>()
  const onToggle = vi.fn<() => void>()
  const onDelete = vi.fn<() => void>()
  act(() => root.render(
    <ChatListItem title="Paris slideshow" detail={{ words: 'Done.' }} favorite={{ on: false, onToggle }} onDelete={onDelete} onSelect={onSelect} />,
  ))

  // Out of sight until the row is pointed at, as the star is.
  await userEvent.hover(page.getByRole('button', { name: /^Paris slideshow/ }))
  const button = page.getByRole('button', { name: 'Delete Paris slideshow' })
  await expect.element(button).toBeVisible()
  await userEvent.click(button)

  expect(onDelete).toHaveBeenCalledTimes(1)
  expect(onSelect).not.toHaveBeenCalled()
  expect(onToggle).not.toHaveBeenCalled()
})

it('has no way to delete a chat for whoever may not', async () => {
  act(() => root.render(
    <ChatListItem title="Paris slideshow" favorite={{ on: true, onToggle: () => {} }} onSelect={() => {}} />,
  ))

  await expect.element(page.getByRole('button', { name: 'Unstar Paris slideshow' })).toBeVisible()
  expect(page.getByRole('button', { name: 'Delete Paris slideshow' }).query()).toBeNull()
})
