/* eslint-disable react/react-in-jsx-scope */
// A gadget's connection in Chromium: pointing at either of its buttons says what it does.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { BindingRow } from './BindingRow'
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

it('says what taking a connection away does when its button is pointed at, as editing it does', async () => {
  act(() => root.render(
    <ul>
      <BindingRow title="Team calendar" name="CALENDAR" service={{ name: 'Google' }} onEdit={() => {}} onRemove={() => {}} />
    </ul>,
  ))

  await userEvent.hover(page.getByRole('button', { name: 'Edit connection Team calendar' }))
  await expect.element(page.getByRole('tooltip')).toHaveTextContent('Edit connection')

  await userEvent.hover(page.getByRole('button', { name: 'Disconnect Team calendar' }))
  await expect.element(page.getByRole('tooltip').filter({ hasText: 'Disconnect' })).toBeVisible()
})
