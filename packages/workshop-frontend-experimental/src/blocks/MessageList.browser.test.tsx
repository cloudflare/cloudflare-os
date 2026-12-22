/* eslint-disable react/react-in-jsx-scope */
// The conversation's rows as they come, in Chromium: a row arrives once, and a card that was under
// the conversation and becomes a row of it changes places without leaving or arriving, which takes
// layout and the rows' own animations.

import { act, createRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { provideMotionLevel, systemMotionLevel } from '@gadgets/ui'
import { LiveRows } from './LiveRows'
import { MessageList, type MessageListHandle } from './MessageList'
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
const userRow = (id: string, sequence: number) => ({ id, sequence, content: <div data-role="user" style={{ height: 40 }}>{id}</div> })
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
  // The reply's steps show in the live output, above the card, until the reply takes them over.
  const live = (steps: boolean) => (
    <>
      {steps && <div style={{ height: 40 }} />}
      <LiveRows>
        <LiveRows.Row key="output:1" id="output:1">{card}</LiveRows.Row>
      </LiveRows>
    </>
  )
  act(() => root.render(<MessageList messages={[row('user:1', 1)]}>{live(true)}</MessageList>))
  const under = container.querySelector<HTMLElement>('[data-live-row="output:1"]')!
  expect(under.getAnimations()).toEqual([])

  // The reply's row opens from what the live output gave up, and the card moves down past it on the same clock.
  const reply = { id: 'assistant:2', sequence: 2, content: <div><div data-shown-already="" style={{ height: 40 }} /><p style={{ height: 60 }}>Done.</p></div> }
  act(() => root.render(<MessageList messages={[row('user:1', 1), reply]}>{live(false)}</MessageList>))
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

// A card under the conversation with something to open, as the card for changes to keep has.
const Opening = () => {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>Changes</button>
      {open && <div style={{ height: 120 }}>What changed</div>}
      <button type="button" onClick={() => setOpen(!open)}>Other</button>
    </div>
  )
}
const long = Array.from({ length: 30 }, (_, index) => row(`user:${index}`, index))
const scroller = () => container.querySelector<HTMLElement>('[aria-label="Conversation messages"]')!
const fromEnd = () => scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop
// The lightest scroll up, as a trackpad gives: the end is let go of, a few pixels short of it.
const nudgeUp = async () => {
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -20, bubbles: true }))
  scroller().scrollTop -= 20
  await new Promise((resolve) => setTimeout(resolve, 100))
}
const press = (name: string) => act(() => [...container.querySelectorAll('button')].find((button) => button.textContent === name)!.click())

it('takes the end up again when something is opened there from a little short of it', async () => {
  act(() => root.render(<MessageList messages={long}><Opening /></MessageList>))
  await nudgeUp()
  press('Changes')
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
})

it('leaves the view where it was let go of when what grows there was not opened', async () => {
  act(() => root.render(<MessageList messages={long}><Opening /></MessageList>))
  await nudgeUp()
  press('Other')
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(fromEnd()).toBeGreaterThan(120)
})

it('keeps the end in view when the view gets shorter under a reader at it, as when the composer grows', async () => {
  act(() => root.render(<MessageList messages={long} />))
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  container.style.height = '470px'
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(fromEnd()).toBeLessThanOrEqual(1)
})

it('leaves a reader further up where they are when the view gets shorter', async () => {
  act(() => root.render(<MessageList messages={long} />))
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }))
  scroller().scrollTop -= 300
  await new Promise((resolve) => setTimeout(resolve, 100))
  const top = scroller().scrollTop
  container.style.height = '470px'
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(Math.abs(scroller().scrollTop - top)).toBeLessThanOrEqual(1)
})

// A trace in the live output that opens to more than the view holds.
const LongTrace = () => {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>Thought</button>
      {open && <div style={{ height: 1500 }}>Reasoning</div>}
    </div>
  )
}

it('opens a long trace at the end under its summary, which stays in view', async () => {
  act(() => root.render(<MessageList messages={long}><LongTrace /></MessageList>))
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  press('Thought')
  await new Promise((resolve) => setTimeout(resolve, 700))
  const summary = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Thought')!
  expect(summary.getBoundingClientRect().top).toBeGreaterThanOrEqual(scroller().getBoundingClientRect().top)
  expect(summary.getBoundingClientRect().bottom).toBeLessThanOrEqual(scroller().getBoundingClientRect().bottom)
})

it('takes a reader at the end down with a card that joins it, as the one to keep changes does', async () => {
  act(() => root.render(<MessageList messages={long}><LiveRows>{null}</LiveRows></MessageList>))
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  // The observer that marks what joins is set up after the first paint.
  await new Promise((resolve) => setTimeout(resolve, 50))
  act(() => root.render(
    <MessageList messages={long}>
      <LiveRows>
        <LiveRows.Row key="keep">{card}</LiveRows.Row>
      </LiveRows>
    </MessageList>,
  ))
  await new Promise((resolve) => setTimeout(resolve, 700))
  expect(fromEnd()).toBeLessThanOrEqual(1)
})

it('takes a reader at the end down with a card that joins it with motion off, where it opens at once', async () => {
  provideMotionLevel({ read: () => 'off', subscribe: () => () => {} })
  try {
    act(() => root.render(<MessageList messages={long}><LiveRows>{null}</LiveRows></MessageList>))
    await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    act(() => root.render(
      <MessageList messages={long}>
        <LiveRows>
          <LiveRows.Row key="keep">{card}</LiveRows.Row>
        </LiveRows>
      </MessageList>,
    ))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(fromEnd()).toBeLessThanOrEqual(1)
  } finally {
    provideMotionLevel(systemMotionLevel)
  }
})

it('follows a card that joins no further than it opens, while the reply above it goes on growing', async () => {
  const live = (reply: number, joined: boolean) => (
    <>
      <div style={{ height: reply }}>reply</div>
      <LiveRows>{joined && <LiveRows.Row key="output">{card}</LiveRows.Row>}</LiveRows>
    </>
  )
  act(() => root.render(<MessageList messages={long}>{live(100, false)}</MessageList>))
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  await new Promise((resolve) => setTimeout(resolve, 50))
  const top = scroller().scrollTop
  act(() => root.render(<MessageList messages={long}>{live(100, true)}</MessageList>))
  await new Promise((resolve) => setTimeout(resolve, 100))
  act(() => root.render(<MessageList messages={long}>{live(600, true)}</MessageList>))
  await new Promise((resolve) => setTimeout(resolve, 600))
  // The card's 80 px and the gap above it, and none of the reply's 500.
  expect(scroller().scrollTop - top).toBeLessThanOrEqual(80 + 8 + 1)
})

// A reply as it streams in the live output, and a card that joins under it.
const streaming = (reply: number, joined: boolean) => (
  <>
    <div style={{ height: reply }}>reply</div>
    <LiveRows>{joined && <LiveRows.Row key="output">{card}</LiveRows.Row>}</LiveRows>
  </>
)

it('stops following what joined the end once the reader moves the view up, with no event but the scroll, as a scrollbar dragged', async () => {
  act(() => root.render(<MessageList messages={long}>{streaming(100, false)}</MessageList>))
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  await new Promise((resolve) => setTimeout(resolve, 50))
  // A card joins, which is followed in for a moment.
  act(() => root.render(<MessageList messages={long}>{streaming(100, true)}</MessageList>))
  await new Promise((resolve) => setTimeout(resolve, 60))
  scroller().scrollTop -= 200
  await new Promise((resolve) => setTimeout(resolve, 30))
  const top = scroller().scrollTop
  // The reply goes on streaming meanwhile.
  for (let height = 150; height <= 600; height += 50) {
    act(() => root.render(<MessageList messages={long}>{streaming(height, true)}</MessageList>))
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  expect(Math.abs(scroller().scrollTop - top)).toBeLessThanOrEqual(1)
})

it('takes a reader at the end down with a message someone else sends, and leaves one further up', async () => {
  act(() => root.render(<MessageList messages={long} />))
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  act(() => root.render(<MessageList messages={[...long, userRow('user:theirs', 30)]} />))
  await new Promise((resolve) => setTimeout(resolve, 700))
  expect(fromEnd()).toBeLessThanOrEqual(1)

  scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }))
  scroller().scrollTop -= 300
  await new Promise((resolve) => setTimeout(resolve, 100))
  const top = scroller().scrollTop
  act(() => root.render(<MessageList messages={[...long, userRow('user:theirs', 30), userRow('user:again', 31)]} />))
  await new Promise((resolve) => setTimeout(resolve, 700))
  expect(Math.abs(scroller().scrollTop - top)).toBeLessThanOrEqual(1)
})

const twoCards = (joined: boolean) => (
  <LiveRows>
    {joined && <LiveRows.Row key="output">{card}</LiveRows.Row>}
    {joined && <LiveRows.Row key="keep">{card}</LiveRows.Row>}
  </LiveRows>
)

for (const motion of ['full', 'off'] as const) {
  it(`takes a reader at the end down with two cards that join together, with motion ${motion}`, async () => {
    provideMotionLevel({ read: () => motion, subscribe: () => () => {} })
    try {
      act(() => root.render(<MessageList messages={long}>{twoCards(false)}</MessageList>))
      await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
      await new Promise((resolve) => setTimeout(resolve, 50))
      act(() => root.render(<MessageList messages={long}>{twoCards(true)}</MessageList>))
      await new Promise((resolve) => setTimeout(resolve, 700))
      expect(fromEnd()).toBeLessThanOrEqual(1)
    } finally {
      provideMotionLevel(systemMotionLevel)
    }
  })
}

for (const motion of ['full', 'off'] as const) {
  it(`takes a reader at the end down with a reply and its card that land together, with motion ${motion}`, async () => {
    provideMotionLevel({ read: () => motion, subscribe: () => () => {} })
    try {
      const output = (joined: boolean) => <LiveRows>{joined && <LiveRows.Row key="output">{card}</LiveRows.Row>}</LiveRows>
      act(() => root.render(<MessageList messages={long}>{output(false)}</MessageList>))
      await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
      await new Promise((resolve) => setTimeout(resolve, 50))
      act(() => root.render(<MessageList messages={[...long, row('assistant:30', 30)]}>{output(true)}</MessageList>))
      await new Promise((resolve) => setTimeout(resolve, 700))
      expect(fromEnd()).toBeLessThanOrEqual(1)
    } finally {
      provideMotionLevel(systemMotionLevel)
    }
  })
}

it('keeps a reader at the end there as a reply takes over from the live output and brings its actions', async () => {
  // The reply as it was written in the live output, and then as a row of the conversation, with its actions under it.
  act(() => root.render(<MessageList messages={long}><div style={{ height: 200 }}>reply</div></MessageList>))
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  const reply = { id: 'assistant:30', sequence: 30, content: <div><div data-shown-already="" style={{ height: 200 }}>reply</div><div style={{ height: 34 }}>Copy</div></div> }
  act(() => root.render(<MessageList messages={[...long, reply]}>{null}</MessageList>))
  await new Promise((resolve) => setTimeout(resolve, 700))
  expect(fromEnd()).toBeLessThanOrEqual(1)
})

it('keeps a card under the reply clear of it as the reply takes over while another card joins', async () => {
  const live = (draft: boolean, second: boolean) => (
    <>
      {/* Always there, as the turn is: the reply's draft goes from it. */}
      <div data-live-turn="">{draft && <div style={{ height: 200 }}>reply</div>}</div>
      <LiveRows>
        <LiveRows.Row key="output:1" id="output:1">{card}</LiveRows.Row>
      </LiveRows>
      {/* Laid out at its full height before the list has it open, as an output card is. */}
      {second && <div style={{ height: 80 }}>Second card</div>}
    </>
  )
  act(() => root.render(<MessageList messages={[row('user:1', 1)]}>{live(true, false)}</MessageList>))
  await new Promise((resolve) => setTimeout(resolve, 50))
  const reply = { id: 'assistant:2', sequence: 2, content: <div><div data-shown-already="" style={{ height: 200 }}>reply</div><div style={{ height: 34 }}>Copy</div></div> }
  act(() => root.render(<MessageList messages={[row('user:1', 1), reply]}>{live(false, true)}</MessageList>))
  const first = container.querySelector<HTMLElement>('[data-live-row="output:1"]')!
  let worst = 0
  for (let frame = 0; frame < 30; frame++) {
    // The reply's words, which show past its row while that is still opening.
    const words = anchor('assistant:2').querySelector('[data-shown-already]')!
    worst = Math.max(worst, words.getBoundingClientRect().bottom - first.getBoundingClientRect().top)
    await new Promise((resolve) => requestAnimationFrame(resolve))
  }
  expect(worst).toBeLessThanOrEqual(1)
})

it('pins a message sent while a card is still coming in', async () => {
  const list = createRef<MessageListHandle>()
  act(() => root.render(<MessageList ref={list} messages={long}>{twoCards(false)}</MessageList>))
  await vi.waitFor(() => expect(fromEnd()).toBeLessThanOrEqual(1))
  await new Promise((resolve) => setTimeout(resolve, 50))
  act(() => root.render(<MessageList ref={list} messages={long}>{twoCards(true)}</MessageList>))
  await new Promise((resolve) => setTimeout(resolve, 100))
  const sent = [...long, userRow('user:sent', 30)]
  list.current!.scrollToLatest()
  act(() => root.render(<MessageList ref={list} messages={sent}>{twoCards(true)}</MessageList>))
  await vi.waitFor(() => {
    const top = anchor('user:sent').getBoundingClientRect().top - scroller().getBoundingClientRect().top
    expect(Math.abs(top - 12)).toBeLessThanOrEqual(2)
  })
})

it('scrolls a newly sent user message to the top and does not auto-follow streaming growth', async () => {
  const list = createRef<MessageListHandle>()
  act(() => root.render(<MessageList ref={list} messages={long}><div style={{ height: 40 }}>idle</div></MessageList>))
  const sent = [...long, userRow('user:sent', 30)]
  list.current!.scrollToLatest()
  act(() => root.render(<MessageList ref={list} messages={sent}><div style={{ height: 40 }}>working</div></MessageList>))
  await vi.waitFor(() => {
    const top = anchor('user:sent').getBoundingClientRect().top - scroller().getBoundingClientRect().top
    expect(Math.abs(top - 12)).toBeLessThanOrEqual(2)
  })
  // Let the smooth scroll finish before checking that subsequent streaming growth does not move it.
  await new Promise((resolve) => setTimeout(resolve, 250))
  const pinnedScrollTop = scroller().scrollTop
  // Response streams taller than the viewport: viewport stays still (no scroll follow).
  act(() => root.render(<MessageList messages={sent}><div style={{ height: 900 }}>long reply</div></MessageList>))
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(Math.abs(scroller().scrollTop - pinnedScrollTop)).toBeLessThanOrEqual(1)
  expect(fromEnd()).toBeGreaterThan(200)
})
