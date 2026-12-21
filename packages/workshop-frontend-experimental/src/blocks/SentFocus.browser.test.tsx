/* eslint-disable react/react-in-jsx-scope */
// What a sent message says its sender was looking at, in Chromium: the card over it, which is a
// tooltip's doing, says the agent saw it only once the agent has read the message.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import { SentFocus } from './SentFocus'
import '@/styles.css'

const cell = { title: 'Budget', spot: { label: 'Q3 › cell B7', context: 'Net revenue: 1,204,331' } }

let container: HTMLDivElement
let root: Root
// Off the chip, below it: where the pointer comes from (see `pointAt`).
let away: HTMLDivElement

beforeEach(async () => {
  await userEvent.unhover(document.body)
  container = document.body.appendChild(document.createElement('div'))
  container.className = 'p-4'
  root = createRoot(container)
  away = document.body.appendChild(document.createElement('div'))
  away.style.height = '2rem'
})

afterEach(async () => {
  // Off the line, so that the next one is come to anew: a pointer left where it will be drawn
  // does not always go into it.
  await userEvent.unhover(container)
  root.unmount()
  container.remove()
  away.remove()
})

// Brings the pointer onto the chip from off it. Each test's chip is drawn where the last one was,
// under the pointer the last test left there, and hovering it then moves the pointer nowhere: in
// CI's Chromium no card opens for that.
const pointAt = async (chip: Element) => {
  await userEvent.hover(away)
  await userEvent.hover(chip)
}

const card = () => document.querySelector('[role="tooltip"]')?.textContent

it('is named by its spot, and its card says the whole of it and that the agent saw it', async () => {
  root.render(<SentFocus focus={cell} onOpen={() => {}} />)
  await expect.poll(() => container.querySelector('button')?.textContent).toBe('Q3 › cell B7')
  await pointAt(container.querySelector('button')!)
  await expect.poll(card).toContain('Budget › Q3 › cell B7')
  expect(card()).toContain('Net revenue: 1,204,331')
  expect(card()).toContain('Agent saw')
})

it('says only that it was in view, of a message the agent has not read yet or that is still on its way', async () => {
  root.render(<SentFocus focus={cell} unread onOpen={() => {}} />)
  await expect.poll(() => container.querySelector('button')).not.toBeNull()
  await pointAt(container.querySelector('button')!)
  await expect.poll(card).toContain('Was in view')
  expect(card()).not.toContain('Agent saw')
})
