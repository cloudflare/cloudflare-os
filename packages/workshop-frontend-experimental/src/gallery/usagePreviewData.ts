import type {
  AdminUsageBlueprint, AdminUsageDay, AdminUsageOverview, AdminUsagePeoplePage, AdminUsagePeopleQuery, AdminUsagePerson, AdminUsageQuery,
} from '@gadgets/workshop-shared/api'

// The last day of every window the previews show, so that they look the same whenever they are opened.
const TODAY = Date.UTC(2026, 11, 12)
const DAY_MS = 86_400_000

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)

// The same "random" figures every time: a small seeded generator.
const seeded = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648
}

/** How the fake deployment has been used: busy, recording only since partway into the window, or not at all. */
export type UsageFake = 'busy' | 'recent' | 'quiet' | 'none'

// Usage on each day `daysBack` before today: busier on weekdays, and growing a little.
const dayFigures = (daysBack: number, random: () => number): Omit<AdminUsageDay, 'day'> => {
  const weekday = new Date(TODAY - daysBack * DAY_MS).getUTCDay()
  const weekend = weekday === 0 || weekday === 6
  const base = (weekend ? 9 : 26) + (90 - daysBack) * 0.12
  const active = Math.round(base * (0.8 + random() * 0.4))
  const builders = Math.round(active * (0.45 + random() * 0.2))
  const spend = Number((builders * (1.1 + random() * 1.6)).toFixed(2))
  return { active, builders, spend }
}

// The days of a window `days` long ending `endBack` days before today, oldest first. Days before
// `recordedBack` count nothing, as the deployment had not begun recording.
const windowDays = (days: number, endBack: number, recordedBack: number, fake: UsageFake): AdminUsageDay[] =>
  Array.from({ length: days }, (_, index) => {
    const back = endBack + days - 1 - index
    const random = seeded(back * 7919 + 17)
    const none = fake === 'quiet' || fake === 'none' || back > recordedBack
    return { day: dayOf(TODAY - back * DAY_MS), ...(none ? { active: 0, builders: 0, spend: 0 } : dayFigures(back, random)) }
  })

const sum = (days: AdminUsageDay[], key: 'active' | 'builders' | 'spend') => days.reduce((total, day) => total + day[key], 0)

// How many days back the fake has recorded.
const recordedBackFor = (fake: UsageFake) => (fake === 'recent' ? 11 : 400)

/** The fake deployment's overview, as `AdminApi.getUsageOverview()` gives it. */
export const fakeUsageOverview = (fake: UsageFake, { days = 30 }: AdminUsageQuery = {}): AdminUsageOverview => {
  const recordedBack = recordedBackFor(fake)
  const byDay = windowDays(days, 0, recordedBack, fake)
  const before = windowDays(days, days, recordedBack, fake)
  // People come back on several days, so those active in the window are fewer than the days' sum.
  const people = (list: AdminUsageDay[], key: 'active' | 'builders') => Math.round(Math.min(64, sum(list, key) / Math.max(1.6, list.length / 3.2)))
  const spend = Number(sum(byDay, 'spend').toFixed(2))
  const spendBefore = Number(sum(before, 'spend').toFixed(2))
  const toDate = Number(sum(windowDays(12, 0, recordedBack, fake), 'spend').toFixed(2))
  const share = (part: number) => Number((spend * part).toFixed(2))
  const saved = fake === 'busy' ? Number((days * 4.37).toFixed(2)) : fake === 'recent' ? 18.6 : 0
  const made = fake === 'busy' ? Math.round(days * 1.4) : fake === 'recent' ? 9 : 0
  return {
    days,
    from: byDay[0]!.day,
    to: byDay.at(-1)!.day,
    trackingSince: fake === 'none' ? undefined : fake === 'recent' ? dayOf(TODAY - recordedBack * DAY_MS) : '2025-10-02',
    updatedAt: Date.now() - 2 * 60_000,
    people: {
      total: fake === 'none' ? 0 : 71,
      active: { value: people(byDay, 'active'), previous: people(before, 'active') },
      builders: { value: people(byDay, 'builders'), previous: people(before, 'builders') },
      created: { value: fake === 'busy' ? Math.round(days / 6) : fake === 'recent' ? 3 : 0, previous: fake === 'busy' ? Math.round(days / 7) : 0 },
    },
    workspaces: {
      total: fake === 'none' ? 0 : 214,
      active: { value: fake === 'busy' ? 96 : fake === 'recent' ? 31 : 0, previous: fake === 'busy' ? 88 : 0 },
      created: { value: fake === 'busy' ? 40 : fake === 'recent' ? 12 : 0, previous: fake === 'busy' ? 35 : 0 },
    },
    gadgets: { created: { value: fake === 'busy' ? Math.round(days * 2.6) : fake === 'recent' ? 17 : 0, previous: fake === 'busy' ? Math.round(days * 2.2) : 0 } },
    spend: {
      total: { value: spend, previous: spendBefore },
      confirmed: share(0.86),
      month: { month: '2026-12', toDate, projected: Number(((toDate / 12) * 31).toFixed(2)) },
      byModel: spend === 0
        ? []
        : [
            { model: 'anthropic/claude-sonnet-4-5', cost: share(0.52), calls: Math.round(spend * 9), inputTokens: Math.round(spend * 210_000), outputTokens: Math.round(spend * 9_800) },
            { model: 'anthropic/claude-opus-4-1', cost: share(0.21), calls: Math.round(spend * 1.2), inputTokens: Math.round(spend * 28_000), outputTokens: Math.round(spend * 1_900) },
            { model: 'openai/gpt-5', cost: share(0.12), calls: Math.round(spend * 3.1), inputTokens: Math.round(spend * 61_000), outputTokens: Math.round(spend * 4_400) },
            { model: 'google/gemini-2.5-pro', cost: share(0.08), calls: Math.round(spend * 2.4), inputTokens: Math.round(spend * 52_000), outputTokens: Math.round(spend * 2_100) },
            { model: 'anthropic/claude-haiku-4-5', cost: share(0.05), calls: Math.round(spend * 22), inputTokens: Math.round(spend * 300_000), outputTokens: Math.round(spend * 6_000) },
            { model: 'other', cost: share(0.02), calls: Math.round(spend * 0.8), inputTokens: Math.round(spend * 9_000), outputTokens: Math.round(spend * 500) },
          ],
      byPurpose: [
        { purpose: 'chat', cost: share(0.71) },
        { purpose: 'automation', cost: share(0.17) },
        { purpose: 'gadget', cost: share(0.09) },
        { purpose: 'housekeeping', cost: share(0.03) },
      ],
    },
    blueprints: { instantiations: { value: made, previous: fake === 'busy' ? Math.round(days * 1.1) : 0 }, saved },
    byDay,
  }
}

const NAMES = [
  'Ada Lovelace', 'Grace Hopper', 'Margaret Hamilton', 'Linus Torvalds', 'Katherine Johnson', 'Alan Turing', 'Barbara Liskov',
  'Dennis Ritchie', 'Frances Allen', 'Ken Thompson', 'Radia Perlman', 'Donald Knuth', 'Hedy Lamarr', 'John McCarthy',
  'Annie Easley', 'Edsger Dijkstra', 'Jean Sammet', 'Tim Berners-Lee', 'Adele Goldberg', 'Leslie Lamport', 'Shafi Goldwasser',
  'Bjarne Stroustrup', 'Sophie Wilson', 'Guido van Rossum', 'Evelyn Boyd Granville', 'Niklaus Wirth', 'Mary Kenneth Keller',
  'Vint Cerf', 'Kathleen Booth', 'Brian Kernighan', 'Lynn Conway', 'Whitfield Diffie', 'Joan Clarke', 'Butler Lampson',
  'an-account-with-a-long-name-that-has-to-be-cut@example.com', 'Carol Shaw', 'Fernando Corbató', 'Ida Rhodes', 'Ivan Sutherland',
  'Elizabeth Feinler', 'Yukihiro Matsumoto', 'Roberta Williams', 'Larry Tesler', 'Dorothy Vaughan', 'Rob Pike',
]
const MODELS = ['anthropic/claude-sonnet-4-5', 'anthropic/claude-opus-4-1', 'openai/gpt-5', 'google/gemini-2.5-pro']

// Everyone the fake deployment has, with what they did over a window `days` long.
const peopleFor = (fake: UsageFake, days: number): AdminUsagePerson[] => {
  if (fake === 'quiet' || fake === 'none') return []
  const reach = fake === 'recent' ? Math.min(days, 11) : days
  return NAMES.map((name, index) => {
    const random = seeded(index * 131 + 7)
    const activeDays = Math.max(1, Math.round(reach * random() * (index < 12 ? 0.9 : 0.4)))
    const turns = Math.round(activeDays * (2 + random() * 9))
    const lastBack = Math.floor(random() * Math.min(reach, 9))
    return {
      id: index === 34 ? name : name.toLowerCase().replace(/[^a-z]+/g, '.'),
      name,
      lastActive: TODAY + 15 * 3_600_000 - lastBack * DAY_MS - Math.floor(random() * 8) * 3_600_000,
      activeDays,
      workspaces: Math.max(1, Math.round(activeDays / (2 + random() * 4))),
      turns,
      spend: Number((turns * (0.06 + random() * 0.5)).toFixed(2)),
      topModel: index % 9 === 8 ? undefined : MODELS[Math.floor(random() * MODELS.length)],
    }
  })
}

/** A page of the fake deployment's people, ordered, searched and paged as the server does. */
export const fakeUsagePeople = (fake: UsageFake, { days = 30, sort = 'spend', query, offset = 0, limit = 50 }: AdminUsagePeopleQuery = {}): AdminUsagePeoplePage => {
  const needle = query?.toLowerCase()
  const matching = peopleFor(fake, days)
    .filter((person) => !needle || person.name.toLowerCase().includes(needle) || person.id.toLowerCase().includes(needle))
    .toSorted((a, b) => {
      if (sort === 'name') return a.name.localeCompare(b.name)
      if (sort === 'activeDays') return b.activeDays - a.activeDays
      if (sort === 'lastActive') return (b.lastActive ?? 0) - (a.lastActive ?? 0)
      return b.spend - a.spend
    })
  const people = matching.slice(offset, offset + limit)
  return { people, total: matching.length, next: offset + limit < matching.length ? offset + limit : undefined }
}

const BLUEPRINTS: { title: string; author?: string; build?: number; adapt?: number; weight: number }[] = [
  { title: 'Weekly status report', author: 'Grace Hopper', build: 6.42, adapt: 0.38, weight: 1 },
  { title: 'Customer feedback triage', author: 'Margaret Hamilton', build: 11.8, adapt: 1.92, weight: 0.8 },
  { title: 'Expense tracker', weight: 0.7, adapt: 0.21 },
  { title: 'Sprint planning board with a title long enough that it has to be cut short', author: 'Ada Lovelace', build: 4.1, adapt: 0.66, weight: 0.5 },
  { title: 'Incident timeline', author: 'Linus Torvalds', build: 2.95, adapt: 0.44, weight: 0.35 },
  { title: 'Meeting notes', weight: 0.3, adapt: 0.09 },
  { title: 'Hiring pipeline', author: 'Barbara Liskov', adapt: 0.81, weight: 0.2 },
  { title: 'OKR dashboard', author: 'Radia Perlman', build: 8.3, adapt: 9.1, weight: 0.1 },
]

/** The fake deployment's blueprints, most made first, as `AdminApi.getUsageBlueprints()` gives them. */
export const fakeUsageBlueprints = (fake: UsageFake, { days = 30 }: AdminUsageQuery = {}): AdminUsageBlueprint[] => {
  if (fake === 'quiet' || fake === 'none') return []
  const reach = fake === 'recent' ? 11 : days
  return BLUEPRINTS.map(({ title, author, build, adapt, weight }, ref) => {
    const random = seeded(ref * 977 + 3)
    const byDay = Array.from({ length: days }, (_, index) => (days - index > reach ? 0 : Math.round(random() * 3 * weight)))
    const value = byDay.reduce((total, count) => total + count, 0)
    const lastIndex = byDay.findLastIndex((count) => count > 0)
    return {
      ref,
      title,
      author: author ? { id: author.toLowerCase().replace(/[^a-z]+/g, '.'), name: author } : undefined,
      bundled: !author,
      instantiations: { value, previous: fake === 'busy' ? Math.round(value * (0.6 + random() * 0.7)) : 0 },
      adopters: Math.max(value > 0 ? 1 : 0, Math.round(value * 0.7)),
      buildCost: build,
      adaptCost: adapt,
      saved: build === undefined ? undefined : Number((Math.max(0, build - (adapt ?? 0)) * value).toFixed(2)),
      lastUsed: lastIndex < 0 ? undefined : dayOf(TODAY - (days - 1 - lastIndex) * DAY_MS),
      byDay,
    }
  }).filter(({ instantiations }) => instantiations.value > 0 || instantiations.previous > 0)
    .toSorted((a, b) => b.instantiations.value - a.instantiations.value)
}
