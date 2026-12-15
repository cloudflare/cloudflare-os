/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@/styles.css'
import type { SidebarChat } from './SidebarChatItem'
import { WorkspaceNav, type SidebarPin } from './WorkspaceNav'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

// Three lines of tiles, taller than half the nav, and two once compact, which are not.
const PINS: SidebarPin[] = Array.from({ length: 9 }, (_, index) => ({ kind: 'app', app: { id: `app:${index}`, title: `Gadget ${index}` } }))
const CHATS: SidebarChat[] = Array.from({ length: 14 }, (_, index) => ({
  id: `notes:${index}`,
  workspaceId: 'notes',
  title: `Chat ${index}`,
  workspaceTitle: 'Notes',
  workspaceLabel: 'NO',
}))

/** Gives a row's link the focus, without scrolling to it. */
const focus = (row: HTMLElement) => {
  const link = row.matches('a, button') ? row : row.querySelector<HTMLElement>('a, button')!
  link.focus({ preventScroll: true })
  return link
}

const mount = (compact = false) => {
  const container = document.createElement('div')
  host = container
  // As wide as the sidebar's list at the width it starts with, and as a column, which the nav fills.
  container.style.cssText = 'display: flex; flex-direction: column; width: 256px; height: 400px;'
  document.body.appendChild(container)
  root = createRoot(container)
  const render = (compactPins: boolean) => root!.render(
    <WorkspaceNav pinned={PINS} workspaces={[]} onSelectWorkspace={() => {}} chats={CHATS} onSelectChat={() => {}} compactPins={compactPins} />,
  )
  render(compact)
  const nav = () => container.querySelector('nav')!
  const scrolls = () => getComputedStyle(nav()).overflowY === 'auto'
  // What scrolls, and so what is seen of the list: the nav while the tiles are tall, else the list under them.
  const scroller = () => (scrolls() ? nav() : nav().lastElementChild!)
  /** How far under the top of what is seen a row is. */
  const top = (row: Element) => Math.round(row.getBoundingClientRect().top - scroller().getBoundingClientRect().top)
  const inSight = (row: Element) => top(row) >= 0 && row.getBoundingClientRect().bottom <= scroller().getBoundingClientRect().bottom + 1
  const rows = () => [...nav().querySelectorAll<HTMLElement>('[data-chat-key]')]
  return { nav, render, scrolls, top, inSight, rows }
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
})
