/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import '@/styles.css'
import { PinnedWorkspaces, type PinnedTile } from './PinnedWorkspaces'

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

const mount = (compact: boolean) => {
  host = document.createElement('div')
  // As wide as the sidebar's list at the width it starts with.
  host.style.cssText = 'width: 256px;'
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(<PinnedWorkspaces tiles={TILES} compact={compact} onSelect={() => {}} />)
  return host
}

const tilesIn = async (container: HTMLElement) => vi.waitFor(() => {
  const found = [...container.querySelectorAll<HTMLElement>('[data-pin-key]')]
  expect(found).toHaveLength(TILES.length)
  return found
})

const linesOf = (tiles: HTMLElement[]) => new Set(tiles.map((tile) => Math.round(tile.getBoundingClientRect().top))).size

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
})
