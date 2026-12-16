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
  initialTab?: string
  initialSearch?: string
  emptyAutomations?: boolean
  loadingFeeds?: boolean
  catchingUp?: boolean
  libraryError?: { message: string; retry: () => void }
  noOutputsOrFormats?: boolean
  onTryAutomation?: (prompt: string) => void
  onAddAutomation?: () => void
}

const Harness = ({
  initialTab = APPS_TAB,
  initialSearch = '',
  emptyAutomations = false,
  loadingFeeds = false,
  catchingUp = false,
  libraryError,
  noOutputsOrFormats = false,
  onTryAutomation = () => {},
  onAddAutomation = () => {},
}: HarnessProps) => {
  const [tab, setTab] = useState(initialTab)
  const [searchValue, setSearchValue] = useState(initialSearch)
  const outputs = noOutputsOrFormats ? OUTPUTS.filter((o) => !o.output) : OUTPUTS
  const formats = noOutputsOrFormats ? [] : FORMATS
  const automations = emptyAutomations ? [] : AUTOMATIONS
  const list = useListView('test-library', libraryList(outputs, formats))
  const automationsSpec = automationList(automations)
  const automationsList = useListView('test-automations', automationsSpec)

  const automationRowOf = (each: ListedAutomation) => ({
    title: each.hook.description.title,
    description: each.hook.description.description,
    resource: { title: each.hook.resourceTitle ?? '' },
    gadget: { title: each.gadgetTitle ?? 'its gadget', href: '#g', onOpen: () => {} },
    workspace: { title: each.workspaceTitle, icon: <span />, href: '#w', onOpen: () => {} },
    enabled: each.hook.enabled,
  })

  const searching = searchValue.trim() !== ''
  const searchAutomations = searching
    ? automations.filter((item) => matchesSearch(automationsSpec.searchText(item), searchValue)).map((value) => ({ key: value.key, row: automationRowOf(value) }))
    : []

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
      onOpenOutput={() => {}}
      onOpenWorkspace={() => {}}
      onNew={() => {}}
      onExplore={() => {}}
      searchValue={searchValue}
      onSearchChange={setSearchValue}
      automations={{
        status: loadingFeeds ? 'loading' : 'ready',
        total: automations.length,
        groups: automationsList.arrange(automationsList.narrow(automations)).map(({ key, label, entries }) => ({
          key,
          label,
          rows: entries.map(({ value }) => ({ key: value.key, row: automationRowOf(value) })),
        })),
        searchRows: searchAutomations,
        controls: automationsList.controls,
        onShowAll: automationsList.showAll,
        onTry: onTryAutomation,
        onAdd: onAddAutomation,
      }}
    />
  )
}

const mount = async (props: HarnessProps = {}) => {
  await page.viewport(1280, 900)
  localStorage.clear()
  host = document.createElement('div')
  host.style.cssText = 'height: 900px; display: flex; flex-direction: column;'
  document.body.append(host)
  root = createRoot(host)
  root.render(<Harness {...props} />)
  await vi.waitFor(() => expect(host!.querySelector('h1')?.textContent).toContain('Library'))
  return host
}

describe('LibraryView', () => {
  it('separates Apps, Outputs, and Automations tabs and searches across all of them globally', async () => {
    const container = await mount()

    // Fixed tabs: Apps, Outputs, Automations (no All tab).
    const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((el) => el.textContent?.trim())
    expect(tabs).toEqual(['Apps', 'Outputs', 'Automations'])

    // Apps tab shows custom gadgets only (Expense Tracker), not formatted outputs (Morning Notes).
    expect(container.textContent).toContain('Expense Tracker')
    expect(container.textContent).not.toContain('Morning Notes')

    // Typing into the top Search bar searches across Outputs and Automations at once,
    // and marks all matching primary controls with data-result for keyboard navigation.
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!
    await userEvent.fill(searchInput, 'morning')
    await vi.waitFor(() => expect(container.textContent).toContain('2 results across Library'))
    expect(container.textContent).toContain('Morning Notes')
    expect(container.textContent).toContain('Morning digest')
    expect(container.textContent).not.toContain('Expense Tracker')
    expect(container.querySelectorAll('[data-result]').length).toBe(2)

    // Clearing search returns to the active tab view.
    await userEvent.clear(searchInput)
    await vi.waitFor(() => expect(container.querySelectorAll('[role="tab"]').length).toBe(3))

    // Clicking Automations tab focuses on automations.
    const automationsTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent?.trim() === 'Automations')!
    await userEvent.click(automationsTab)
    await vi.waitFor(() => expect(container.textContent).toContain('Morning digest'))
  })

  it('shows empty state with examples on Automations tab when none exist', async () => {
    const onTryAutomation = vi.fn<(prompt: string) => void>()
    const container = await mount({ initialTab: AUTOMATIONS_TAB, emptyAutomations: true, onTryAutomation })

    await vi.waitFor(() => expect(container.textContent).toContain('Nothing runs by itself yet'))
    const exampleBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.includes('Every weekday at 9 AM'))!
    await userEvent.click(exampleBtn)
    expect(onTryAutomation).toHaveBeenCalledTimes(1)
  })

  it('keeps Outputs mounted when empty, treats backfill as partial search, and surfaces failures', async () => {
    const container = await mount({ initialTab: 'outputs', noOutputsOrFormats: true })
    await vi.waitFor(() => expect(container.textContent).toContain('No outputs yet'))
    expect([...container.querySelectorAll('[role="tab"]')].map((el) => el.textContent?.trim())).toContain('Outputs')

    root?.unmount()
    host?.remove()

    const loadingContainer = await mount({ initialSearch: 'missing', emptyAutomations: true, loadingFeeds: true })
    await vi.waitFor(() => expect(loadingContainer.textContent).toContain('Searching Library…'))
    expect(loadingContainer.textContent).not.toContain('No matches across Library')

    root?.unmount()
    host?.remove()

    const partialContainer = await mount({ initialSearch: 'missing', emptyAutomations: true, catchingUp: true })
    await vi.waitFor(() => expect(partialContainer.textContent).toContain('Searching Library…'))
    expect(partialContainer.textContent).not.toContain('No matches across Library')

    root?.unmount()
    host?.remove()

    const retry = vi.fn<() => void>()
    const failedContainer = await mount({
      initialSearch: 'unmatched-term',
      emptyAutomations: true,
      libraryError: { message: 'Library unavailable', retry },
    })
    await vi.waitFor(() => expect(failedContainer.textContent).toContain('Search results incomplete'))
    expect(failedContainer.textContent).toContain('Couldn’t load apps and outputs: Library unavailable')
    expect(failedContainer.textContent).not.toContain('No matches across Library')
    const retryBtn = [...failedContainer.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.trim() === 'Try again')!
    await userEvent.click(retryBtn)
    expect(retry).toHaveBeenCalledTimes(1)
  })
})
