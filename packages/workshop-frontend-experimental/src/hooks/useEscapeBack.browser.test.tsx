/* eslint-disable react/react-in-jsx-scope */
// Escape on a page that is a step in from another: back, unless something else has Escape first.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useEscapeBack } from './useEscapeBack'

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

const Page = ({ onBack }: { onBack?: () => void }) => {
  useEscapeBack(onBack)
  return (
    <>
      <button type="button">Back to chat</button>
      <input aria-label="Chat title" />
    </>
  )
}

const press = (target: EventTarget, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init }))

it('goes back on Escape, from the page or from a button on it', () => {
  const onBack = vi.fn<() => void>()
  act(() => root.render(<Page onBack={onBack} />))
  press(document.body)
  press(container.querySelector('button')!)
  expect(onBack).toHaveBeenCalledTimes(2)
})

it('leaves Escape to a field being written in, to whatever is open over the page, and to whoever took it', () => {
  const onBack = vi.fn<() => void>()
  act(() => root.render(<Page onBack={onBack} />))
  press(container.querySelector('input')!)
  const menu = document.body.appendChild(Object.assign(document.createElement('div'), { role: 'menu' }))
  press(document.body)
  menu.remove()
  const taken = (event: Event) => event.preventDefault()
  container.addEventListener('keydown', taken)
  press(container.querySelector('button')!)
  container.removeEventListener('keydown', taken)
  // Nor is another key it, or Escape with one held.
  press(document.body, { key: 'Backspace' })
  press(document.body, { shiftKey: true })
  expect(onBack).not.toHaveBeenCalled()
  press(document.body)
  expect(onBack).toHaveBeenCalledTimes(1)
})

it('does nothing where there is nowhere to go back to, and stops once the page is gone', () => {
  const onBack = vi.fn<() => void>()
  act(() => root.render(<Page />))
  press(document.body)
  act(() => root.render(<Page onBack={onBack} />))
  act(() => root.render(<></>))
  press(document.body)
  expect(onBack).not.toHaveBeenCalled()
})

it('goes back once for a key held down, which says itself again', () => {
  const onBack = vi.fn<() => void>()
  act(() => root.render(<Page onBack={onBack} />))
  press(document.body)
  press(document.body, { repeat: true })
  press(document.body, { repeat: true })
  expect(onBack).toHaveBeenCalledOnce()
})
