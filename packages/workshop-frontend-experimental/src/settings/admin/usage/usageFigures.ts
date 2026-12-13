import {
  ADMIN_USAGE_GADGET_FILTERS, ADMIN_USAGE_PURPOSES, ADMIN_USAGE_SHARING, ADMIN_USAGE_TIERS, ADMIN_USAGE_WORKSPACE_FILTERS, SUGGESTED_MODELS, type AdminUsageConnectionSource, type AdminUsageCount, type AdminUsageGadgetFilter, type AdminUsageGadgetSort, type AdminUsagePeopleSort,
  type AdminUsagePerson, type AdminUsagePurpose, type AdminUsageSharing, type AdminUsageTier, type AdminUsageWorkspaceFilter, type AdminUsageWorkspaceSort,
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
 * Dollars, by one rule everywhere: cents below ten thousand ($0.42, $1,029.12), whole dollars from
 * there ($12,345), and three figures from a million ($1.23M).
 */
export const formatMoney = (dollars: number) => {
  if (dollars === 0) return '$0.00'
  const sign = dollars < 0 ? '−' : ''
  const size = Math.abs(dollars)
  if (size < 0.01) return `${sign}<$0.01`
  if (size < 9999.995) return `${sign}$${CENTS.format(size)}`
  if (size < 999_999.5) return `${sign}$${COUNT.format(Math.round(size))}`
  return `${sign}$${String(Number((size / 1_000_000).toPrecision(3)))}M`
}

const CENTS = new Intl.NumberFormat('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** `formatMoney`, or `UNKNOWN` for none. */
export const formatMaybeMoney = (dollars: number | undefined) => (dollars === undefined ? UNKNOWN : formatMoney(dollars))

/**
 * Dollars for an axis whose ticks are `step` apart, every tick alike: whole dollars where the step
 * is whole ($0, $20, $1,500), cents where it is not ($0.00, $0.25), and thousands from $10k.
 */
export const formatAxisMoney = (dollars: number, step: number) => {
  if (step >= 10_000) return `$${COMPACT.format(dollars)}`
  return Number.isInteger(step) ? `$${COUNT.format(dollars)}` : `$${CENTS.format(dollars)}`
}

/** How a count moved from the window before, said without judging it. */
export type Change =
  | { kind: 'none' }
  /** Nothing before, something now: there is no percentage to give. */
  | { kind: 'new' }
  /** From few before: the difference says more than a percentage would. */
  | { kind: 'counts'; previous: number; value: number }
  | { kind: 'percent'; percent: number }

// Below this many before, a percentage overstates a small change: 4 to 7 is not a surge.
const SMALL_BASE = 10

/** How `count` moved from the window before: none where neither had any, counts from a small base. */
export const changeOf = ({ value, previous }: AdminUsageCount): Change => {
  if (previous === 0) return value === 0 ? { kind: 'none' } : { kind: 'new' }
  if (previous < SMALL_BASE) return { kind: 'counts', previous, value }
  return { kind: 'percent', percent: Math.round(((value - previous) / previous) * 100) }
}

// A difference with its sign, as a change is written: +4, −2.
const signed = (value: number, unit = '', format: (count: number) => string = formatCount) => (value > 0 ? `+${format(value)}${unit}` : `−${format(-value)}${unit}`)

/**
 * A change in a few characters, one way everywhere: a signed percentage (+12%, −14%), the signed
 * difference from a small base (+3, −2, or +$2.40 where `format` is `formatMoney`), Same, New, or
 * `UNKNOWN` where there was nothing either time.
 */
export const formatChange = (change: Change, format: (count: number) => string = formatCount) => {
  if (change.kind === 'none') return UNKNOWN
  if (change.kind === 'new') return 'New'
  const difference = change.kind === 'counts' ? change.value - change.previous : change.percent
  if (difference === 0) return 'Same'
  return change.kind === 'counts' ? signed(difference, '', format) : signed(difference, '%')
}

/**
 * A change that went up or down, as an arrow and how far without its sign (12%, 3), the way a
 * delta is drawn, a difference written with `format`; none for Same, New or nothing either time,
 * which are said in words.
 */
export const changeArrow = (change: Change, format: (count: number) => string = formatCount): { direction: 'up' | 'down'; size: string } | undefined => {
  if (change.kind === 'none' || change.kind === 'new') return undefined
  const difference = change.kind === 'counts' ? change.value - change.previous : change.percent
  if (difference === 0) return undefined
  return { direction: difference > 0 ? 'up' : 'down', size: change.kind === 'percent' ? `${formatCount(Math.abs(difference))}%` : format(Math.abs(difference)) }
}

/** What a change was from, exactly, for pointing at it: "Previous 30 days: 1,234 (+57.3%)". */
export const changeDetail = ({ value, previous }: AdminUsageCount, days: number, format: (count: number) => string = formatCount) => {
  const before = `Previous ${days} ${days === 1 ? 'day' : 'days'}: ${format(previous)}`
  if (previous === 0 || value === previous) return before
  const percent = Math.round(((value - previous) / previous) * 1000) / 10
  return `${before} (${signed(percent, '%')})`
}

/** A change said in words, for whatever reads it out: "up 12% on the previous 30 days". */
export const describeChange = (change: Change, days: number, format: (count: number) => string = formatCount) => {
  const before = `the previous ${days} ${days === 1 ? 'day' : 'days'}`
  if (change.kind === 'none') return `none in ${before} either`
  if (change.kind === 'new') return `none in ${before}`
  if (change.kind === 'counts') return change.value === change.previous ? `the same as ${before}` : `${change.value > change.previous ? 'up' : 'down'} ${format(Math.abs(change.value - change.previous))} on ${before}`
  if (change.percent === 0) return `the same as ${before}`
  return `${change.percent > 0 ? 'up' : 'down'} ${formatCount(Math.abs(change.percent))}% on ${before}`
}

/** A part of a whole as a whole percentage, <1% for a sliver, or `UNKNOWN` of nothing: 82%. */
export const formatShare = (part: number, whole: number) => {
  if (whole <= 0) return UNKNOWN
  const percent = Math.round((part / whole) * 100)
  return percent === 0 && part > 0 ? '<1%' : `${percent}%`
}

/**
 * Where activity came from, the same on every view, for spend and calls to gatekeepers alike: what each
 * is called.
 */
export const SOURCE_NAMES: Record<AdminUsagePurpose, string> = {
  chat: 'Chats',
  agent: 'Agents',
  automation: 'Automations',
  gadget: 'Gadgets',
  housekeeping: 'Background',
}

/** What each source is, in a few words. */
export const SOURCE_DETAILS: Record<AdminUsagePurpose, string> = {
  chat: 'Agent turns in chats people started',
  agent: 'Agents that other agents spawned',
  automation: 'Turns no one started by hand: hooks, schedules, gadget prompts and callbacks',
  gadget: 'Gadgets\u2019 own code',
  housekeeping: 'Titles and other calls the Workshop makes itself',
}

/** What each source of a call to a gatekeeper is, for pointing at its name. */
export const CALL_SOURCE_DETAILS: Record<AdminUsageConnectionSource, string> = {
  chat: 'Calls an agent made in chats people started',
  agent: 'Calls agents made that other agents spawned',
  automation: 'Calls made by hooks, schedules and callbacks, with no one at the keyboard',
  gadget: 'Calls a gadget\u2019s own code or UI made',
}

/** A resource type's or action's label in sentence case, as the app writes labels: "Outlook Calendar" is "Outlook calendar". */
export const sentenceCase = (label: string) =>
  label.split(' ').map((word, index) => (index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : /^[A-Z][a-z]+$/.test(word) ? word.toLowerCase() : word)).join(' ')

const CLOCK = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' })
const UTC_MOMENT = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })

/**
 * A moment as the UTC day and time it was, as Insights counts days: "Dec 13, 1:59 AM UTC", so that
 * a day the charts end on that is tomorrow where the viewer is reads as what it is.
 */
export const formatUtcMoment = (ms: number) => `${UTC_MOMENT.format(new Date(ms))} UTC`

/**
 * What is said of a gadget that called no gatekeeper in the window starting `from`, as its calls are
 * recorded only `since` a day: none, where they were all through; none since that day, where it
 * fell in the window; or not recorded yet, where it has not come.
 */
export const noCallsSaid = (since: string | undefined, from: string, today: string) =>
  since === undefined || since > today ? 'Not recorded yet' : since > from ? `None since ${formatDay(since)}` : 'None'

/** What Insights says of its last day, which is a UTC day, still under way. */
export const USAGE_SO_FAR = 'so far, UTC'

/** A moment as the time of day it was, in the viewer's own time: 10:42 AM. */
export const formatClock = (ms: number) => CLOCK.format(new Date(ms))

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
  return known ?? tidyModelId(model.split('/').at(-1) || model)
}

// Words in a model's id that are written in capitals, and families named with a hyphen before their number.
const CAPITALS = new Set(['gpt', 'oss', 'ai', 'llm', 'vl'])
const HYPHENED = new Set(['gpt'])

/**
 * A model id with no catalog name, tidied into one: words capitalised, sizes such as 17b in
 * capitals, and a family written with a hyphen kept so ("gpt-5.2" is "GPT-5.2").
 */
export const tidyModelId = (id: string) => {
  const words = id.split(/[-_\s]+/).filter(Boolean)
  const out: string[] = []
  for (const [index, word] of words.entries()) {
    const shown = CAPITALS.has(word.toLowerCase()) || /^\d+(\.\d+)?[bkmte]$/i.test(word) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)
    const previous = words[index - 1]?.toLowerCase()
    if (previous && HYPHENED.has(previous) && /^\d/.test(word)) out[out.length - 1] += `-${shown}`
    else out.push(shown)
  }
  return out.join(' ')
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


/** The UTC day (YYYY-MM-DD) of a time, as usage days are counted, so that a time and a day read alike. */
export const utcDay = (at: number | Date) => new Date(at).toISOString().slice(0, 10)

const EXACT = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

/** A time exactly, for pointing at a day said in short: "Dec 8, 2026, 3:40 PM". */
export const formatExact = (at: number) => EXACT.format(new Date(at))

/**
 * A UTC day something last happened on, against today's (YYYY-MM-DD): Today, Yesterday or Dec 8,
 * with its year from another year. Every last-active and last-used day is said by this, from UTC
 * days alike, so that one day never reads two ways.
 */
export const formatLastDay = (day: string, today: string) => {
  if (day === today) return 'Today'
  const date = asDate(today)
  if (date && day === new Date(date.getTime() - 86_400_000).toISOString().slice(0, 10)) return 'Yesterday'
  return day.slice(0, 4) === today.slice(0, 4) ? formatDay(day) : formatDayWithYear(day)
}


/** The windows usage can be read over, in days, and the one shown first. */
export const USAGE_WINDOWS = [7, 30, 90] as const
export type UsageWindow = (typeof USAGE_WINDOWS)[number]
export const DEFAULT_USAGE_WINDOW: UsageWindow = 30

/** The views of the Usage part, and the one shown first. */
export const USAGE_VIEWS = ['overview', 'people', 'gadgets', 'workspaces', 'gatekeepers', 'blueprints'] as const
export type UsageView = (typeof USAGE_VIEWS)[number]

/**
 * What the Usage part shows, kept in the settings' address beside it
 * (`?section=admin-insights&view=people&days=7`) so that it lasts a reload and can be linked. The
 * first view and the default window are left out of it.
 */
/**
 * What a list is narrowed to and the page it is turned to, which the address keeps beside the view,
 * so that going back undoes each: People's `show` (engaged, a tier, or dropped off) and spend on
 * one `model` or `source`, never both; Gadgets' `show` (one of its filters) and `sharing`;
 * Workspaces' `show` (one of its filters); and the `page`, from 2.
 */
export type UsageNarrow = { show?: string; sharing?: AdminUsageSharing; model?: string; source?: AdminUsagePurpose; page?: number }

export type UsageShown = { view?: Exclude<UsageView, 'overview'>; days?: Exclude<UsageWindow, typeof DEFAULT_USAGE_WINDOW> } & UsageNarrow

// What each list can be shown narrowed to, as its `show`.
const PEOPLE_SHOWN: readonly string[] = ['engaged', ...ADMIN_USAGE_TIERS, 'droppedOff']
const GADGETS_SHOWN: readonly string[] = ADMIN_USAGE_GADGET_FILTERS
const WORKSPACES_SHOWN: readonly string[] = ADMIN_USAGE_WORKSPACE_FILTERS

/** What the Usage part shows, from an address's search, ignoring whatever it cannot use. */
export const usageShownOf = (search: Record<string, unknown>): UsageShown => {
  const view = USAGE_VIEWS.find((one) => one !== 'overview' && one === search.view)
  const days = USAGE_WINDOWS.find((one) => one !== DEFAULT_USAGE_WINDOW && String(one) === String(search.days))
  const people = view === 'people'
  const gadgets = view === 'gadgets'
  const workspaces = view === 'workspaces'
  const show = typeof search.show === 'string' && (people ? PEOPLE_SHOWN : gadgets ? GADGETS_SHOWN : workspaces ? WORKSPACES_SHOWN : []).includes(search.show) ? search.show : undefined
  const sharing = gadgets ? ADMIN_USAGE_SHARING.find((one) => one === search.sharing) : undefined
  const model = people && typeof search.model === 'string' && search.model.length > 0 && search.model.length <= 1000 && search.model !== 'other' ? search.model : undefined
  const source = people && model === undefined ? ADMIN_USAGE_PURPOSES.find((one) => one === search.source) : undefined
  const page = (people || gadgets || workspaces) && /^\d{1,6}$/.test(String(search.page)) && Number(search.page) >= 2 ? Number(search.page) : undefined
  return {
    ...(view && { view: view as UsageShown['view'] }),
    ...(days && { days: days as UsageShown['days'] }),
    ...(show && { show }),
    ...(sharing && { sharing }),
    ...(model && { model }),
    ...(source && { source }),
    ...(page && { page }),
  }
}

/**
 * Where a figure on the overview leads: the view that lists what it counts, ordered or narrowed as
 * the figure counts it, where the view can be.
 */
/** Spend narrowed to one model, as the overview names it, or to one source: never both, which the server refuses. */
export type UsageSpendOn = { model: string } | { source: AdminUsagePurpose }

export type UsageDrill =
  | { view: 'people'; sort?: AdminUsagePeopleSort; tier?: AdminUsageTier; droppedOff?: boolean; engaged?: boolean; spendOn?: UsageSpendOn }
  | { view: 'gadgets'; sort?: AdminUsageGadgetSort; filter?: AdminUsageGadgetFilter; sharing?: AdminUsageSharing }
  | { view: 'workspaces'; sort?: AdminUsageWorkspaceSort; filter?: AdminUsageWorkspaceFilter }
  | { view: 'gatekeepers' | 'blueprints' }

/** `usageShownOf`'s other way round: what is shown, as the address keeps it. */
export const usageShownFor = (view: UsageView, days: UsageWindow, narrow: UsageNarrow = {}): UsageShown => ({
  ...(view !== 'overview' && { view }),
  ...(days !== DEFAULT_USAGE_WINDOW && { days }),
  ...Object.fromEntries(Object.entries(narrow).filter(([, value]) => value !== undefined)),
})

/** What a list is narrowed to and turned to, of what is shown. */
export const usageNarrowIn = ({ show, sharing, model, source, page }: UsageShown): UsageNarrow => ({ show, sharing, model, source, page })

/** What a figure on the overview narrows the list it leads to, as the address keeps it. */
export const usageNarrowOf = (to: UsageDrill): UsageNarrow => {
  if (to.view === 'people') {
    const show = to.droppedOff ? 'droppedOff' : to.engaged ? 'engaged' : to.tier
    return { ...(show && { show }), ...(to.spendOn && ('model' in to.spendOn ? { model: to.spendOn.model } : { source: to.spendOn.source })) }
  }
  if (to.view === 'gadgets') return { ...(to.filter && { show: to.filter }), ...(to.sharing && { sharing: to.sharing }) }
  if (to.view === 'workspaces') return to.filter ? { show: to.filter } : {}
  return {}
}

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

/** Whether someone did nothing in the window, nor did anything of theirs: no session, no turn, no spend, no gadget opened, no one reached, no blueprint copied. */
export const isInactive = ({ activeDays, turns, spend, gadgetsUsed, peopleReached, blueprintCopies }: AdminUsagePerson) =>
  activeDays === 0 && turns === 0 && spend === 0 && gadgetsUsed === 0 && peopleReached === 0 && blueprintCopies === 0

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

/** Every gatekeeper's calls added up by where they came from, in the sources' order. */
export const callsBySource = <Source extends AdminUsagePurpose>(connections: { bySource: { source: Source; calls: number }[] }[]) => {
  const totals = new Map<Source, number>()
  for (const { bySource } of connections) for (const { source, calls } of bySource) totals.set(source, (totals.get(source) ?? 0) + calls)
  return [...totals].map(([source, calls]) => ({ source, calls }))
}

const MONTH = new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' })

/** A calendar month (YYYY-MM) by its name: December. */
export const formatMonthName = (month: string) => {
  const date = new Date(`${month}-01T00:00:00Z`)
  return Number.isNaN(date.getTime()) ? month : MONTH.format(date)
}
