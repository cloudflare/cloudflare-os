/* eslint-disable react/react-in-jsx-scope */
// What a draft's focus sends of the spot in view, in Chromium: opened from the keyboard, and all
// of it there to read, scrolled rather than cut short.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { ComposerFocusContext } from './ComposerFocusContext'
import '@/styles.css'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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

const LONG = Array.from({ length: 60 }, (_, line) => `Row ${line + 1}: 1,234`).join('\n')

it('opens from the keyboard to all of what is sent, which scrolls', async () => {
  await act(async () => root.render(<ComposerFocusContext focus={{ offer: 1, gadgetId: 7, title: 'Budget', spot: { anchor: 'q3/b7', label: 'Q3 › cell B7', context: LONG } }} />))
  const toggle = page.getByRole('button', { name: 'What the agent is told is in view' })
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(container.textContent).not.toContain('Row 60')

  // A real Tab stop, opened with Enter: no pointer is needed to read it.
  await userEvent.tab()
  await userEvent.keyboard('{Enter}')
  const region = page.getByRole('region', { name: 'In view: Budget › Q3 › cell B7' })
  await expect.element(region).toBeVisible()
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'true')
  const shown = region.element()
  expect(shown.textContent).toBe(LONG)
  expect(shown.scrollHeight).toBeGreaterThan(shown.clientHeight)
})

it('says nothing of a focus with nothing at its spot, or with no spot', async () => {
  await act(async () => root.render(<ComposerFocusContext focus={{ offer: 1, gadgetId: 7, title: 'Budget' }} />))
  expect(container.textContent).toBe('')
  await act(async () => root.render(<ComposerFocusContext focus={{ offer: 2, gadgetId: 7, title: 'Budget', spot: { anchor: 'q3', label: 'Q3', context: '  ' } }} />))
  expect(container.textContent).toBe('')
})
