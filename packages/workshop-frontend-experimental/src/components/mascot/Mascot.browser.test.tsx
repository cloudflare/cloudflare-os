/* eslint-disable react/react-in-jsx-scope */
// The mascot coming in, in Chromium: it is drawn by its own motion, frame by frame, which takes
// layout and animation frames.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Mascot } from './Mascot'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

/** How wide its body is drawn right now: nothing while it is gone, about its frame's width once there. */
const drawn = () => {
  const lobes = [...container.querySelectorAll('g > [data-part="lobe"]')].map((lobe) => lobe.getBoundingClientRect()).filter(({ width }) => width > 0)
  return lobes.length ? Math.max(...lobes.map(({ right }) => right)) - Math.min(...lobes.map(({ left }) => left)) : 0
}
const grown = () => vi.waitFor(() => expect(drawn()).toBeGreaterThan(40), { timeout: 3000 })

it('grows in from nothing where it starts', async () => {
  act(() => root.render(<Mascot key="first" emotion="thinking" className="w-16" />))
  expect(drawn()).toBeLessThan(10)
  await grown()

  // Another in its place is another mascot, from nothing again.
  act(() => root.render(<Mascot key="second" emotion="thinking" className="w-16" />))
  expect(drawn()).toBeLessThan(10)
})

it('goes on from where the one before it was, when it stands for the same thing', async () => {
  act(() => root.render(<Mascot key="first" emotion="thinking" continues="assistant" className="w-16" />))
  await grown()

  act(() => root.render(<Mascot key="second" emotion="thinking" continues="assistant" className="w-16" />))
  expect(drawn()).toBeGreaterThan(40)

  // One that is not there has nothing to go on with: it does not shrink away from where the last one was.
  act(() => root.render(<Mascot key="third" emotion="thinking" continues="assistant" shown={false} className="w-16" />))
  expect(drawn()).toBeLessThan(10)
})

it('goes on drawing when it is told at once that it left the screen and came back', async () => {
  // What it is told is handed over by hand here, as the browser does when the two happen within a moment.
  const Real = window.IntersectionObserver
  let tell: ((entries: IntersectionObserverEntry[]) => void) | undefined
  window.IntersectionObserver = class extends Real {
    constructor(callback: IntersectionObserverCallback) {
      super(() => {})
      tell = (entries) => callback(entries, this)
    }
  }
  try {
    act(() => root.render(<Mascot emotion="thinking" className="w-16" />))
    tell!([{ isIntersecting: false }, { isIntersecting: true }] as IntersectionObserverEntry[])
    await vi.waitFor(() => expect(drawn()).toBeGreaterThan(40), { timeout: 3000 })
  } finally {
    window.IntersectionObserver = Real
  }
})
