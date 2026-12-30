/* eslint-disable react/react-in-jsx-scope */
// What led to a reply, above it, in Chromium: whose height changes keep the reader's place, which is
// layout and resizing that jsdom has none of.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MessageBubble } from './MessageBubble'
import { MessageScrollContext, type MessageScroll } from './messageScroll'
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

const frames = () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  return promise
}

// A bubble's speaker, not an ARIA role.
const ASSISTANT = 'assistant'

const render = (scroll: MessageScroll, { open, step }: { open: boolean; step: number }) => {
  root.render(
    <MessageScrollContext value={scroll}>
      <MessageBubble role={ASSISTANT} trace={{ open, content: <div style={{ height: step }} /> }}>Answer</MessageBubble>
    </MessageScrollContext>,
  )
}

it('keeps the place as the trace opens and closes, but not as a step in an open trace does', async () => {
  const keepPlace = vi.fn<MessageScroll['keepPlace']>()
  const scroll = { keepPlace }
  render(scroll, { open: true, step: 40 })
  await frames()
  keepPlace.mockClear()

  // A long result opened in a step of the open trace: the step stays where it was, and the message
  // list's reading anchor sees to the rest.
  render(scroll, { open: true, step: 440 })
  await frames()
  await frames()
  expect(keepPlace).not.toHaveBeenCalled()

  // The trace itself put away: what is below it rises, and the view goes with it.
  render(scroll, { open: false, step: 440 })
  await expect.poll(() => keepPlace.mock.calls.reduce((total, [change]) => total + change, 0)).toBeLessThan(-400)
})

// A person's own message: what a click or a tap on its bubble does.
const USER = 'user'

const press = async (pointerType: string, clicks = 1) => {
  const bubble = container.querySelector('.message-bubble-text')!
  for (let detail = 1; detail <= clicks; detail++) {
    bubble.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType }))
    bubble.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
  }
  await frames()
}

it('leaves the details alone when a mouse clicks the bubble, as the first of a double-click choosing a word', async () => {
  const onToggle = vi.fn<() => void>()
  root.render(<MessageBubble role={USER} copyText="Hello there" details={{ open: false, onToggle, summary: 'Sent just now' }}>Hello there</MessageBubble>)
  await frames()
  await press('mouse', 2)
  expect(onToggle).not.toHaveBeenCalled()
})

it('shows the details when the bubble is tapped on a touch screen', async () => {
  const onToggle = vi.fn<() => void>()
  root.render(<MessageBubble role={USER} copyText="Hello there" details={{ open: false, onToggle, summary: 'Sent just now' }}>Hello there</MessageBubble>)
  await frames()
  await press('touch')
  expect(onToggle).toHaveBeenCalledOnce()
})
