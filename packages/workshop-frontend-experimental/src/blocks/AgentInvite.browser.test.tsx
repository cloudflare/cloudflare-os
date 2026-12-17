/* eslint-disable react/react-in-jsx-scope */
// Where a gadget's agents would be in its header, for one with none, in Chromium: the outlined
// cloud is a real menu button, and its one item asks.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { AgentInvite } from './AgentInvite'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  await page.viewport(1024, 720)
  container = document.body.appendChild(document.createElement('div'))
  container.className = 'flex justify-end p-4'
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

it('is a button named for what it offers, whose menu says what an agent is and asks for one', async () => {
  const onAsk = vi.fn<() => void>()
  root.render(<AgentInvite onAsk={onAsk} />)
  const trigger = page.getByRole('button', { name: 'Add an agent' })
  await expect.element(trigger).toBeVisible()
  await userEvent.click(trigger)
  const item = page.getByRole('menuitem', { name: /Add an agent/ })
  await expect.element(item).toBeVisible()
  expect(item.element().textContent).toContain('Works on this while you’re away')
  await userEvent.click(item)
  expect(onAsk).toHaveBeenCalledOnce()
  await expect.element(item).not.toBeInTheDocument()
})
