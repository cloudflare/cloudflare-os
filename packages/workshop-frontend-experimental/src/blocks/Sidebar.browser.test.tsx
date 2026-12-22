/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import '@/styles.css'
import { Sidebar, type SidebarChat, type SidebarPin, type SidebarProps } from './Sidebar'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await userEvent.unhover(document.body)
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const LONG = 'Quarterly revenue forecasting and planning workspace for the whole team'

const workspacePin = (id: string, title: string): SidebarPin => ({ kind: 'workspace', workspace: { id, title, workspaceLabel: title.slice(0, 2), pinned: true } })

const chatIn = (workspaceId: string, workspaceTitle: string, title: string): SidebarChat => ({
  id: workspaceId + '/chat',
  workspaceId,
  title,
  workspaceTitle,
  workspaceLabel: workspaceTitle.slice(0, 2),
})

const mount = (props: Partial<SidebarProps>, { width = 248, height = 640 } = {}) => {
  host = document.createElement('div')
  host.style.cssText = 'position: fixed; top: 0; left: 0; display: flex; flex-direction: column; width: ' + width + 'px; height: ' + height + 'px;'
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(<Sidebar user={{ name: 'Maya' }} workspaces={[]} onSelectWorkspace={() => {}} {...props} />)
  return host
}

const find = async <T extends Element>(container: ParentNode, selector: string) =>
  vi.waitFor(() => {
    const found = container.querySelector<T>(selector)
    expect(found).not.toBeNull()
    return found!
  })

/** What the tooltip showing says, once one shows. */
const tooltipText = () =>
  vi.waitFor(() => {
    const tooltip = document.querySelector('[role="tooltip"]')
    expect(tooltip).not.toBeNull()
    return tooltip!.textContent
  }, { timeout: 3000 })

describe('Sidebar', () => {
  it('names each of the rail\'s buttons while it is pointed at', async () => {
    const container = mount({ collapsed: true }, { width: 56 })
    for (const name of ['Home', 'Search', 'Workspaces', 'Library', 'Connections']) {
      await userEvent.hover(await find(container, 'button[aria-label="' + name + '"]'))
      await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(name))
    }
  })

  it('names the workspace over the card of its chats on the rail', async () => {
    const container = mount({ collapsed: true, pinned: [workspacePin('w1', 'Alpha')], chats: [chatIn('w1', 'Alpha', 'Budget review')] }, { width: 56 })
    await userEvent.hover(await find(container, '[data-workspace-id="w1"]'))
    const card = await find(document, '[aria-label="Recent chats in Alpha"]')
    expect(card.querySelector('p')?.textContent).toBe('Alpha')
    expect(card.textContent).toContain('Budget review')
  })

  it('says a pinned tile\'s name in full only where it is cut short', async () => {
    const container = mount({ pinned: [workspacePin('w1', LONG), workspacePin('w2', 'Alpha')] })
    await userEvent.hover(await find(container, '[data-workspace-id="w1"]'))
    expect(await tooltipText()).toBe(LONG)

    await userEvent.hover(await find(container, '[data-workspace-id="w2"]'))
    // Longer than the wait before a tooltip opens.
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(document.querySelector('[role="tooltip"]')).toBeNull()
  })

  it('says a chat\'s workspace and title in full where its row cuts them short', async () => {
    const container = mount({ chats: [chatIn('w1', LONG, 'Budget review')] })
    await userEvent.hover(await find(container, '[data-chat-key="w1/chat"]'))
    const said = await tooltipText()
    expect(said).toContain(LONG)
    expect(said).toContain('Budget review')
  })

  it('marks the open workspace\'s tile as well as the open chat\'s row', async () => {
    const chat = chatIn('w1', 'Alpha', 'Budget review')
    const container = mount({ pinned: [workspacePin('w1', 'Alpha'), workspacePin('w2', 'Beta')], chats: [chat], selectedWorkspaceId: 'w1', selectedChatId: chat.id })
    expect((await find(container, '[data-pin-key] [data-workspace-id="w1"], [data-workspace-id="w1"][data-pin-key]')).getAttribute('aria-current')).toBe('true')
    expect(container.querySelector('[data-workspace-id="w2"]')?.hasAttribute('aria-current')).toBe(false)
    expect(container.querySelector('[data-chat-key="w1/chat"]')?.getAttribute('aria-current')).toBe('true')
  })

  it('heads what is pinned, and only while something is', async () => {
    const container = mount({ pinned: [workspacePin('w1', 'Alpha')] })
    const group = await find(container, '[role="group"]')
    expect(document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent).toBe('Pinned')
    expect(group.querySelector('[data-workspace-id="w1"]')).not.toBeNull()

    root!.render(<Sidebar user={{ name: 'Maya' }} workspaces={[]} onSelectWorkspace={() => {}} />)
    await vi.waitFor(() => expect(container.querySelector('h2')).toBeNull())
  })

  it('keeps many pins within reach, over the pages\' buttons rather than under them', async () => {
    const pinned = Array.from({ length: 9 }, (_, index) => workspacePin('w' + index, 'Workspace ' + index))
    const container = mount({ pinned, chats: [chatIn('w0', 'Workspace 0', 'Budget review')] }, { height: 420 })
    const nav = await find<HTMLElement>(container, 'nav')
    const footer = await find<HTMLElement>(container, 'footer')
    // Taller than half the list, the tiles scroll with it.
    await vi.waitFor(() => expect(nav.scrollHeight).toBeGreaterThan(nav.clientHeight))
    expect(footer.getBoundingClientRect().bottom).toBeLessThanOrEqual(container.getBoundingClientRect().bottom)
    expect(nav.getBoundingClientRect().bottom).toBeLessThanOrEqual(footer.getBoundingClientRect().top)

    const last = await find<HTMLElement>(container, '[data-workspace-id="w8"]')
    last.scrollIntoView({ block: 'nearest' })
    const seen = nav.getBoundingClientRect()
    const tile = last.getBoundingClientRect()
    // To within a pixel: the boxes are placed on fractions of one.
    expect(tile.top).toBeGreaterThanOrEqual(seen.top - 1)
    expect(tile.bottom).toBeLessThanOrEqual(seen.bottom + 1)
  })
})
