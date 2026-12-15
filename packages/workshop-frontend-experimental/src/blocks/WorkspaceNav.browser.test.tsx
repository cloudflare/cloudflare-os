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

const mount = () => {
  const container = document.createElement('div')
  host = container
  // As wide as the sidebar's list at the width it starts with, and as a column, which the nav fills.
  container.style.cssText = 'display: flex; flex-direction: column; width: 256px; height: 400px;'
  document.body.appendChild(container)
  root = createRoot(container)
  const render = (compactPins: boolean) => root!.render(
    <WorkspaceNav pinned={PINS} workspaces={[]} onSelectWorkspace={() => {}} chats={CHATS} onSelectChat={() => {}} compactPins={compactPins} />,
  )
  render(false)
  return { nav: () => container.querySelector('nav')!, render }
}

const scrolls = (element: Element) => getComputedStyle(element).overflowY === 'auto'
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))

describe('WorkspaceNav', () => {
  it('keeps the list where it was scrolled to as the tiles are made compact and back', async () => {
    const { nav, render } = mount()
    // Tall, the tiles scroll with the list: the nav scrolls.
    await vi.waitFor(() => expect(scrolls(nav())).toBe(true))
    nav().scrollTop = 320
    // The scroll is heard of a frame later.
    await frame()
    await frame()
    const top = (row: Element) => Math.round(row.getBoundingClientRect().top - nav().getBoundingClientRect().top)
    const row = [...nav().querySelectorAll<HTMLElement>('[data-chat-key]')].find((each) => top(each) > 150 && top(each) < 300)!
    const link = row.matches('a, button') ? row : row.querySelector<HTMLElement>('a, button')!
    link.focus({ preventScroll: true })
    const was = top(row)

    // Compact, they stay over the list, which scrolls by itself, from where it was.
    render(true)
    await vi.waitFor(() => {
      expect(scrolls(nav())).toBe(false)
      expect(Math.abs(top(row) - was)).toBeLessThanOrEqual(1)
    }, { timeout: 3000 })
    expect(document.activeElement).toBe(link)

    render(false)
    await vi.waitFor(() => {
      expect(scrolls(nav())).toBe(true)
      expect(Math.abs(top(row) - was)).toBeLessThanOrEqual(1)
    }, { timeout: 3000 })
    expect(document.activeElement).toBe(link)
  })
})
