/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@/styles.css'
import { LibraryRail, type LibraryRailItem } from './LibraryRail'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const itemsOf = (...keys: string[]): LibraryRailItem[] => keys.map((key) => ({ key, title: `App ${key}` }))

const mount = (items: LibraryRailItem[]) => {
  host = document.createElement('div')
  host.style.cssText = 'position: relative; width: 64px; height: 320px;'
  document.body.appendChild(host)
  root = createRoot(host)
  const render = (next: LibraryRailItem[]) => root!.render(<LibraryRail items={next} onSelect={() => {}} />)
  render(items)
  return { container: host, render }
}

describe('LibraryRail', () => {
  it('keeps a tabbable stop when the previously focused item is removed', async () => {
    const { container, render } = mount(itemsOf('a', 'b', 'c'))
    const buttons = await vi.waitFor(() => {
      const found = [...container.querySelectorAll<HTMLButtonElement>('[data-rail-item]')]
      expect(found).toHaveLength(3)
      return found
    })
    buttons[2]!.focus()
    await vi.waitFor(() => expect(buttons[2]!.tabIndex).toBe(0))
    expect(buttons[0]!.tabIndex).toBe(-1)

    // Removing the focused last item falls back to a surviving item rather than leaving all -1.
    render(itemsOf('a', 'b'))
    await vi.waitFor(() => {
      const remaining = [...container.querySelectorAll<HTMLButtonElement>('[data-rail-item]')]
      expect(remaining).toHaveLength(2)
      expect(remaining.some((button) => button.tabIndex === 0)).toBe(true)
    })
  })
})
