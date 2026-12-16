/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import '@/styles.css'
import { ChatStart } from './ChatStart'
import { StartShortcuts, type StartShortcut, type StartShortcutChoice, type StartShortcutsProps } from './StartShortcuts'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const SHORTCUTS: StartShortcut[] = [
  { kind: 'workspace', workspace: { id: 'notes', title: 'Engineering Notes', workspaceLabel: 'EN', unread: true, href: '/workspace/notes' } },
  { kind: 'app', app: { id: 'app:notes/1', title: 'Q3 Plan', icon: 'fileText', waiting: 1, href: '/app/notes-1' } },
]

const ADDABLE: StartShortcutChoice[] = [
  { kind: 'workspace', key: 'workspace:budget', label: 'Budget 2026', workspaceLabel: 'B2' },
  { kind: 'app', key: 'app:budget/2', label: 'Headcount', icon: 'table' },
]

const mount = (props: Partial<StartShortcutsProps> = {}) => {
  host = document.createElement('div')
  host.className = 'flex justify-center p-12'
  document.body.appendChild(host)
  root = createRoot(host)
  const onSelect = vi.fn<(shortcut: StartShortcut) => void>()
  const onAdd = vi.fn<(key: string) => void>()
  const onRemove = vi.fn<(shortcut: StartShortcut) => void>()
  const onReorder = vi.fn<(keys: string[]) => void>()
  root.render(
    <StartShortcuts
      shortcuts={SHORTCUTS}
      addable={ADDABLE}
      onSelect={onSelect}
      onAdd={onAdd}
      onRemove={onRemove}
      onReorder={onReorder}
      {...props}
    />,
  )
  return { container: host, onSelect, onAdd, onRemove, onReorder }
}

const manyShortcuts = (count: number): StartShortcut[] =>
  Array.from({ length: count }, (_, index) => ({
    kind: 'workspace' as const,
    workspace: { id: `ws-${index}`, title: `Workspace ${index + 1}`, workspaceLabel: `W${index + 1}` },
  }))

describe('StartShortcuts', () => {
  it('opens a shortcut when clicked and removes it from its context menu', async () => {
    const { container, onSelect, onRemove } = mount()
    const link = await vi.waitFor(() => {
      const found = container.querySelector<HTMLAnchorElement>('a[aria-label="Engineering Notes, unread"]')
      expect(found).not.toBeNull()
      return found!
    })
    await userEvent.click(link)
    expect(onSelect).toHaveBeenCalledWith(SHORTCUTS[0])

    const second = container.querySelector<HTMLAnchorElement>('a[aria-label="Q3 Plan, needs your attention"]')!
    second.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 80 }))
    const removeItem = await vi.waitFor(() => {
      const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.includes('Remove shortcut'))
      expect(found).toBeDefined()
      return found!
    })
    await userEvent.click(removeItem)
    expect(onRemove).toHaveBeenCalledWith(SHORTCUTS[1])
  })

  it('filters addable choices by category and adds a shortcut from the picker', async () => {
    const { container, onAdd } = mount()
    const addButton = await vi.waitFor(() => {
      const found = container.querySelector<HTMLButtonElement>('button[aria-label="Add shortcut"]')
      expect(found).not.toBeNull()
      return found!
    })
    await userEvent.click(addButton)

    const input = await vi.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>('input[placeholder="Search"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(input).not.toBeNull()

    const otherPill = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((el) => el.textContent === 'Other')!
    await userEvent.click(otherPill)
    await vi.waitFor(() => {
      const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map((el) => el.textContent)
      expect(options).toEqual(['Headcount'])
    })

    const workspacesPill = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((el) => el.textContent === 'Workspaces')!
    await userEvent.click(workspacesPill)
    const option = await vi.waitFor(() => {
      const found = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes('Budget 2026'))
      expect(found).toBeDefined()
      return found!
    })
    await userEvent.click(option)
    expect(onAdd).toHaveBeenCalledWith('workspace:budget')
  })

  it('reorders shortcuts with Alt and an arrow key', async () => {
    const { container, onReorder } = mount()
    const first = await vi.waitFor(() => {
      const found = container.querySelector<HTMLAnchorElement>('a[aria-label="Engineering Notes, unread"]')
      expect(found).not.toBeNull()
      return found!
    })
    first.focus()
    await userEvent.keyboard('{Alt>}{ArrowRight}{/Alt}')
    expect(onReorder).toHaveBeenCalledWith(['app:notes/1', 'workspace:notes'])
  })

  it('renders nothing when there are no shortcuts and nothing addable', async () => {
    const { container } = mount({ shortcuts: [], addable: [] })
    await vi.waitFor(() => expect(container.innerHTML).toBe(''))
  })

  it('keeps the greeting and composer at the same vertical position as shortcuts fill up in ChatStart', async () => {
    host = document.createElement('div')
    host.className = 'flex h-[600px] w-[700px] flex-col'
    document.body.appendChild(host)
    root = createRoot(host)

    const renderWith = (count: number) => {
      root!.render(
        <ChatStart
          greeting="Hello Ada"
          onSend={() => true}
          shortcuts={count > 0 ? { shortcuts: manyShortcuts(count), onSelect: () => {} } : undefined}
        />,
      )
    }

    renderWith(0)
    const top0 = await vi.waitFor(() => {
      const heading = host!.querySelector('h1')
      expect(heading).not.toBeNull()
      return heading!.getBoundingClientRect().top
    })

    renderWith(5)
    await vi.waitFor(() => expect(host!.querySelectorAll('[data-card]').length).toBe(5))
    const top5 = host.querySelector('h1')!.getBoundingClientRect().top

    renderWith(15)
    await vi.waitFor(() => expect(host!.querySelectorAll('[data-card]').length).toBe(15))
    const top15 = host.querySelector('h1')!.getBoundingClientRect().top
    const scroller = host.firstElementChild as HTMLElement

    expect(Math.abs(top5 - top0)).toBeLessThan(1)
    expect(Math.abs(top15 - top0)).toBeLessThan(1)
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight)
  })

  it('shows the workspace icon and title in place of the mascot when starting a chat in a workspace', async () => {
    host = document.createElement('div')
    host.className = 'flex h-[600px] w-[700px] flex-col'
    document.body.appendChild(host)
    root = createRoot(host)

    root.render(
      <ChatStart
        greeting="Hello Ada"
        workspaceHero={{ id: 'ws-1', title: 'Workspace 1', label: 'W1' }}
        onSend={() => true}
      />,
    )

    await vi.waitFor(() => {
      expect(host!.querySelector('h1')?.textContent).toBe('Workspace 1')
    })
    expect(host.textContent).toContain('Workspace')
    expect(host.textContent).not.toContain('Hello Ada')
  })

  it('offers Keep as shortcut and Hide suggestion on auto-suggested tiles', async () => {
    const onKeep = vi.fn<(shortcut: StartShortcut) => void>()
    const onRemove = vi.fn<(shortcut: StartShortcut) => void>()
    const { container } = mount({
      shortcuts: [
        { ...SHORTCUTS[0], suggested: true },
      ],
      onKeep,
      onRemove,
    })

    const link = await vi.waitFor(() => {
      const found = container.querySelector<HTMLAnchorElement>('a[aria-label="Engineering Notes, unread"]')
      expect(found).not.toBeNull()
      return found!
    })
    link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 80 }))

    const keepItem = await vi.waitFor(() => {
      const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.includes('Keep as shortcut'))
      expect(found).toBeDefined()
      return found!
    })
    const hideItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.includes('Hide suggestion'))
    expect(hideItem).toBeDefined()

    await userEvent.click(keepItem)
    expect(onKeep).toHaveBeenCalledWith({ ...SHORTCUTS[0], suggested: true })
  })
})
