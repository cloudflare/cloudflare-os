/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import '@/styles.css'
import type { SidebarChat } from './SidebarChatItem'
import { WorkspaceNav, type SidebarPin } from './WorkspaceNav'

let host: HTMLDivElement | undefined
let root: Root | undefined
let outside: HTMLElement | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  outside?.remove()
  outside = undefined
  host = undefined
  root = undefined
})

// Nine are three lines of tiles, taller than half the nav, and two once compact, which are not.
const pinsOf = (count: number): SidebarPin[] => Array.from({ length: count }, (_, index) => ({ kind: 'app', app: { id: `app:${index}`, title: `Gadget ${index}` } }))
const CHATS: SidebarChat[] = Array.from({ length: 14 }, (_, index) => ({
  id: `notes:${index}`,
  workspaceId: 'notes',
  title: `Chat ${index}`,
  workspaceTitle: 'Notes',
  workspaceLabel: 'NO',
}))

/** Gives a row's link the focus as the keyboard would, without scrolling to it, as search gives it back. */
const focus = (row: HTMLElement) => {
  const link = row.matches('a, button') ? row : row.querySelector<HTMLElement>('a, button')!
  link.focus({ preventScroll: true, focusVisible: true } as FocusOptions)
  return link
}

const mount = (compact = false, pins = 9, height = 400) => {
  const container = document.createElement('div')
  host = container
  // As wide as the sidebar's list at the width it starts with, and as a column, which the nav fills.
  container.style.cssText = `display: flex; flex-direction: column; width: 256px; height: ${height}px;`
  document.body.appendChild(container)
  root = createRoot(container)
  const render = (compactPins: boolean, chats = CHATS) => root!.render(
    <WorkspaceNav pinned={pinsOf(pins)} workspaces={[]} onSelectWorkspace={() => {}} chats={chats} onSelectChat={() => {}} compactPins={compactPins} />,
  )
  render(compact)
  const nav = () => container.querySelector('nav')!
  const scrolls = () => getComputedStyle(nav()).overflowY === 'auto'
  // What scrolls, and so what is seen of the list: the nav while the tiles are tall, else the list under them.
  const scroller = () => (scrolls() ? nav() : nav().lastElementChild!)
  /** How far under the top of what is seen a row is. */
  const top = (row: Element) => Math.round(row.getBoundingClientRect().top - scroller().getBoundingClientRect().top)
  const inSight = (row: Element) => top(row) >= 0 && row.getBoundingClientRect().bottom <= scroller().getBoundingClientRect().bottom + 1
  // Where the focus is while a setting is changed from search: outside what React renders into.
  const elsewhere = document.createElement('button')
  elsewhere.textContent = 'Search'
  document.body.appendChild(elsewhere)
  outside = elsewhere
  const rows = () => [...nav().querySelectorAll<HTMLElement>('[data-chat-key]')]
  return { nav, render, scrolls, top, inSight, rows, elsewhere }
}

describe('WorkspaceNav', () => {
  it('keeps the row at the top of what is seen of the list there, with its focus, as the tiles are made compact and back', async () => {
    const { nav, render, scrolls, top, inSight, rows } = mount()
    // Tall, the tiles scroll with the list: the nav scrolls.
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    nav().scrollTop = 320
    const row = rows().find((each) => top(each) >= 0)!
    const link = focus(row)
    const was = top(row)

    // Compact, they stay over the list, which scrolls by itself, from where it was.
    render(true)
    await vi.waitFor(() => {
      expect(scrolls()).toBe(false)
      expect(Math.abs(top(row) - was)).toBeLessThanOrEqual(1)
    }, { timeout: 3000 })
    expect(inSight(row)).toBe(true)
    expect(document.activeElement).toBe(link)

    render(false)
    await vi.waitFor(() => {
      expect(scrolls()).toBe(true)
      expect(Math.abs(top(row) - was)).toBeLessThanOrEqual(1)
    }, { timeout: 3000 })
    expect(inSight(row)).toBe(true)
    expect(document.activeElement).toBe(link)
  })

  it('keeps a focused row in sight as the tiles grow tall over a list that was never scrolled', async () => {
    const { render, scrolls, inSight, rows } = mount(true)
    await vi.waitFor(() => expect(rows().length).toBe(CHATS.length))
    expect(scrolls()).toBe(false)
    // The last row that is all in sight, which taller tiles would push out of it.
    const row = rows().findLast(inSight)!
    const link = focus(row)

    render(false)
    await vi.waitFor(() => expect(scrolls()).toBe(true), { timeout: 3000 })
    // Once the tiles have grown.
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(inSight(row)).toBe(true)
    expect(document.activeElement).toBe(link)
  })

  it('brings a row into sight when the focus is given back to it after the tiles were made compact', async () => {
    // Four lines of compact tiles, which stay over the list and leave it less room.
    const { nav, render, scrolls, inSight, rows, elsewhere } = mount(false, 24)
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    nav().scrollTop = nav().scrollHeight
    // The last row, at the end of what is seen, which is past the end of the room the list is left.
    const row = rows().at(-1)!
    expect(inSight(row)).toBe(true)
    focus(row)
    elsewhere.focus()
    expect(document.activeElement).toBe(elsewhere)

    render(true)
    await vi.waitFor(() => expect(scrolls()).toBe(false), { timeout: 3000 })
    // Once the tiles' area is as small as it will be.
    await new Promise((resolve) => setTimeout(resolve, 700))
    const link = focus(row)
    expect(inSight(row)).toBe(true)
    expect(document.activeElement).toBe(link)
  })

  it('brings a tile into sight when the focus is given back to it after the tiles grew tall', async () => {
    const { nav, render, scrolls, inSight, elsewhere } = mount(true)
    const tile = await vi.waitFor(() => {
      const found = nav().querySelector<HTMLElement>('[data-pin-key]')
      expect(found).not.toBeNull()
      return found!
    })
    // A list that was scrolled keeps its place, which scrolls the tiles away once they scroll with it.
    nav().lastElementChild!.scrollTop = 120
    focus(tile)
    elsewhere.focus()
    expect(document.activeElement).toBe(elsewhere)

    render(false)
    await vi.waitFor(() => expect(scrolls()).toBe(true), { timeout: 3000 })
    // Once the tiles have grown, and the list is back where it was, the tiles scrolled away.
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(inSight(tile)).toBe(false)
    focus(tile)
    expect(inSight(tile)).toBe(true)
  })

  it('keeps a row the focus was given back to in sight while the tiles grow, the list still scrolling by itself', async () => {
    // One line of compact tiles, and two of tiles with their titles: neither is tall.
    const { render, scrolls, inSight, rows, elsewhere } = mount(true, 5)
    await vi.waitFor(() => expect(rows().length).toBe(CHATS.length))
    const row = rows().findLast(inSight)!
    focus(row)
    elsewhere.focus()

    render(false)
    // At once, before the tiles have grown: it is still in sight.
    const link = focus(row)
    expect(inSight(row)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(scrolls()).toBe(false)
    expect(inSight(row)).toBe(true)
    expect(document.activeElement).toBe(link)
  })

  it('leaves the list where it was scrolled to, away from the row with the focus, when a chat is added', async () => {
    // Tall, the tiles scroll with the list, which is longer by each chat that comes.
    const { nav, render, scrolls, rows } = mount(false, 12)
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    focus(rows()[0]!)
    nav().scrollTop = nav().scrollHeight
    const was = nav().scrollTop
    expect(was).toBeGreaterThan(0)

    render(false, [...CHATS, { ...CHATS[0]!, id: 'notes:new', title: 'A new chat' }])
    await vi.waitFor(() => expect(rows().length).toBe(CHATS.length + 1))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(nav().scrollTop).toBe(was)
  })

  it('keeps the row at the top of what is seen there where the tiles are tall either way, in a browser that does not', async () => {
    // Ten lines of tiles, and five once compact: both taller than half the nav.
    const { nav, render, scrolls, top, rows } = mount(false, 30)
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    // As a browser with no scroll anchoring has it.
    nav().style.overflowAnchor = 'none'
    nav().scrollTop = nav().scrollHeight - nav().clientHeight - 200
    const row = rows().find((each) => top(each) >= 0)!
    const was = top(row)

    render(true)
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(scrolls()).toBe(true)
    expect(Math.abs(top(row) - was)).toBeLessThanOrEqual(1)

    render(false)
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(scrolls()).toBe(true)
    expect(Math.abs(top(row) - was)).toBeLessThanOrEqual(1)
  })

  it('stays at its top, on the tiles, when there was nothing but tiles to see', async () => {
    // Ten lines of compact tiles, which fill the nav: no chat is in sight.
    const { nav, render, scrolls, rows, top } = mount(true, 60)
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    expect(top(rows()[0]!)).toBeGreaterThanOrEqual(nav().clientHeight)

    render(false)
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(nav().scrollTop).toBe(0)
  })

  it('leaves the list where the user scrolls it to while the tiles are still growing', async () => {
    const { nav, render, scrolls, rows } = mount(true, 30)
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    nav().style.overflowAnchor = 'none'
    // Into the chats, with room left to scroll.
    nav().scrollTop = rows()[2]!.offsetTop

    render(false)
    await new Promise((resolve) => setTimeout(resolve, 100))
    nav().dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 220 }))
    nav().scrollTop += 220
    const taken = nav().scrollTop
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(nav().scrollTop).toBe(taken)
  })

  it('goes on holding the list through a key that scrolls nothing', async () => {
    const { nav, render, scrolls, rows, top } = mount(true, 30)
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    nav().style.overflowAnchor = 'none'
    nav().scrollTop = rows()[2]!.offsetTop
    const row = rows().find((each) => top(each) >= 0)!
    const link = focus(row)
    const was = top(row)

    render(false)
    await new Promise((resolve) => setTimeout(resolve, 100))
    link.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(Math.abs(top(row) - was)).toBeLessThanOrEqual(1)
  })

  it('goes on scrolling the tiles with the list where they are only just tall, and holds it', async () => {
    // Three lines of compact tiles, 124px, in a nav of 244px: over half of it, though not of the
    // nav with the room it has around it while it scrolls.
    const { nav, render, scrolls, rows, top } = mount(false, 18, 244)
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    nav().style.overflowAnchor = 'none'
    // Past the tiles, into the chats.
    nav().scrollTop = nav().scrollHeight - nav().clientHeight - 200
    const row = rows().find((each) => top(each) >= 0)!
    const was = top(row)

    render(true)
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(scrolls()).toBe(true)
    expect(Math.abs(top(row) - was)).toBeLessThanOrEqual(1)
  })

  it('leaves the list at its top when Ctrl and Home take it there while the tiles are still growing', async () => {
    const { nav, render, scrolls, rows, top } = mount(true, 30)
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    nav().style.overflowAnchor = 'none'
    nav().scrollTop = rows()[2]!.offsetTop
    const link = focus(rows().find((each) => top(each) >= 0)!)

    render(false)
    await new Promise((resolve) => setTimeout(resolve, 100))
    link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', ctrlKey: true, bubbles: true }))
    nav().scrollTop = 0
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(nav().scrollTop).toBe(0)
  })

  it('starts at its top again once scrolled back there, whichever scrolled before', async () => {
    const { nav, render, scrolls } = mount()
    const list = () => nav().lastElementChild!
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    nav().scrollTop = nav().scrollHeight - nav().clientHeight - 100

    // Compact, the list is held where it was; then it is scrolled back to its top.
    render(true)
    await vi.waitFor(() => expect(scrolls()).toBe(false), { timeout: 3000 })
    await vi.waitFor(() => expect(list().scrollTop).toBeGreaterThan(0))
    list().scrollTop = 0

    render(false)
    await vi.waitFor(() => expect(scrolls()).toBe(true), { timeout: 3000 })
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(nav().scrollTop).toBe(0)

    // And the other way round.
    nav().scrollTop = nav().scrollHeight - nav().clientHeight - 100
    render(true)
    await vi.waitFor(() => expect(scrolls()).toBe(false), { timeout: 3000 })
    await vi.waitFor(() => expect(list().scrollTop).toBeGreaterThan(0))
    render(false)
    await vi.waitFor(() => expect(scrolls()).toBe(true), { timeout: 3000 })
    await new Promise((resolve) => setTimeout(resolve, 800))
    nav().scrollTop = 0
    render(true)
    await vi.waitFor(() => expect(scrolls()).toBe(false), { timeout: 3000 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(list().scrollTop).toBe(0)
  })

  it('holds the list where it was scrolled to, away from a row that was only clicked', async () => {
    const { nav, render, scrolls, rows, top } = mount()
    await vi.waitFor(() => expect(scrolls()).toBe(true))
    // The first chat in sight, clicked, and then scrolled away from.
    nav().scrollTop = rows()[0]!.offsetTop + 260
    await userEvent.click(rows().find((each) => top(each) >= 0)!)
    nav().scrollTop += 300
    const row = rows().find((each) => top(each) >= 0)!
    const was = top(row)

    render(true)
    await vi.waitFor(() => expect(scrolls()).toBe(false), { timeout: 3000 })
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(Math.abs(top(row) - was)).toBeLessThanOrEqual(1)
  })
})
