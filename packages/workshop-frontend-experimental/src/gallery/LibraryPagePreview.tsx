import { useState } from 'react'
import { Switch, matchesSearch, useListView } from '@gadgets/ui'
import { automationList, type ListedAutomation } from '@/automations/automationList'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { mayChange, NO_EDITS, withDeletion, withEdits, withRename } from '@/library/libraryEdits'
import { libraryList, outputKey, outputTitle } from '@/library/libraryList'
import { withStar } from '@/library/libraryStars'
import { APPS_TAB, LibraryView } from '@/library/LibraryView'
import { workspaceLabel } from '@/workspaces/workspaceLabel'
import { FORMATS, PREVIEW_LOOKS, previewOutputs } from './LibraryListPreview'
import { useReport } from './previewState'
import { Section } from './Section'

const previewAutomations = (): ListedAutomation[] => [
  {
    key: 'w1:1',
    workspaceId: 'w1',
    workspaceTitle: 'Operations',
    gadgetTitle: 'Morning brief',
    hook: {
      id: 1,
      gatekeeperId: 10,
      gadgetId: 1,
      enabled: true,
      resourceTitle: 'Every weekday at 9:00 AM',
      description: { title: 'Morning brief', description: 'Summarize overnight inbox messages and post a brief.' },
    },
  },
  {
    key: 'w2:2',
    workspaceId: 'w2',
    workspaceTitle: 'Engineering',
    gadgetTitle: 'Issue triage',
    hook: {
      id: 2,
      gatekeeperId: 11,
      gadgetId: 2,
      enabled: false,
      resourceTitle: 'GitHub · cloudflare/workshop',
      description: { title: 'Label new issues', description: 'Tag incoming issues and suggest an owner.' },
    },
  },
]

/** The whole Library page, over fake outputs and automations. */
export const LibraryPagePreview = () => {
  const { report, say } = useReport()
  const [now] = useState(() => Date.now())
  const [outputs] = useState(() => previewOutputs(now))
  const [automations, setAutomations] = useState(() => previewAutomations())
  const [empty, setEmpty] = useState(false)
  const [tab, setTab] = useState<string>(APPS_TAB)
  const [edits, setEdits] = useState(NO_EDITS)
  const all = empty ? [] : withEdits(outputs, edits)
  const shownAutomations = empty ? [] : automations
  const [stars, setStars] = useState(() => [outputs[4], outputs[0], outputs[8]].map(outputKey))
  const waiting = new Map([[outputKey(outputs[3]), 2], [outputKey(outputs[8]), 1]])
  const list = useListView('gallery-library-page', libraryList(all, FORMATS, PREVIEW_LOOKS))
  const automationsSpec = automationList(shownAutomations, PREVIEW_LOOKS)
  const automationsList = useListView('gallery-library-automations', automationsSpec)
  const searchValue = list.controls.search.value
  const setSearchValue = (next: string) => {
    list.controls.search.onChange(next)
    automationsList.controls.search.onChange(next)
  }

  const automationRowOf = (each: ListedAutomation) => ({
    title: each.hook.description.title,
    description: each.hook.description.description || undefined,
    resource: each.hook.resourceTitle ? { title: each.hook.resourceTitle } : undefined,
    gadget: { title: each.gadgetTitle ?? 'its gadget', href: `#${each.key}`, onOpen: () => say(`open ${each.gadgetTitle ?? 'gadget'}`) },
    workspace: {
      title: each.workspaceTitle,
      icon: <WorkspaceIcon label={workspaceLabel(each.workspaceTitle)} {...PREVIEW_LOOKS[each.workspaceId]} small />,
      href: `#${each.workspaceId}`,
      onOpen: () => say(`open ${each.workspaceTitle}`),
    },
    enabled: each.hook.enabled,
    onEnabledChange: (enabled: boolean) => {
      setAutomations((current) => current.map((item) => (item.key === each.key ? { ...item, hook: { ...item.hook, enabled } } : item)))
      say(`turned ${each.hook.description.title} ${enabled ? 'on' : 'off'}`)
    },
    onDelete: () => {
      setAutomations((current) => current.filter((item) => item.key !== each.key))
      say(`deleted ${each.hook.description.title}`)
    },
  })

  const automationGroups = automationsList.arrange(automationsList.narrow(shownAutomations)).map(({ key, label, entries }) => ({
    key,
    label,
    rows: entries.map(({ value }) => ({ key: value.key, row: automationRowOf(value) })),
  }))

  const searching = searchValue.trim() !== ''
  const automationSearchMatchCount = searching
    ? shownAutomations.filter((item) => matchesSearch(automationsSpec.searchText(item), searchValue)).length
    : 0

  return (
    <Section title="LibraryView (the Library page: Apps, Outputs, and Automations with page-wide search, New menu, and labeled Filter, Sort and View controls)">
      <div className="flex w-full flex-col gap-3">
        <Switch label="An empty library" checked={empty} onCheckedChange={setEmpty} />
        <div data-preview="library" className="relative left-1/2 flex h-[56rem] w-[min(60rem,100vw-4rem)] shrink-0 -translate-x-1/2 rounded-3xl bg-kumo-base ring-1 ring-kumo-line">
          <LibraryView
            tab={tab}
            onTabChange={setTab}
            library={{ status: 'ready', outputs: all }}
            list={list}
            formats={FORMATS}
            stars={stars}
            onStarredChange={(output, on) => setStars((current) => withStar(current, outputKey(output), on))}
            waitingOf={(output) => waiting.get(outputKey(output)) ?? 0}
            onOpenOutput={(output) => say(`open ${outputTitle(output)}`)}
            outputHref={(output) => `#${outputKey(output)}`}
            onOpenWorkspace={(output) => say(`open the workspace ${output.workspaceTitle || 'Untitled'}`)}
            workspaceHref={(output) => `#${output.workspaceId}`}
            onNew={(format) => say(`new ${format?.noun.toLowerCase() ?? 'chat'}`)}
            onExplore={() => say('explore the templates')}
            looks={PREVIEW_LOOKS}
            me={{ name: 'Ada Lovelace' }}
            searchValue={searchValue}
            onSearchChange={setSearchValue}
            actionsOf={(output) => mayChange(output) ? {
              onRename: (title) => {
                setEdits((current) => withRename(current, outputs.find((each) => outputKey(each) === outputKey(output)) ?? output, title))
                say(`renamed ${outputTitle(output)} to ${title}`)
              },
              onInvite: () => say(`invite people to ${outputTitle(output)}`),
              onOpenSettings: () => say(`open the settings of ${outputTitle(output)}`),
              onDelete: () => {
                setEdits((current) => withDeletion(current, output))
                say(`deleted ${outputTitle(output)}`)
              },
            } : undefined}
            automations={{
              status: 'ready',
              total: shownAutomations.length,
              groups: automationGroups,
              searchMatchCount: automationSearchMatchCount,
              controls: automationsList.controls,
              onShowAll: () => {
                automationsList.showAll()
                list.controls.search.onChange('')
              },
              onTry: (prompt) => say(`try prompt “${prompt}”`),
              onAdd: () => say('new automation'),
            }}
          />
        </div>
        <p role="status" className="text-sm text-kumo-subtle">{report}</p>
      </div>
    </Section>
  )
}
