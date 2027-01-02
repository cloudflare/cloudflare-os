/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import '@/styles.css'
import { SplitLayout } from './SplitLayout'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const INSET = 8
const ITEMS = [
  { key: 'a', title: 'Q3 review doc' },
  { key: 'b', title: 'Tip jar' },
  { key: 'c', title: 'Budget sheet' },
]

/** The layout with nothing beside the page, in a frame that leaves it `INSET` of room at its far edge. */
const mount = (onSelect: (key: string) => void) => {
  host = document.createElement('div')
  host.style.cssText = `position: fixed; inset: 0; display: flex; padding: ${INSET}px`
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(<SplitLayout asideChoices={{ items: ITEMS, onSelect }} edgeInset={INSET}>The page</SplitLayout>)
  return host
}

const pageEdge = (container: HTMLElement) => container.querySelector('main')!.getBoundingClientRect().right
const rail = (container: HTMLElement) => container.querySelector<HTMLElement>('nav[aria-label="Library"]')!
// Out, what it offers takes the pointer, and the page has moved off its icons.
const isOut = (container: HTMLElement) => getComputedStyle(rail(container).querySelector('[data-rail-item]')!).pointerEvents === 'auto'
const iconShown = (container: HTMLElement) => getComputedStyle(rail(container).querySelector('[data-rail-item] > :last-child')!).clipPath === 'none'
const pillWidth = (name: string) => document.querySelector(`[data-rail-item][aria-label="${name}"]`)!.getBoundingClientRect().width
const pointerAt = (x: number, y: number) => window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, pointerType: 'mouse' }))

describe('SplitLayout, with the aside put away', () => {
  it('brings what can be shown out along the far edge for a pointer past the page, magnified and named towards it, and shows the one clicked', async () => {
    await page.viewport(900, 600)
    const onSelect = vi.fn<(key: string) => void>()
    const container = mount(onSelect)
    await vi.waitFor(() => expect(container.querySelector('main')).not.toBeNull())
    const edge = pageEdge(container)
    expect(container.querySelectorAll('nav [data-rail-item]')).toHaveLength(ITEMS.length)

    // Not for one further in, where the page's own things are.
    pointerAt(edge - 60, 300)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(isOut(container)).toBe(false)

    // Nor for one at the end of the page, where its scrollbar is: that would move away from under it.
    pointerAt(edge - 10, 300)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(isOut(container)).toBe(false)
    expect(pageEdge(container)).toBe(edge)

    expect(iconShown(container)).toBe(false)
    pointerAt(edge + 2, 300)
    await vi.waitFor(() => expect(isOut(container)).toBe(true))
    await vi.waitFor(() => expect(iconShown(container)).toBe(true))
    // In room the page makes for it.
    await vi.waitFor(() => expect(pageEdge(container)).toBeLessThan(edge - 30))
    // The middle one is at the middle of the rail, and is named.
    await vi.waitFor(() => expect(pillWidth('Tip jar')).toBeGreaterThan(60))
    // Above the first, the last is its icon alone again.
    pointerAt(edge - 10, 220)
    await vi.waitFor(() => expect(pillWidth('Budget sheet')).toBeLessThan(40))
    expect(pillWidth('Q3 review doc')).toBeGreaterThan(60)

    // Still out over the end of the page that moved in, so that what is there is reached.
    pointerAt(pageEdge(container) - 10, 300)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(isOut(container)).toBe(true)

    await userEvent.click(page.getByRole('button', { name: 'Budget sheet' }))
    expect(onSelect).toHaveBeenCalledWith('c')
  })

  it('leaves the page where it is for a pointer at the edge beside its header', async () => {
    await page.viewport(900, 600)
    const container = mount(() => {})
    await vi.waitFor(() => expect(container.querySelector('main')).not.toBeNull())
    const edge = pageEdge(container)

    pointerAt(edge + 4, 30)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(isOut(container)).toBe(false)
    expect(pageEdge(container)).toBe(edge)
  })

  it('comes out for the keyboard, moving along with the arrow keys', async () => {
    await page.viewport(900, 600)
    const onSelect = vi.fn<(key: string) => void>()
    const container = mount(onSelect)
    await vi.waitFor(() => expect(container.querySelector('main')).not.toBeNull())

    container.querySelector<HTMLElement>('nav [data-rail-item]')!.focus()
    await vi.waitFor(() => expect(isOut(container)).toBe(true))
    await vi.waitFor(() => expect(pillWidth('Q3 review doc')).toBeGreaterThan(60))
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith('b')
  })
})

describe('SplitLayout, with something beside the page', () => {
  const frame = () => {
    host = document.createElement('div')
    host.style.cssText = 'position: fixed; inset: 0; display: flex'
    document.body.appendChild(host)
    root = createRoot(host)
    return host
  }
  const shown = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-beside]')!

  it('arrives with it shown, as on a reload, laid out to its card', async () => {
    await page.viewport(1200, 600)
    const container = frame()
    root!.render(<SplitLayout aside={<div data-beside>Beside</div>}>The page</SplitLayout>)
    await vi.waitFor(() => expect(container.querySelector('[data-beside]')).not.toBeNull())
    expect(shown(container).parentElement!.style.width).not.toMatch(/px/)
  })

  it.each([
    ['its share', 1200, undefined],
    ['a share it was left at in a wider window, kept to its limits in this one', 1000, 0.8],
  ])('lays it out at the width it will have while it opens, and lets it follow its card once open: %s', async (_, viewport, initialAsideShare) => {
    await page.viewport(viewport, 600)
    const container = frame()
    root!.render(<SplitLayout initialAsideShare={initialAsideShare}>The page</SplitLayout>)
    await vi.waitFor(() => expect(container.querySelector('main')).not.toBeNull())
    // Each width it is given, however soon it opens.
    const widths: string[] = []
    const watching = new MutationObserver(() => {
      const content = container.querySelector('[data-beside]')?.parentElement
      if (content) widths.push(content.style.width)
    })
    watching.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] })
    root!.render(<SplitLayout initialAsideShare={initialAsideShare} aside={<div data-beside>Beside</div>}>The page</SplitLayout>)
    // However slowly it opens, with others running.
    await vi.waitFor(() => expect(widths.at(-1)).not.toMatch(/px/), { timeout: 5000 })
    watching.disconnect()
    const opening = widths.find((width) => width.endsWith('px'))
    expect(opening).toBeDefined()
    // Its width all along was the one it came to.
    expect(Math.abs(parseFloat(opening!) - shown(container).parentElement!.getBoundingClientRect().width)).toBeLessThan(2)
  })
})
