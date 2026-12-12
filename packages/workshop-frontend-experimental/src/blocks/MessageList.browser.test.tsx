/* eslint-disable react/react-in-jsx-scope */
// The conversation's rows as they come, in Chromium: a row arrives once, and a card that was under
// the conversation and becomes a row of it changes places without leaving or arriving, which takes
// layout and the rows' own animations.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveRows } from './LiveRows'
import { MessageList } from './MessageList'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.body.appendChild(document.createElement('div'))
  container.style.height = '600px'
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const row = (id: string, sequence: number) => ({ id, sequence, content: <p style={{ height: 40 }}>{id}</p> })
const card = <div style={{ height: 80 }}>Create issue</div>
const anchor = (id: string) => container.querySelector<HTMLElement>(`[data-message-anchor="${id}"]`)!

it('lets a new row arrive', () => {
  act(() => root.render(<MessageList messages={[row('user:1', 1)]} />))
  expect(anchor('user:1').hasAttribute('data-arriving')).toBe(false)

  act(() => root.render(<MessageList messages={[row('user:1', 1), row('assistant:2', 2)]} />))
  expect(anchor('assistant:2').hasAttribute('data-arriving')).toBe(true)
})

it('has a card under the conversation change places with its row in it, at once', () => {
  act(() => root.render(
    <MessageList messages={[row('user:1', 1)]}>
      <LiveRows>
        <LiveRows.Row key="action:2" id="action:2">{card}</LiveRows.Row>
      </LiveRows>
    </MessageList>,
  ))
  const waiting = container.querySelector<HTMLElement>('[data-live-row="action:2"]')!
  const top = waiting.getBoundingClientRect().top

  // Decided, and the turn went on: it is a row of the conversation now.
  act(() => root.render(
    <MessageList messages={[row('user:1', 1), { id: 'action:2', sequence: 2, content: card }]}>
      <LiveRows>{null}</LiveRows>
    </MessageList>,
  ))
  const settled = anchor('action:2')
  expect(settled.hasAttribute('data-arriving')).toBe(false)
  expect(settled.getAnimations()).toEqual([])
  expect(settled.getBoundingClientRect().top).toBe(top)
  // Its row under the conversation is still leaving, as far as the list knows, but takes no room.
  expect(waiting.isConnected && waiting.hidden).toBe(true)
  expect(waiting.getBoundingClientRect().height).toBe(0)
})

it('slides a card under the conversation down past the steps a reply brings with it', () => {
  const live = (
    <LiveRows>
      <LiveRows.Row key="output:1" id="output:1">{card}</LiveRows.Row>
    </LiveRows>
  )
  act(() => root.render(<MessageList messages={[row('user:1', 1)]}>{live}</MessageList>))
  const under = container.querySelector<HTMLElement>('[data-live-row="output:1"]')!
  expect(under.getAnimations()).toEqual([])

  // The reply's steps were showing below the card until now, so the reply's row opens from their height.
  const reply = { id: 'assistant:2', sequence: 2, content: <div><div data-shown-already="" style={{ height: 40 }} /><p style={{ height: 60 }}>Done.</p></div> }
  act(() => root.render(<MessageList messages={[row('user:1', 1), reply]}>{live}</MessageList>))
  const slides = under.getAnimations().flatMap((animation) => (animation.effect as KeyframeEffect).getKeyframes()).map(({ transform }) => transform)
  expect(slides).toEqual(['translateY(-40px)', 'none'])
})

it('opens a row that joins the live output from nothing to its height, and not all at once', async () => {
  act(() => root.render(<MessageList messages={[row('user:1', 1)]}><LiveRows>{null}</LiveRows></MessageList>))
  // The observer that marks what joins is set up after the first paint.
  await new Promise((resolve) => setTimeout(resolve, 50))

  act(() => root.render(
    <MessageList messages={[row('user:1', 1)]}>
      <LiveRows>
        <LiveRows.Row key="keep">{card}</LiveRows.Row>
      </LiveRows>
    </MessageList>,
  ))
  const joined = await vi.waitFor(() => {
    const found = container.querySelector<HTMLElement>('[data-live-row][data-arriving]')
    expect(found).not.toBeNull()
    return found!
  })
  // The list opens it to the height it was laid out at: a row that had opened itself too would be
  // measured shut, and held there.
  const heights = joined.getAnimations().flatMap((animation) => (animation.effect as KeyframeEffect).getKeyframes()).map(({ height }) => height)
  expect(heights).toEqual(['0px', '80px'])
})
