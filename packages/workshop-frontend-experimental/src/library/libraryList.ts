import { createElement } from 'react'
import type { BlueprintOutput, OutputSummary } from '@gadgets/workshop-shared/api'
import { type ListFilter, type ListOrder, type ListViewSpec, groupByName, groupByTime } from '@gadgets/ui'
import { FormatIcon } from '@/components/FormatIcon'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import type { WorkspaceLooksById } from '@/workspaces/useWorkspaceLooks'
import { workspaceLabel } from '@/workspaces/workspaceLabel'
import { workspaceTitle } from '@/workspaces/workspaceList'

/** An order the Library page can be put in. */
export type LibraryOrder = ListOrder<OutputSummary> & {
  /** The time an output is listed with in this order: the one it is ordered by, if it is by one. */
  at: (output: OutputSummary) => Date
}

/** What an output made as no format is: an app. */
export const APP: BlueprintOutput = { id: 'app', noun: 'App', plural: 'Apps', icon: 'appWindow' }

/** What an output is called where it is listed. */
export const outputTitle = ({ title }: { title: string }) => title || 'Untitled'

/** Tells an output from every other, across workspaces. */
export const outputKey = ({ workspaceId, workpieceId }: Pick<OutputSummary, 'workspaceId' | 'workpieceId'>) => `${workspaceId}/${workpieceId}`

/** What an output is: the format it was made as, or an app. */
const outputType = ({ output }: OutputSummary): BlueprintOutput => output ?? APP

/** The workspace an output is in, as a workspace is called where it is listed. */
const outputWorkspaceTitle = ({ workspaceTitle: title }: OutputSummary) => workspaceTitle({ title })

/** The workspace an output is in, as it is drawn (`looks`) and called where workspaces are listed. */
export const outputWorkspace = (output: OutputSummary, looks: WorkspaceLooksById = {}) => ({
  title: outputWorkspaceTitle(output),
  label: workspaceLabel(output.workspaceTitle),
  ...looks[output.workspaceId],
})

/**
 * What there is to say of an output under its title, on one line: what it is, the workspace it is
 * in unless that is left out (`workspace`), and whose that is when it is somebody else's.
 */
export const outputDetail = (output: OutputSummary, { workspace = true }: { workspace?: boolean } = {}) =>
  [outputType(output).noun, workspace && outputWorkspaceTitle(output), output.owner && `Shared by ${output.owner.name}`].filter(Boolean).join(' · ')

type LibraryTypeEntry = BlueprintOutput & {
  /** True only for unformatted custom apps (`output === undefined`), distinct from a declared format whose id is `"app"`. */
  isApp?: boolean
  /** Unique filter/group key (`"app"` for custom apps; `"format:app"` if a declared format also chose `"app"`). */
  typeKey: string
}

const matchesLibraryType = (output: OutputSummary, entry: LibraryTypeEntry) =>
  entry.isApp ? output.output === undefined : output.output?.id === entry.id

/**
 * The types the library has, each once: apps, then the formats the deployment offers (`formats`),
 * in its order, whether or not anything has been made as one, then whatever else `outputs` were
 * made as, such as a format that is no longer offered.
 */
const libraryTypes = (outputs: OutputSummary[], formats: BlueprintOutput[]): LibraryTypeEntry[] => {
  const types = new Map<string, LibraryTypeEntry>([['app', { ...APP, isApp: true, typeKey: APP.id }]])
  for (const type of [...formats, ...outputs.flatMap(({ output }) => (output ? [output] : []))]) {
    const key = `format:${type.id}`
    if (!types.has(key)) {
      types.set(key, { ...type, typeKey: type.id === APP.id ? key : type.id })
    }
  }
  return [...types.values()]
}

const latestFirst = (outputs: OutputSummary[], at: (output: OutputSummary) => Date) => outputs.toSorted((a, b) => at(b).getTime() - at(a).getTime())

/** Latest first, in stretches of time as fine as there are enough outputs for. */
const byTime = (id: string, label: string, at: (output: OutputSummary) => Date): LibraryOrder => ({
  id,
  label,
  at,
  arrange: (outputs, enough) => groupByTime(latestFirst(outputs, at).map((output) => ({ value: output, at: at(output) })), new Date(), enough),
})

/**
 * Under what they are, in the order of `types`, the latest active first within each. A type is a
 * group of its own however few it has: folded into its neighbour it would say nothing of either.
 */
const byType = (types: LibraryTypeEntry[]): LibraryOrder => ({
  id: 'type',
  label: 'Type',
  at: ({ lastActive }) => lastActive,
  arrange: (outputs) =>
    types
      .map((entry) => ({
        key: entry.typeKey,
        label: entry.plural,
        entries: latestFirst(outputs.filter((output) => matchesLibraryType(output, entry)), ({ lastActive }) => lastActive).map((value) => ({ value })),
      }))
      .filter(({ entries }) => entries.length > 0),
})

/** A filter for each type, once there is more than one to choose between. */
const typeFilters = (types: LibraryTypeEntry[]): ListFilter<OutputSummary>[] =>
  types.length < 2
    ? []
    : types.map((entry) => ({
        id: `type:${entry.typeKey}`,
        label: entry.plural,
        facet: 'type',
        icon: createElement(FormatIcon, { name: entry.icon, className: 'size-4' }),
        test: (output) => matchesLibraryType(output, entry),
      }))

const OWNER_FILTERS: ListFilter<OutputSummary>[] = [
  // Whose it is: an output with an owner is in somebody else's workspace.
  { id: 'mine', label: 'Mine', facet: 'owner', test: ({ owner }) => owner === undefined },
  { id: 'shared', label: 'Shared with me', facet: 'owner', test: ({ owner }) => owner !== undefined },
]

/** A filter for each workspace the outputs are in, by title, once they are in more than one, with its icon as it is drawn (`looks`). */
const workspaceFilters = (outputs: OutputSummary[], looks: WorkspaceLooksById): ListFilter<OutputSummary>[] => {
  const workspaces = new Map(outputs.map((output) => [output.workspaceId, output]))
  if (workspaces.size < 2) return []
  return [...workspaces]
    .map(([id, output]) => ({ id, title: outputWorkspaceTitle(output), label: workspaceLabel(output.workspaceTitle) }))
    .toSorted((a, b) => a.title.localeCompare(b.title))
    .map(({ id, title, label }): ListFilter<OutputSummary> => ({
      id: `workspace:${id}`,
      label: title,
      facet: 'workspace',
      icon: createElement(WorkspaceIcon, { label, ...looks[id], small: true }),
      test: ({ workspaceId }) => workspaceId === id,
    }))
}

/** What a library search looks for on an output besides its title: kind, workspace and owner. */
export const outputSecondarySearchText = (output: OutputSummary) => {
  const { noun, plural } = outputType(output)
  return [noun, plural, outputWorkspaceTitle(output), output.owner?.name].filter(Boolean).join(' ')
}

/** What a library search looks for on an output: its title, kind, workspace and owner. */
export const outputSearchText = (output: OutputSummary) =>
  [outputTitle(output), outputSecondarySearchText(output)].filter(Boolean).join(' ')

const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const words = (text: string) => plain(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean)

/**
 * Scores how well an item's `title` and `secondary` text match `query` (`0` = no match).
 * Title matches outrank secondary metadata (type, workspace, owner, description) so mixed
 * Apps, Outputs, and Automations rank by accuracy rather than category.
 */
export const libraryMatchScore = (query: string, title: string, secondary = ''): number => {
  const normalizedQuery = plain(query).trim()
  if (!normalizedQuery) return 0
  const terms = normalizedQuery.split(/\s+/)
  const normalizedTitle = plain(title)
  const normalizedSecondary = plain(secondary)
  const titleWords = words(title)
  const secondaryWords = words(secondary)

  let score = 0
  for (const term of terms) {
    if (titleWords.some((word) => word === term)) score += 12
    else if (normalizedTitle.startsWith(term)) score += 10
    else if (titleWords.some((word) => word.startsWith(term))) score += 8
    else if (normalizedTitle.includes(term)) score += 5
    else if (secondaryWords.some((word) => word.startsWith(term))) score += 2
    else if (normalizedSecondary.includes(term)) score += 1
    else return 0
  }

  if (normalizedTitle === normalizedQuery) score += 100
  else if (normalizedTitle.startsWith(normalizedQuery)) score += 20
  else if (normalizedTitle.includes(normalizedQuery)) score += 10
  return score
}

/**
 * How the Library page can be ordered, narrowed and searched: by when, by title, by what an output
 * is (see `libraryTypes`, which `formats` are for), by whose it is, and by the workspace it is in,
 * each under its own icon (`looks`).
 */
export const libraryList = (
  outputs: OutputSummary[],
  formats: BlueprintOutput[],
  looks: WorkspaceLooksById = {},
): ListViewSpec<OutputSummary, LibraryOrder> => {
  const types = libraryTypes(outputs, formats)
  return {
    orders: [
      byTime('active', 'Last active', ({ lastActive }) => lastActive),
      byTime('created', 'Date created', ({ created }) => created),
      { id: 'name', label: 'Name', at: ({ lastActive }) => lastActive, arrange: (all, enough) => groupByName(all, outputTitle, enough) },
      byType(types),
    ],
    filters: [
      ...OWNER_FILTERS,
      ...typeFilters(types),
      ...workspaceFilters(outputs, looks),
    ],
    // Both are as many as the deployment and the user have made them, so each has a menu of its own.
    facetMenus: { type: 'Type', workspace: 'Workspace' },
    startsAs: 'cards',
    searchText: outputSearchText,
  }
}
