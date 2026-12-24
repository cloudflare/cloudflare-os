/* eslint-disable react/react-in-jsx-scope */
// A group of the Automations list in Chromium: its heading folds it away and opens it again.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { AutomationGroup } from './AutomationGroup'
import type { AutomationRowProps } from './AutomationRow'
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

const row = (title: string): { key: string; row: AutomationRowProps } => ({
  key: title,
  row: { title, enabled: true, gadget: { title: 'Reminders', onOpen: () => {} } },
})

it('folds a group away under its heading, which still says how many it has', async () => {
  act(() => root.render(<AutomationGroup label="Build week" rows={[row('Monday kickoff'), row('Friday wrap-up')]} />))

  const heading = page.getByRole('button', { name: /^Build week.*2 automations$/ })
  await expect.element(heading).toHaveAttribute('aria-expanded', 'true')
  await expect.element(page.getByText('Monday kickoff')).toBeVisible()

  await userEvent.click(heading)
  await expect.element(heading).toHaveAttribute('aria-expanded', 'false')
  expect(page.getByText('Monday kickoff').query()).toBeNull()
  expect(page.getByText('Friday wrap-up').query()).toBeNull()

  await userEvent.click(heading)
  await expect.element(page.getByText('Friday wrap-up')).toBeVisible()
})
