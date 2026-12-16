/* eslint-disable react/react-in-jsx-scope */
import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { BlueprintOutput, OutputSummary } from '@gadgets/workshop-shared/api'
import { matchesSearch, useListView } from '@gadgets/ui'
import { automationList, type ListedAutomation } from '@/automations/automationList'
import '@/styles.css'
import { libraryList } from './libraryList'
import { APPS_TAB, AUTOMATIONS_TAB, LibraryView } from './LibraryView'

let host: HTMLDivElement | undefined
let root: Root | undefined
let mountId = 0

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const FORMATS: BlueprintOutput[] = [
  { id: 'doc', noun: 'Document', plural: 'Documents', icon: 'fileText' },
]

const OUTPUTS: OutputSummary[] = [
  {
    workspaceId: 'w1',
    workpieceId: 1,
    title: 'Expense Tracker',
    workspaceTitle: 'Finance',
    created: new Date('2026-12-15T10:00:00Z'),
    lastActive: new Date('2026-12-16T10:00:00Z'),
  },
  {
    workspaceId: 'w1',
    workpieceId: 2,
    title: 'Morning Notes',
    output: FORMATS[0],
    workspaceTitle: 'Finance',
    created: new Date('2026-12-15T11:00:00Z'),
    lastActive: new Date('2026-12-16T09:00:00Z'),
  },
]

const AUTOMATIONS: ListedAutomation[] = [
  {
    key: 'w1:1',
    workspaceId: 'w1',
    workspaceTitle: 'Finance',
    gadgetTitle: 'Expense Tracker',
    hook: {
      id: 1,
      gatekeeperId: 10,
      gadgetId: 1,
      enabled: true,
      resourceTitle: 'Every weekday at 9:00 AM',
      description: { title: 'Morning digest', description: 'Post daily spend summary.' },
    },
  },
]

type HarnessProps = {
  id: number
  initialTab?: string
  initialSearch?: string
  outputsOverride?: OutputSummary[]
  emptyAutomations?: boolean
  loadingFeeds?: boolean
  catchingUp?: boolean
  libraryError?: { message: string; retry: () => void }
  automationsError?: { message: string; retry: () => void }
  waitingByWorkpiece?: Record<number, number>
  onRename?: (output: OutputSummary, title: string) => void
  noOutputsOrFormats?: boolean
  onTryAutomation?: (prompt: string) => void
  onAddAutomation?: () => void
}

const Harness = ({
  id,
  initialTab = APPS_TAB,
  initialSearch = '',
  outputsOverride,
  emptyAutomations = false,
  loadingFeeds = false,
  catchingUp = false,
  libraryError,
  automationsError,
  waitingByWorkpiece,
  onRename,
  noOutputsOrFormats = false,
  onTryAutomation = () => {},
  onAddAutomation = () => {},
}: HarnessProps) => {
  const [tab, setTab] = useState(initialTab)
  const outputs = outputsOverride ?? (noOutputsOrFormats ? OUTPUTS.filter((o) => !o.output) : OUTPUTS)
  const formats = noOutputsOrFormats ? [] : FORMATS
  const automations = emptyAutomations ? [] : AUTOMATIONS
  const list = useListView(`test-library-${id}`, { ...libraryList(outputs, formats), startsSearchedFor: initialSearch })
  const automationsSpec = automationList(automations)
  const automationsList = useListView(`test-automations-${id}`, { ...automationsSpec, startsSearchedFor: initialSearch })
  const searchValue = list.controls.search.value
  const setSearchValue = (next: string) => {
    list.controls.search.onChange(next)
    automationsList.controls.search.onChange(next)
  }

  const automationRowOf = (each: ListedAutomation) => ({
    title: each.hook.description.title,
    description: each.hook.description.description,
    resource: { title: each.hook.resourceTitle ?? '' },
    gadget: { title: each.gadgetTitle ?? 'its gadget', href: '#g', onOpen: () => {} },
    workspace: { title: each.workspaceTitle, icon: <span />, href: '#w', onOpen: () => {} },
    enabled: each.hook.enabled,
  })

  const searching = searchValue.trim() !== ''
  const automationSearchMatchCount = searching
    ? automations.filter((item) => matchesSearch(automationsSpec.searchText(item), searchValue)).length
    : 0

  return (
    <LibraryView
      tab={tab}
      onTabChange={setTab}
      library={loadingFeeds ? { status: 'loading' } : libraryError ? { status: 'failed', ...libraryError } : { status: 'ready', outputs }}
      catchingUp={catchingUp}
      list={list}
      formats={formats}
      stars={[]}
      onStarredChange={() => {}}
      waitingOf={waitingByWorkpiece ? (output) => waitingByWorkpiece[output.workpieceId] ?? 0 : undefined}
      actionsOf={onRename ? (output) => ({ onRename: (next) => onRename(output, next) }) : undefined}
      onOpenOutput={() => {}}
      onOpenWorkspace={() => {}}
      onNew={() => {}}
      onExplore={() => {}}
      searchValue={searchValue}
      onSearchChange={setSearchValue}
      automations={{
        status: loadingFeeds ? 'loading' : automationsError ? 'failed' : 'ready',
        error: automationsError,
        total: automations.length,
        groups: automationsList.arrange(automationsList.narrow(automations)).map(({ key, label, entries }) => ({
          key,
          label,
          rows: entries.map(({ value }) => ({ key: value.key, row: automationRowOf(value) })),
        })),
        searchMatchCount: automationSearchMatchCount,
        controls: automationsList.controls,
        onShowAll: () => {
          automationsList.showAll()
          list.controls.search.onChange('')
        },
        onTry: onTryAutomation,
        onAdd: onAddAutomation,
      }}
    />
  )
}

const mount = async (props: Omit<HarnessProps, 'id'> = {}) => {
  await page.viewport(1280, 900)
  localStorage.clear()
  host = document.createElement('div')
  host.style.cssText = 'height: 900px; display: flex; flex-direction: column;'
  document.body.append(host)
  root = createRoot(host)
  const id = ++mountId
  root.render(<Harness id={id} {...props} />)
  await vi.waitFor(() => expect(host!.querySelector('h1')?.textContent).toContain('Library'))
  return host
}

describe('LibraryView', () => {
  it('separates Apps, Outputs, and Automations tabs, narrows the active tab on search with live counts on every tab, and jumps across matching tabs', async () => {
    const container = await mount()

    // Fixed tabs: Apps, Outputs, Automations (no All tab).
    const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((el) => el.textContent?.trim())
    expect(tabs).toEqual(['Apps', 'Outputs', 'Automations'])

    // Apps tab shows custom gadgets only (Expense Tracker), not formatted outputs (Morning Notes).
    expect(container.textContent).toContain('Expense Tracker')
    expect(container.textContent).not.toContain('Morning Notes')

    // Typing into the top Search bar keeps tabs + filters mounted, narrows the active tab,
    // shows live counts across all three tabs, and offers one-click jumps to matching tabs.
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!
    await userEvent.fill(searchInput, 'morning')
    await vi.waitFor(() => {
      const labels = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((el) => el.textContent?.trim())
      expect(labels).toEqual(['Apps0, 0 matches', 'Outputs1, 1 match', 'Automations1, 1 match'])
    })
    expect(container.textContent).toContain('No apps match')

    // Jump directly to Outputs while keeping the search query.
    const jumpOutputs = [...container.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.trim() === 'View 1 in Outputs')!
    await userEvent.click(jumpOutputs)
    await vi.waitFor(() => expect(container.textContent).toContain('Morning Notes'))
    expect(searchInput.value).toBe('morning')
    expect(container.querySelectorAll('[data-result]').length).toBe(1)

    // Switch to Automations tab with the search query preserved.
    const automationsTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent?.includes('Automations'))!
    await userEvent.click(automationsTab)
    await vi.waitFor(() => expect(container.textContent).toContain('Morning digest'))
    expect(searchInput.value).toBe('morning')

    // Clearing search removes the counts from tab labels.
    await userEvent.clear(searchInput)
    await vi.waitFor(() => {
      const labels = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((el) => el.textContent?.trim())
      expect(labels).toEqual(['Apps', 'Outputs', 'Automations'])
    })
  })

  it('shows empty state with examples on Automations tab when none exist', async () => {
    const onTryAutomation = vi.fn<(prompt: string) => void>()
    const container = await mount({ initialTab: AUTOMATIONS_TAB, emptyAutomations: true, onTryAutomation })

    await vi.waitFor(() => expect(container.textContent).toContain('Nothing runs by itself yet'))
    const exampleBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.includes('Every weekday at 9 AM'))!
    await userEvent.click(exampleBtn)
    expect(onTryAutomation).toHaveBeenCalledTimes(1)
  })

  it('keeps Outputs mounted when empty (preserving tab focus via keyboard), handles loading/backfill, and surfaces failures', async () => {
    const container = await mount({ initialTab: APPS_TAB, noOutputsOrFormats: true })
    const appsTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent?.trim() === 'Apps')!
    appsTab.focus()
    await userEvent.keyboard('{ArrowRight}{Enter}')
    await vi.waitFor(() => expect(container.textContent).toContain('No outputs yet'))
    const outputsTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent?.trim() === 'Outputs')!
    expect(document.activeElement).toBe(outputsTab)

    root?.unmount()
    host?.remove()

    const loadingContainer = await mount({ initialSearch: 'missing', emptyAutomations: true, loadingFeeds: true })
    await vi.waitFor(() => expect(loadingContainer.textContent).toContain('Loading the library…'))
    expect(loadingContainer.textContent).not.toContain('No apps match')

    root?.unmount()
    host?.remove()

    const partialContainer = await mount({ initialSearch: 'missing', outputsOverride: [], emptyAutomations: true, catchingUp: true })
    await vi.waitFor(() => expect(partialContainer.textContent).toContain('Loading the library…'))
    expect(partialContainer.textContent).not.toContain('No apps match')

    root?.unmount()
    host?.remove()

    const retry = vi.fn<() => void>()
    const failedContainer = await mount({
      initialSearch: 'unmatched-term',
      emptyAutomations: true,
      libraryError: { message: 'Library unavailable', retry },
    })
    await vi.waitFor(() => expect(failedContainer.textContent).toContain('Couldn’t load the library: Library unavailable'))
    expect(failedContainer.textContent).not.toContain('No apps match')
    const retryBtn = [...failedContainer.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.trim() === 'Try again')!
    await userEvent.click(retryBtn)
    expect(retry).toHaveBeenCalledTimes(1)

    root?.unmount()
    host?.remove()

    const automationsRetry = vi.fn<() => void>()
    const failedAutoContainer = await mount({
      initialTab: AUTOMATIONS_TAB,
      initialSearch: 'unmatched-term',
      emptyAutomations: true,
      automationsError: { message: 'Hooks unavailable', retry: automationsRetry },
    })
    await vi.waitFor(() => expect(failedAutoContainer.textContent).toContain('Couldn’t load automations: Hooks unavailable'))
    const autoRetryBtn = [...failedAutoContainer.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.trim() === 'Try again')!
    await userEvent.click(autoRetryBtn)
    expect(automationsRetry).toHaveBeenCalledTimes(1)
  })

  it('shows per-tab waiting counts, switches Grid to List via ViewModeToggle ArrowDown, and glides SearchField over ViewModeToggle on Automations', async () => {
    const container = await mount({ waitingByWorkpiece: { 2: 3 } })
    const outputsTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent?.includes('Outputs'))!
    expect(outputsTab.textContent).toContain('3 waiting on you')

    // Switch Grid -> List with ArrowDown on the Outputs tab and verify Needs you heading stays visible.
    await userEvent.click(outputsTab)
    await vi.waitFor(() => expect(container.textContent).toContain('Morning Notes'))
    const gridRadio = container.querySelector<HTMLButtonElement>('[role="radio"][data-mode="cards"]')!
    gridRadio.focus()
    await userEvent.keyboard('{ArrowDown}')
    const listRadio = container.querySelector<HTMLButtonElement>('[role="radio"][data-mode="list"]')!
    expect(listRadio.getAttribute('aria-checked')).toBe('true')
    const needsYouHeading = [...container.querySelectorAll('h2')].find((el) => el.textContent?.trim() === 'Needs you')!
    expect(needsYouHeading).toBeDefined()
    expect(needsYouHeading.className).not.toContain('sr-only')

    // Searching on Outputs keeps ViewModeToggle available; switching to Automations lets SearchField
    // grow out over ViewModeToggle while the toggle stays full-size and fades out.
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!
    const searchPill = searchInput.closest('label')!
    const toggle = container.querySelector<HTMLElement>('[role="radiogroup"]')!
    await userEvent.fill(searchInput, 'morning')
    expect(toggle.closest('[inert]')).toBeNull()

    const widthBefore = searchPill.getBoundingClientRect().width
    const toggleWidthBefore = toggle.getBoundingClientRect().width
    const automationsTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent?.includes('Automations'))!
    await userEvent.click(automationsTab)
    await vi.waitFor(() => {
      expect(toggle.closest('[inert]')).not.toBeNull()
      expect(searchPill.getBoundingClientRect().width).toBeGreaterThan(widthBefore + 40)
    })
    expect(toggle.getBoundingClientRect().width).toBeCloseTo(toggleWidthBefore, 0)
  })

  it('renders Outputs as larger preview cards with workspace badge and type subtitle while Apps stay compact icon tiles', async () => {
    const container = await mount({ initialTab: APPS_TAB })
    // Apps tab uses compact icon tiles (no separate "Open <workspace>" badge link).
    expect(container.querySelector('[aria-label="Open Finance"]')).toBeNull()

    const outputsTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent?.includes('Outputs'))!
    await userEvent.click(outputsTab)
    await vi.waitFor(() => expect(container.textContent).toContain('Morning Notes'))
    // Outputs tab uses the larger preview cards with workspace badge, workspace in accessible name, and plain type subtitle.
    expect(container.querySelector('[aria-label="Open Finance"]')).not.toBeNull()
    expect(container.querySelector('[data-result][aria-label="Morning Notes, Finance"]')).not.toBeNull()
    expect(container.querySelector('[role="img"][aria-label="Document"]')).toBeNull()
    expect(container.textContent).toContain('Document')
    expect(container.textContent).not.toContain('hours ago')
  })

  it('keeps the search field visible when searching an empty library on desktop and narrow screens', async () => {
    const container = await mount({
      initialTab: AUTOMATIONS_TAB,
      initialSearch: 'budget',
      outputsOverride: [],
      emptyAutomations: true,
    })
    const desktopSearch = container.querySelector<HTMLInputElement>('input[type="search"]')
    expect(desktopSearch?.value).toBe('budget')

    await page.viewport(390, 844)
    await vi.waitFor(() => {
      const mobileSearch = container.querySelector<HTMLInputElement>('input[type="search"]')
      expect(mobileSearch?.value).toBe('budget')
    })
  })

  it('keeps an in-progress row rename alive when an approval arrives in List view', async () => {
    const twoApps: OutputSummary[] = [
      OUTPUTS[0],
      {
        workspaceId: 'w1',
        workpieceId: 3,
        title: 'Invoice Hub',
        workspaceTitle: 'Finance',
        created: new Date('2026-12-15T09:00:00Z'),
        lastActive: new Date('2026-12-16T08:00:00Z'),
      },
    ]
    const renamed = vi.fn<(output: OutputSummary, title: string) => void>()
    const id = ++mountId
    await page.viewport(1280, 900)
    localStorage.clear()
    host = document.createElement('div')
    host.style.cssText = 'height: 900px; display: flex; flex-direction: column;'
    document.body.append(host)
    root = createRoot(host)
    root.render(<Harness id={id} initialTab={APPS_TAB} outputsOverride={twoApps} onRename={renamed} />)
    await vi.waitFor(() => expect(host!.textContent).toContain('Expense Tracker'))

    // Switch to List view.
    const listRadio = host.querySelector<HTMLButtonElement>('[role="radio"][data-mode="list"]')!
    await userEvent.click(listRadio)
    await vi.waitFor(() => expect(listRadio.getAttribute('aria-checked')).toBe('true'))

    // Start renaming Expense Tracker from its More menu (hovering the row reveals RowAction).
    const rowBtn = [...host.querySelectorAll<HTMLButtonElement>('[data-result]')].find((el) => el.textContent?.includes('Expense Tracker'))!
    await userEvent.hover(rowBtn)
    const moreBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More for Expense Tracker"]')!
    await userEvent.click(moreBtn)
    const renameItem = await vi.waitFor(() => {
      const el = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === 'Rename')
      expect(el).toBeDefined()
      return el!
    })
    await userEvent.click(renameItem)
    const titleInput = await vi.waitFor(() => {
      const input = host!.querySelector<HTMLInputElement>('input[aria-label="Title"]')
      expect(input).not.toBeNull()
      return input!
    })
    await userEvent.fill(titleInput, 'Budget Tracker')

    // Now an approval arrives on the other app (Invoice Hub), creating the visible Needs you group.
    root.render(<Harness id={id} initialTab={APPS_TAB} outputsOverride={twoApps} waitingByWorkpiece={{ 3: 1 }} onRename={renamed} />)
    await vi.waitFor(() => {
      const needsYou = [...host!.querySelectorAll('h2')].find((el) => el.textContent?.trim() === 'Needs you')
      expect(needsYou).toBeDefined()
      expect(needsYou!.className).not.toContain('sr-only')
    })

    // The in-progress rename input stayed mounted with the typed text and commits on Enter.
    const sameInput = host.querySelector<HTMLInputElement>('input[aria-label="Title"]')
    expect(sameInput).toBe(titleInput)
    expect(sameInput?.value).toBe('Budget Tracker')
    await userEvent.keyboard('{Enter}')
    await vi.waitFor(() => expect(renamed).toHaveBeenCalledWith(expect.objectContaining({ workpieceId: 1 }), 'Budget Tracker'))
  })
})
