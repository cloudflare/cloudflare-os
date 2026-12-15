/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import '@/styles.css'
import { PinnedWorkspaces, type PinnedTile, type PinnedWorkspacesProps } from './PinnedWorkspaces'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const TILES: PinnedTile[] = [
  { kind: 'workspace', workspace: { id: 'roadmap', title: 'Roadmap', workspaceLabel: 'RM', unread: true } },
  { kind: 'app', app: { id: 'app:usage', title: 'Weekly usage' } },
  { kind: 'workspace', workspace: { id: 'notes', title: 'Personal notes', workspaceLabel: 'PN' } },
  { kind: 'workspace', workspace: { id: 'film', title: 'Launch film', workspaceLabel: 'LF' } },
  { kind: 'app', app: { id: 'app:notes', title: 'Release notes' } },
  { kind: 'workspace', workspace: { id: 'oncall', title: 'On-call', workspaceLabel: 'OC' } },
]

const TITLES = TILES.map((tile) => (tile.kind === 'workspace' ? tile.workspace.title : tile.app.title))

type Props = Partial<PinnedWorkspacesProps>

const mountWith = (props: Props) => {
  const container = document.createElement('div')
  host = container
  // As wide as the sidebar's list at the width it starts with, and under room for a tooltip, as it is under the sidebar's header.
  container.style.cssText = 'width: 256px; margin-top: 80px;'
  document.body.appendChild(container)
  root = createRoot(container)
  const render = (next: Props) => root!.render(<PinnedWorkspaces tiles={TILES} onSelect={() => {}} {...next} />)
  render(props)
  return { container, render }
}

const mount = (compact: boolean) => mountWith({ compact }).container

const tilesIn = async (container: HTMLElement) => vi.waitFor(() => {
  const found = [...container.querySelectorAll<HTMLElement>('[data-pin-key]')]
  expect(found).toHaveLength(TILES.length)
  return found
})

const linesOf = (tiles: HTMLElement[]) => new Set(tiles.map((tile) => Math.round(tile.getBoundingClientRect().top))).size

/** What the tooltip that is open says. */
const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent

describe('PinnedWorkspaces', () => {
  it('shows each tile’s title under its icon, three to a line', async () => {
    const tiles = await tilesIn(mount(false))
    expect(tiles.map((tile, index) => tile.textContent.includes(TITLES[index]!))).toEqual(TITLES.map(() => true))
    expect(linesOf(tiles)).toBe(2)
  })

  it('compact, fits the tiles in one line as icons alone that keep their names', async () => {
    const tiles = await tilesIn(mount(true))
    expect(tiles.map((tile, index) => tile.textContent.includes(TITLES[index]!))).toEqual(TITLES.map(() => false))
    expect(tiles.map((tile) => tile.getAttribute('aria-label'))).toEqual(['Roadmap, unread', 'Weekly usage', 'Personal notes', 'Launch film', 'Release notes', 'On-call'])
    expect(linesOf(tiles)).toBe(1)
  })

  it('compact, names a tile at once when it is pointed at', async () => {
    const tiles = await tilesIn(mount(true))
    await userEvent.hover(tiles[1]!)
    await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Weekly usage'))
  })

  it('compact, does not name a tile that something is dragged over', async () => {
    const tiles = await tilesIn(mountWith({ compact: true, dragging: true }).container)
    await userEvent.hover(tiles[1]!)
    // Long enough for one with no wait to have shown.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(document.querySelector('[role="tooltip"]')).toBeNull()
  })

  it('redraws the selection with a compact tile’s corners when made compact, keeping its tiles', async () => {
    const { container, render } = mountWith({ selectedKey: 'app:usage' })
    const tiles = await tilesIn(container)
    const selection = () => [...container.querySelectorAll<HTMLElement>('[data-pin-drop] div[aria-hidden="true"]')].find((surface) => surface.offsetHeight > 0)
    await vi.waitFor(() => expect(selection()?.offsetWidth).toBeGreaterThan(40))
    tiles[1]!.focus()

    render({ selectedKey: 'app:usage', compact: true })
    await vi.waitFor(() => {
      expect(selection()?.offsetWidth).toBe(40)
      expect(getComputedStyle(selection()!).borderTopLeftRadius).toBe('12px')
    })
    expect(document.activeElement).toBe(tiles[1])
  })

  it('compact, lets the tile above be pointed at and opened through the tooltip of the one under it', async () => {
    // Two lines of compact tiles: the second line's tooltips open over the first.
    const more: PinnedTile[] = Array.from({ length: 6 }, (_, index) => ({ kind: 'app', app: { id: `app:more-${index}`, title: `Gadget ${index}` } }))
    const opened: string[] = []
    const { container } = mountWith({ compact: true, tiles: [...TILES, ...more], onSelect: (tile) => opened.push(tile.kind === 'app' ? tile.app.title : tile.workspace.title) })
    const tiles = await vi.waitFor(() => {
      const found = [...container.querySelectorAll<HTMLElement>('[data-pin-key]')]
      expect(found).toHaveLength(12)
      return found
    })
    await userEvent.hover(tiles[7]!)
    await vi.waitFor(() => expect(tooltip()).toBe('Gadget 1'))

    // It is over the tile above, as it is under the sidebar's header, where there is room for it.
    const over = tiles[1]!.getBoundingClientRect()
    const tip = document.querySelector('[role="tooltip"]')!.getBoundingClientRect()
    expect(tip.top).toBeLessThan(over.bottom)
    expect(tip.bottom).toBeGreaterThan(over.top)
    // What is under the pointer there is still the tile, not the tooltip.
    const x = over.left + over.width / 2
    const y = Math.max(tip.top, over.top) + 2
    expect(tiles[1]!.contains(document.elementFromPoint(x, y))).toBe(true)

    // Straight up, through where that tooltip is.
    await userEvent.click(tiles[1]!)
    expect(opened).toEqual(['Weekly usage'])
  })
})
