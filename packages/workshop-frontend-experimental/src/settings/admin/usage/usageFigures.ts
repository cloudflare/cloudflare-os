import {
  SUGGESTED_MODELS, type AdminUsageBlueprint, type AdminUsageConnectionSource, type AdminUsageCount, type AdminUsagePerson, type AdminUsagePurpose,
} from '@gadgets/workshop-shared/api'

/** What is shown where a figure is not known. */
export const UNKNOWN = '—'

const COUNT = new Intl.NumberFormat('en')
const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

/** A count, as a person reads one: 1,204. */
export const formatCount = (value: number) => COUNT.format(value)

/** A count kept short, for a column or a chart's axis: 842, 12.4K, 1.2M. */
export const formatCompactCount = (value: number) => COMPACT.format(value)

/**
 * Dollars to the precision they are read at: $0 for nothing, <$0.01 for less than a cent, cents
 * below a thousand ($0.42, $12.30, $812.05), whole dollars below ten thousand ($1,042), and three
 * figures from there ($12.3k, $142k, $1.23M).
 */
export const formatMoney = (dollars: number) => {
  if (dollars === 0) return '$0'
  const sign = dollars < 0 ? '−' : ''
  const size = Math.abs(dollars)
  if (size < 0.01) return `${sign}<$0.01`
  if (size < 999.995) return `${sign}$${size.toFixed(2)}`
  if (size < 9999.5) return `${sign}$${COUNT.format(Math.round(size))}`
  if (size < 999_500) return `${sign}$${threeFigures(size / 1000)}k`
  return `${sign}$${threeFigures(size / 1_000_000)}M`
}

// Three significant figures, without trailing zeros: 12.3, 142, 1.23.
const threeFigures = (value: number) => String(Number(value.toPrecision(3)))

/** `formatMoney`, or `UNKNOWN` for none. */
export const formatMaybeMoney = (dollars: number | undefined) => (dollars === undefined ? UNKNOWN : formatMoney(dollars))

/** Dollars for an axis, where the ticks are round: $0, $5, $2.5, $1k. */
export const formatAxisMoney = (dollars: number) => {
  if (dollars === 0) return '$0'
  if (dollars < 1) return `$${Number(dollars.toFixed(2))}`
  if (dollars < 1000) return `$${Number(dollars.toFixed(1))}`
  return formatMoney(dollars)
}

/** How a count moved from the window before, said without judging it. */
export type Change =
  | { kind: 'none' }
  /** Nothing before, something now: there is no percentage to give. */
  | { kind: 'new' }
  | { kind: 'percent'; percent: number }

/** How `count` moved from the window before: none where neither had any. */
export const changeOf = ({ value, previous }: AdminUsageCount): Change => {
  if (previous === 0) return value === 0 ? { kind: 'none' } : { kind: 'new' }
  return { kind: 'percent', percent: Math.round(((value - previous) / previous) * 100) }
}

/** A change in a few characters: +12%, −4%, 0%, New, or `UNKNOWN` where there was nothing either time. */
export const formatChange = (change: Change) => {
  if (change.kind === 'none') return UNKNOWN
  if (change.kind === 'new') return 'New'
  const { percent } = change
  return percent > 0 ? `+${formatCount(percent)}%` : percent < 0 ? `−${formatCount(-percent)}%` : '0%'
}

/** A change said in words, for whatever reads it out: "up 12% on the previous 30 days". */
export const describeChange = (change: Change, days: number) => {
  const before = `the previous ${days} ${days === 1 ? 'day' : 'days'}`
  if (change.kind === 'none') return `none in ${before} either`
  if (change.kind === 'new') return `none in ${before}`
  if (change.percent === 0) return `the same as ${before}`
  return `${change.percent > 0 ? 'up' : 'down'} ${formatCount(Math.abs(change.percent))}% on ${before}`
}

/** A part of a whole as a whole percentage, <1% for a sliver, or `UNKNOWN` of nothing: 82%. */
export const formatShare = (part: number, whole: number) => {
  if (whole <= 0) return UNKNOWN
  const percent = Math.round((part / whole) * 100)
  return percent === 0 && part > 0 ? '<1%' : `${percent}%`
}

/** What each purpose of spend is called. */
export const PURPOSE_NAMES: Record<AdminUsagePurpose, string> = {
  chat: 'Chats',
  automation: 'Automations',
  gadget: 'Gadgets',
  housekeeping: 'Housekeeping',
}

/** Where a connection's calls came from, as a person says it. */
export const SOURCE_NAMES: Record<AdminUsageConnectionSource, string> = {
  chat: 'Chats',
  agent: 'Agents',
  automation: 'Automations',
  gadget: 'Gadgets',
}

/** What each source of connection calls is, in a few words. */
export const SOURCE_DETAILS: Record<AdminUsageConnectionSource, string> = {
  chat: 'Agent turns in chats people started',
  agent: 'Agents other agents spawned',
  automation: 'Hooks, schedules and callbacks',
  gadget: 'Gadgets’ own code',
}

/** What each purpose of spend is, in a few words. */
export const PURPOSE_DETAILS: Record<AdminUsagePurpose, string> = {
  chat: 'Agent turns people started',
  automation: 'Hooks, schedules and spawned agents',
  gadget: 'Gadgets calling a model',
  housekeeping: 'Titles and keeping chats warm',
}

// Every model the Workshop knows by name, by its id: what the model pickers call it.
const KNOWN_MODELS = new Map(Object.values(SUGGESTED_MODELS).flatMap((models) => Object.entries(models).map(([id, { name }]) => [id, name])))

/**
 * A model as the model pickers name it ("Claude Sonnet 5.5"), from its id, with or without its
 * provider before it; one the Workshop does not know by its id after any provider. The rest of
 * the spend, summed, is "Other".
 */
export const modelName = (model: string) => {
  if (model === 'other') return 'Other'
  const known = KNOWN_MODELS.get(model) ?? KNOWN_MODELS.get(model.slice(model.indexOf('/') + 1))
  return known ?? (model.split('/').at(-1) || model)
}

// A UTC day (YYYY-MM-DD) as a date. The usage counts UTC days, so it is read in UTC.
const asDate = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isNaN(date.getTime()) ? undefined : date
}

const SHORT_DAY = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const LONG_DAY = new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
const LONG_DAY_YEAR = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

/** A UTC day in short: Dec 3. */
export const formatDay = (day: string) => {
  const date = asDate(day)
  return date ? SHORT_DAY.format(date) : day
}

/** A UTC day with its weekday: Thu, Dec 3. */
export const formatLongDay = (day: string) => {
  const date = asDate(day)
  return date ? LONG_DAY.format(date) : day
}

/** A UTC day with its year, for a date that may be long ago: Dec 3, 2026. */
export const formatDayWithYear = (day: string) => {
  const date = asDate(day)
  return date ? LONG_DAY_YEAR.format(date) : day
}


/** The windows usage can be read over, in days, and the one shown first. */
export const USAGE_WINDOWS = [7, 30, 90] as const
export type UsageWindow = (typeof USAGE_WINDOWS)[number]
export const DEFAULT_USAGE_WINDOW: UsageWindow = 30

/** The views of the Usage part, and the one shown first. */
export const USAGE_VIEWS = ['overview', 'people', 'connections', 'blueprints'] as const
export type UsageView = (typeof USAGE_VIEWS)[number]

/**
 * What the Usage part shows, kept in the settings' address beside it
 * (`?section=admin-insights&view=people&days=7`) so that it lasts a reload and can be linked. The
 * first view and the default window are left out of it.
 */
export type UsageShown = { view?: Exclude<UsageView, 'overview'>; days?: Exclude<UsageWindow, typeof DEFAULT_USAGE_WINDOW> }

/** What the Usage part shows, from an address's search, ignoring whatever it cannot use. */
export const usageShownOf = (search: Record<string, unknown>): UsageShown => {
  const view = USAGE_VIEWS.find((one) => one !== 'overview' && one === search.view)
  const days = USAGE_WINDOWS.find((one) => one !== DEFAULT_USAGE_WINDOW && String(one) === String(search.days))
  return {
    ...(view && { view: view as UsageShown['view'] }),
    ...(days && { days: days as UsageShown['days'] }),
  }
}

/** `usageShownOf`'s other way round: what is shown, as the address keeps it. */
export const usageShownFor = (view: UsageView, days: UsageWindow): UsageShown => ({
  ...(view !== 'overview' && { view }),
  ...(days !== DEFAULT_USAGE_WINDOW && { days }),
})

/**
 * When the figures were read, said as a list says when something happened: "Updated just now",
 * "Updated 5 min ago". Takes `formatActivity`'s words, which start with a capital.
 */
export const updatedNote = (activity: string) => `Updated ${/^(Just now|Yesterday)$/.test(activity) ? activity.toLowerCase() : activity}`

/**
 * Where the window reaches back before usage was first recorded, the day it was, as the counts
 * start there; otherwise none, as the window is whole.
 */
export const trackingStartIn = (from: string, trackingSince: string | undefined) =>
  trackingSince !== undefined && trackingSince > from ? trackingSince : undefined

/**
 * Whether the window before the one shown, `days` long and ending the day before `from`, was
 * recorded all through, so that a change against it means something. Where it was not, the counts
 * before would read low and every change as growth.
 */
export const comparesWithBefore = (from: string, days: number, trackingSince: string | undefined) => {
  if (trackingSince === undefined) return false
  const start = new Date(`${from}T00:00:00Z`).getTime() - days * 86_400_000
  return Number.isFinite(start) && trackingSince <= new Date(start).toISOString().slice(0, 10)
}

/** The index of the first of `days` (YYYY-MM-DD, oldest first) that was recorded, 0 where all were. */
export const firstRecordedDay = (days: string[], trackingSince: string | undefined) => {
  if (trackingSince === undefined) return days.length
  const index = days.findIndex((day) => day >= trackingSince)
  return index < 0 ? days.length : index
}

/**
 * A count a day summed into at most `points` runs of equal length, counted back from the last day,
 * so that a sparkline of sparse days shows a trend rather than a comb. The oldest run may be short.
 */
export const binned = (values: number[], points = 15) => {
  const size = Math.max(1, Math.ceil(values.length / points))
  const runs: number[] = []
  for (let end = values.length; end > 0; end -= size) {
    runs.unshift(values.slice(Math.max(0, end - size), end).reduce((total, value) => total + value, 0))
  }
  return runs
}

/** The UTC days (YYYY-MM-DD) of a window `days` long from `from`, oldest first. */
export const windowDays = (from: string, days: number) => {
  const start = asDate(from)
  if (!start) return []
  return Array.from({ length: days }, (_, index) => new Date(start.getTime() + index * 86_400_000).toISOString().slice(0, 10))
}

/**
 * What each run `binned` sums is of, said as days: "Dec 12", or "Dec 6 – 12" within a month and
 * "Nov 28 – Dec 4" across one.
 */
export const binnedRanges = (days: string[], points = 15) => {
  const size = Math.max(1, Math.ceil(days.length / points))
  const ranges: string[] = []
  for (let end = days.length; end > 0; end -= size) {
    const first = days[Math.max(0, end - size)]!
    const last = days[end - 1]!
    const [firstMonth] = formatDay(first).split(' ')
    const [lastMonth, lastDate] = formatDay(last).split(' ')
    ranges.unshift(first === last ? formatDay(last) : `${formatDay(first)} – ${firstMonth === lastMonth ? lastDate : formatDay(last)}`)
  }
  return ranges
}

/**
 * The estimated saving per copy over the blueprints that have a build cost, as the others save
 * nothing that can be said: none where no copy of one was made.
 */
export const savedPerCopy = (blueprints: AdminUsageBlueprint[]) => {
  const costed = blueprints.filter(({ buildCost }) => buildCost !== undefined)
  const copies = costed.reduce((total, { instantiations }) => total + instantiations.value, 0)
  const saved = costed.reduce((total, { saved: each }) => total + (each ?? 0), 0)
  return copies > 0 ? saved / copies : undefined
}

/** Whether someone did nothing in the window: no session, no turn, no spend, no gadget opened. */
export const isInactive = ({ activeDays, turns, spend, gadgetsUsed }: AdminUsagePerson) => activeDays === 0 && turns === 0 && spend === 0 && gadgetsUsed === 0

/**
 * Which of a table's columns show: each as chosen (`choices`, by id), or as it does by default
 * where it was not. Kept in the columns' order.
 */
export const shownColumns = <Id extends string>(columns: { id: Id; shown: boolean }[], choices: Record<string, boolean>): Set<Id> =>
  new Set(columns.filter(({ id, shown }) => choices[id] ?? shown).map(({ id }) => id))

/** An id as a person reads it, where nothing names it better: "pull_request" is "Pull request". */
export const nameOfId = (id: string) => {
  const words = id.replaceAll(/[_-]+/g, ' ').replaceAll(/([a-z])([A-Z])/g, '$1 $2').trim().toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** Every connection's calls added up by where they came from, in the sources' order. */
export const callsBySource = (connections: { bySource: { source: AdminUsageConnectionSource; calls: number }[] }[]) => {
  const totals = new Map<AdminUsageConnectionSource, number>()
  for (const { bySource } of connections) for (const { source, calls } of bySource) totals.set(source, (totals.get(source) ?? 0) + calls)
  return [...totals].map(([source, calls]) => ({ source, calls }))
}
