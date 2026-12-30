// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSharedHero } from './useSharedHero'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  host = undefined
  root = undefined
  vi.useRealTimers()
})

const mockBox = (left: number, top: number, width = 120, height = 40): DOMRect =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

describe('useSharedHero', () => {
  it('hands off within the 200ms window and expires departed heroes afterwards', async () => {
    vi.useFakeTimers()
    const states: boolean[] = []

    function Hero({ name, box }: { name: string; box: DOMRect }) {
      const { ref, carried } = useSharedHero<HTMLDivElement>(name)
      states.push(carried)
      return (
        <div
          ref={(el) => {
            if (el) el.getBoundingClientRect = () => box
            ref.current = el
          }}
        />
      )
    }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)

    // First mount has no predecessor.
    await act(async () => {
      root!.render(<Hero name="workspace-hero:a" box={mockBox(10, 20)} />)
    })
    expect(states.at(-1)).toBe(false)

    // Unmount saves geometry; mounting within 200ms carries over.
    await act(async () => {
      root!.render(null)
    })
    vi.advanceTimersByTime(100)
    await act(async () => {
      root!.render(<Hero name="workspace-hero:a" box={mockBox(10, 120)} />)
    })
    expect(states.at(-1)).toBe(true)

    // Unmount again and let the 200ms handoff window expire; the saved snapshot is evicted.
    await act(async () => {
      root!.render(null)
    })
    vi.advanceTimersByTime(250)
    await act(async () => {
      root!.render(<Hero name="workspace-hero:a" box={mockBox(10, 20)} />)
    })
    expect(states.at(-1)).toBe(false)
  })
})
