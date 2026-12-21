/* eslint-disable react/react-in-jsx-scope */
import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import '@/styles.css'
import { CHATS_PAUSED } from './ChatsPausedMark'
import { ChatStart } from './ChatStart'
import { LibraryCard } from './LibraryCard'
import { PinDragProvider, usePinTrigger, usePinZone } from './pinDrag'
import { StartShortcuts, type StartShortcut, type StartShortcutChoice, type StartShortcutsProps } from './StartShortcuts'
import { WorkspaceCard } from './WorkspaceCard'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await userEvent.unhover(document.body)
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

  it("draws a gadget's own icon, in its colour, instead of what it was made as", async () => {
    const { container } = mount({
      shortcuts: [{ kind: 'app', app: { id: 'app:notes/1', title: 'Q3 Plan', icon: 'fileText', look: { icon: 'chart', color: 'red' }, href: '/app/notes-1' } }],
    })
    await vi.waitFor(() => {
      const link = container.querySelector('a[aria-label="Q3 Plan"]')
      expect(link?.querySelector('svg')?.getAttribute('class')).toContain('--color-gadget-red')
    })
  })
  it('filters addable choices by category and adds a shortcut from the picker', async () => {
    const { container, onAdd } = mount()
    const addButton = await vi.waitFor(() => {
      const found = container.querySelector<HTMLButtonElement>('button[aria-label="Add shortcut"]')
      expect(found).not.toBeNull()
      return found!
    })
    const medallion = addButton.firstElementChild as HTMLElement
    const restBg = getComputedStyle(medallion).backgroundColor
    expect(restBg).not.toBe('rgba(0, 0, 0, 0)')
    expect(addButton.getBoundingClientRect().width).toBe(48)
    expect(addButton.getBoundingClientRect().height).toBe(48)
    await userEvent.click(addButton)

    const input = await vi.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>('input[placeholder="Search"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(input).not.toBeNull()

    // The in-place morph's ghost copy retains the medallion fill so closing does not snap it back.
    const ghostMedallion = document.querySelector<HTMLElement>('.dropdown-menu-ghost button > span')
    expect(ghostMedallion).not.toBeNull()
    expect(getComputedStyle(ghostMedallion!).backgroundColor).toBe(restBg)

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

  it('reorders shortcuts with Alt and an arrow key and reports the moved key', async () => {
    const { container, onReorder } = mount()
    const first = await vi.waitFor(() => {
      const found = container.querySelector<HTMLAnchorElement>('a[aria-label="Engineering Notes, unread"]')
      expect(found).not.toBeNull()
      return found!
    })
    first.focus()
    await userEvent.keyboard('{Alt>}{ArrowRight}{/Alt}')
    expect(onReorder).toHaveBeenCalledWith(['app:notes/1', 'workspace:notes'], 'workspace:notes')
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

  it('preserves a sidebar pin when dropped onto a start zone that already holds it, and unpins outside both zones', async () => {
    const sidebarUnpin = vi.fn<() => void>()
    const sidebarDrop = vi.fn<() => void>()
    const startDrop = vi.fn<() => void>()
    const startUnpin = vi.fn<() => void>()

    function TwoZones() {
      const trigger = usePinTrigger((el) => {
        const tile = el.closest('[data-test-tile]')
        if (!tile) return undefined
        return { key: 'workspace:notes', ghost: <span>EN</span>, pinned: true, sourceZone: 'sidebar', from: tile }
      })
      usePinZone({
        id: 'sidebar',
        has: (key) => key === 'workspace:notes',
        place: (_, x, y) => {
          const box = document.querySelector('[data-zone="sidebar"]')?.getBoundingClientRect()
          const over = box !== undefined && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
          return { over, at: 0 }
        },
        drop: sidebarDrop,
        unpin: sidebarUnpin,
        tileIcon: () => document.querySelector('[data-test-tile]'),
      })
      usePinZone({
        id: 'start',
        has: (key) => key === 'workspace:notes',
        place: (_, x, y) => {
          const box = document.querySelector('[data-zone="start"]')?.getBoundingClientRect()
          const over = box !== undefined && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
          return { over, at: 0 }
        },
        drop: startDrop,
        unpin: startUnpin,
        tileIcon: () => document.querySelector('[data-zone="start"]'),
      })
      return (
        <div className="flex gap-16 p-8">
          <div data-zone="sidebar" {...trigger} className="size-24 bg-kumo-tint">
            <button type="button" data-test-tile className="size-12">EN</button>
          </div>
          <div data-zone="start" className="size-24 bg-kumo-tint">Start</div>
        </div>
      )
    }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    root.render(<PinDragProvider><TwoZones /></PinDragProvider>)

    const tile = await vi.waitFor(() => {
      const el = host!.querySelector<HTMLElement>('[data-test-tile]')
      expect(el).not.toBeNull()
      return el!
    })
    const startZone = host.querySelector<HTMLElement>('[data-zone="start"]')!
    const from = tile.getBoundingClientRect()
    const to = startZone.getBoundingClientRect()

    // Drag from sidebar onto start (which already has `workspace:notes`): must preserve the sidebar pin.
    tile.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: from.left + 10, clientY: from.top + 10 }))
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: to.left + 20, clientY: to.top + 20 }))
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: to.left + 20, clientY: to.top + 20 }))

    await vi.waitFor(() => expect(document.documentElement.hasAttribute('data-pin-dragging')).toBe(false))
    expect(sidebarUnpin).not.toHaveBeenCalled()
    expect(startDrop).not.toHaveBeenCalled()
    expect(startUnpin).not.toHaveBeenCalled()

    // Wait for settle animation/frame before starting a second drag outside both zones.
    await vi.waitFor(() => expect(document.querySelector('[aria-hidden="true"].pointer-events-none.fixed')).toBeNull())

    tile.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 2, pointerType: 'mouse', clientX: from.left + 10, clientY: from.top + 10 }))
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 2, pointerType: 'mouse', clientX: to.right + 120, clientY: to.bottom + 120 }))
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 2, pointerType: 'mouse', clientX: to.right + 120, clientY: to.bottom + 120 }))

    expect(sidebarUnpin).toHaveBeenCalledTimes(1)
  })

  it('announces unread, paused, and waiting status on WorkspaceCard and LibraryCard tiles', async () => {
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    root.render(
      <div className="flex gap-4">
        <WorkspaceCard
          workspaceLabel="EN"
          title="Engineering Notes"
          starred={false}
          onStarredChange={() => {}}
          href="/workspace/notes"
          unread={{ onMarkRead: () => {} }}
          chatsPaused
          onSelect={() => {}}
        />
        <LibraryCard
          title="Q3 Plan"
          kind="Document"
          icon="fileText"
          workspace={{ title: 'Engineering Notes', label: 'EN', onSelect: () => {} }}
          starred={false}
          onStarredChange={() => {}}
          href="/app/notes-1"
          waiting={3}
          onSelect={() => {}}
        />
      </div>,
    )

    await vi.waitFor(() => {
      expect(host!.querySelector(`a[aria-label="Engineering Notes, unread, ${CHATS_PAUSED.toLowerCase()}"]`)).not.toBeNull()
      expect(host!.querySelector('a[aria-label="Q3 Plan, Document, Engineering Notes, 3 waiting"]')).not.toBeNull()
    })
    expect(host.textContent).toContain('Engineering Notes')
  })

  it('keeps the + tile on the same row and previews the trailing suggestion stepping aside on an incoming drop', async () => {
    const onAdd = vi.fn<(key: string, at?: number) => void>()
    const hybrid: StartShortcut[] = [
      { kind: 'workspace', workspace: { id: 'c', title: 'Custom', workspaceLabel: 'CU' } },
      { kind: 'workspace', workspace: { id: 'a', title: 'Alpha', workspaceLabel: 'AL' }, suggested: true },
      { kind: 'workspace', workspace: { id: 'b', title: 'Beta', workspaceLabel: 'BE' }, suggested: true },
      { kind: 'workspace', workspace: { id: 'd', title: 'Delta', workspaceLabel: 'DE' }, suggested: true },
    ]

    function DragIntoStart() {
      const trigger = usePinTrigger((el) => {
        const source = el.closest('[data-drag-source]')
        if (!source) return undefined
        return { key: 'workspace:x', ghost: <span>XX</span>, pinned: false, from: source }
      })
      return (
        <div className="flex w-[640px] flex-col items-center gap-8 p-6">
          <div {...trigger}>
            <button type="button" data-drag-source className="size-10 rounded-lg bg-kumo-fill">XX</button>
          </div>
          <StartShortcuts
            shortcuts={hybrid}
            addable={[{ kind: 'workspace', key: 'workspace:x', label: 'Extra', workspaceLabel: 'XX' }]}
            autoSlots={4}
            onSelect={() => {}}
            onAdd={onAdd}
          />
        </div>
      )
    }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    root.render(<PinDragProvider><DragIntoStart /></PinDragProvider>)

    const source = await vi.waitFor(() => {
      const el = host!.querySelector<HTMLElement>('[data-drag-source]')
      expect(el).not.toBeNull()
      return el!
    })
    const addTile = host.querySelector<HTMLElement>('[data-card="shortcut:add"]')!
    const fourthTile = host.querySelector<HTMLElement>('[data-card="workspace:d"]')!
    const addTopBefore = addTile.getBoundingClientRect().top
    const from = source.getBoundingClientRect()
    const target = fourthTile.getBoundingClientRect()

    source.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: from.left + 10, clientY: from.top + 10 }))
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: target.left + target.width / 2, clientY: target.top + target.height / 2 }))

    // Trailing suggestion `workspace:d` steps aside so `+` stays on the same row during drag hover.
    await vi.waitFor(() => {
      expect(host!.querySelector('[data-card="shortcut:incoming"]')).not.toBeNull()
      expect(host!.querySelector('[data-card="workspace:d"]')).toBeNull()
    })
    const addTopDuring = host.querySelector<HTMLElement>('[data-card="shortcut:add"]')!.getBoundingClientRect().top
    expect(Math.abs(addTopDuring - addTopBefore)).toBeLessThan(1)

    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: target.left + target.width / 2, clientY: target.top + target.height / 2 }))
    expect(onAdd).toHaveBeenCalledWith('workspace:x', 3)
  })

  it('commits the previewed insertion slot when releasing without moving on a single-tile row', async () => {
    const onAdd = vi.fn<(key: string, at?: number) => void>()
    const single: StartShortcut[] = [
      { kind: 'workspace', workspace: { id: 'c', title: 'Custom', workspaceLabel: 'CU' } },
    ]

    function DragOntoSingle() {
      const trigger = usePinTrigger((el) => {
        const source = el.closest('[data-drag-source]')
        if (!source) return undefined
        return { key: 'workspace:x', ghost: <span>XX</span>, pinned: false, from: source }
      })
      return (
        <div className="flex w-[640px] flex-col items-center gap-8 p-6">
          <div {...trigger}>
            <button type="button" data-drag-source className="size-10 rounded-lg bg-kumo-fill">XX</button>
          </div>
          <StartShortcuts
            shortcuts={single}
            addable={[{ kind: 'workspace', key: 'workspace:x', label: 'Extra', workspaceLabel: 'XX' }]}
            onSelect={() => {}}
            onAdd={onAdd}
          />
        </div>
      )
    }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    root.render(<PinDragProvider><DragOntoSingle /></PinDragProvider>)

    const source = await vi.waitFor(() => {
      const el = host!.querySelector<HTMLElement>('[data-drag-source]')
      expect(el).not.toBeNull()
      return el!
    })
    const existing = host.querySelector<HTMLElement>('[data-card="workspace:c"]')!
    const from = source.getBoundingClientRect()
    const target = existing.getBoundingClientRect()
    // Right half of the existing tile: before hover it maps to slot 0, inserting the placeholder
    // before `workspace:c` and recentering the row. Releasing at the same point must still commit 0.
    const dropX = target.right - 6
    const dropY = target.top + target.height / 2

    source.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: from.left + 10, clientY: from.top + 10 }))
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: dropX, clientY: dropY }))

    await vi.waitFor(() => {
      const cards = Array.from(host!.querySelectorAll<HTMLElement>('[data-card]')).map((el) => el.dataset.card)
      expect(cards.slice(0, 2)).toEqual(['shortcut:incoming', 'workspace:c'])
    })

    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: dropX, clientY: dropY }))
    expect(onAdd).toHaveBeenCalledWith('workspace:x', 0)
  })

  it('keeps the drop zone height stable when dragging a two-line tile from its bottom edge', async () => {
    const onRemove = vi.fn<(shortcut: StartShortcut) => void>()
    const onReorder = vi.fn<(keys: string[], movedKey?: string) => void>()
    const tall: StartShortcut[] = [
      { kind: 'workspace', workspace: { id: 'long', title: 'Quarterly Planning Review Notes', workspaceLabel: 'QP' } },
    ]
    const { container } = mount({ shortcuts: tall, addable: [], onRemove, onReorder })

    const tile = await vi.waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-card="workspace:long"]')
      expect(el).not.toBeNull()
      return el!
    })
    const rect = tile.getBoundingClientRect()
    const startX = rect.left + rect.width / 2
    const startY = rect.bottom - 2

    tile.querySelector('[data-pin-key]')!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: startX, clientY: startY }),
    )
    window.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: startX + 8, clientY: startY }),
    )
    await vi.waitFor(() => {
      expect(container.querySelector('[data-card="shortcut:incoming"]')).not.toBeNull()
    })
    window.dispatchEvent(
      new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: startX + 8, clientY: startY }),
    )

    expect(onRemove).not.toHaveBeenCalled()
  })

  it('keeps long unbroken workspace titles from widening the composer on a narrow screen', async () => {
    host = document.createElement('div')
    host.className = 'flex h-[600px] w-[360px] flex-col'
    document.body.appendChild(host)
    root = createRoot(host)

    root.render(
      <ChatStart
        greeting="Hello Ada"
        workspaceHero={{
          id: 'ws-long',
          title: 'SuperLongUnbrokenWorkspaceTitleThatWouldOverflowAThreeSixtyPixelViewport',
          label: 'SL',
        }}
        onSend={() => true}
      />,
    )

    // Empty drafts render the dictation mic in Send's slot when the browser supports local speech recognition.
    const trailingAction = await vi.waitFor(() => {
      const btn = host!.querySelector<HTMLButtonElement>('button[aria-label="Send"], button[data-dictation-button]')
      expect(btn).not.toBeNull()
      return btn!
    })
    const hostRect = host.getBoundingClientRect()
    const headingRect = host.querySelector('h1')!.getBoundingClientRect()
    const actionRect = trailingAction.getBoundingClientRect()

    expect(headingRect.right).toBeLessThanOrEqual(hostRect.right + 1)
    expect(actionRect.right).toBeLessThanOrEqual(hostRect.right + 1)
  })

  it('removes a shortcut when dropped over the clipped part of a scrolled grid', async () => {
    const onRemove = vi.fn<(shortcut: StartShortcut) => void>()
    const onReorder = vi.fn<(keys: string[], movedKey?: string) => void>()
    const many: StartShortcut[] = Array.from({ length: 15 }, (_, index) => ({
      kind: 'workspace',
      workspace: { id: `w${index}`, title: `Workspace ${index}`, workspaceLabel: `W${index}` },
    }))

    host = document.createElement('div')
    host.className = 'flex h-[320px] w-[600px] flex-col pt-16'
    document.body.appendChild(host)
    root = createRoot(host)

    root.render(
      <PinDragProvider>
        <div data-scroller className="min-h-0 flex-1 overflow-y-auto px-4">
          <StartShortcuts
            shortcuts={many}
            addable={[]}
            onSelect={() => {}}
            onRemove={onRemove}
            onReorder={onReorder}
          />
        </div>
      </PinDragProvider>,
    )

    const scroller = await vi.waitFor(() => {
      const el = host!.querySelector<HTMLElement>('[data-scroller]')
      expect(el).not.toBeNull()
      expect(el!.querySelectorAll('[data-card]').length).toBe(15)
      return el!
    })
    scroller.scrollTop = scroller.scrollHeight

    const lastTile = host.querySelector<HTMLElement>('[data-card="workspace:w14"]')!
    const tileRect = lastTile.getBoundingClientRect()
    const dropBox = host.querySelector<HTMLElement>('[data-start-drop]')!.getBoundingClientRect()
    const scrollerRect = scroller.getBoundingClientRect()
    // A point inside the grid's DOM rect vertically, but clipped above the scroll container's top edge.
    const clippedY = Math.max(dropBox.top + 8, scrollerRect.top - 24)
    expect(clippedY).toBeGreaterThanOrEqual(dropBox.top)
    expect(clippedY).toBeLessThan(scrollerRect.top)

    const startX = tileRect.left + tileRect.width / 2
    const startY = tileRect.top + tileRect.height / 2
    lastTile.querySelector('[data-pin-key]')!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: startX, clientY: startY }),
    )
    window.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: startX, clientY: clippedY }),
    )
    window.dispatchEvent(
      new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: startX, clientY: clippedY }),
    )

    expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ kind: 'workspace', workspace: expect.objectContaining({ id: 'w14' }) }))
    expect(onReorder).not.toHaveBeenCalled()
  })

  it('keeps keyboard focus inside the grid after removing a shortcut from its menu', async () => {
    const initial: StartShortcut[] = [
      { kind: 'workspace', workspace: { id: 'a', title: 'Alpha', workspaceLabel: 'AL' } },
      { kind: 'workspace', workspace: { id: 'b', title: 'Beta', workspaceLabel: 'BE' } },
      { kind: 'workspace', workspace: { id: 'c', title: 'Gamma', workspaceLabel: 'GA' } },
    ]

    function Harness() {
      const [items, setItems] = useState(initial)
      return (
        <StartShortcuts
          shortcuts={items}
          addable={ADDABLE}
          onSelect={() => {}}
          onAdd={() => {}}
          onRemove={(removed) => setItems((current) => current.filter((each) => each !== removed))}
        />
      )
    }

    host = document.createElement('div')
    host.className = 'flex justify-center p-12'
    document.body.appendChild(host)
    root = createRoot(host)
    root.render(<Harness />)

    const middle = await vi.waitFor(() => {
      const el = host!.querySelector<HTMLElement>('[data-pin-key="workspace:b"]')
      expect(el).not.toBeNull()
      return el!
    })
    middle.focus()
    await userEvent.keyboard('{Shift>}{F10}{/Shift}')

    const removeItem = await vi.waitFor(() => {
      const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.includes('Remove shortcut'))
      expect(found).toBeDefined()
      return found!
    })
    removeItem.focus()
    await userEvent.keyboard('{Enter}')

    await vi.waitFor(() => {
      expect(host!.querySelector('[data-pin-key="workspace:b"]')).toBeNull()
      expect(document.activeElement).toBe(host!.querySelector('[data-pin-key="workspace:c"]'))
    })
  })
})
