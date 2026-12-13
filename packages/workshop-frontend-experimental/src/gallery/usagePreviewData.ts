import {
  ADMIN_USAGE_CONNECTION_SOURCES, ADMIN_USAGE_PURPOSES, type AdminUsageBlueprint, type AdminUsageConnection, type AdminUsageDay, type AdminUsageGadget,
  type AdminUsageGadgetPage, type AdminUsageGadgetQuery, type AdminUsageOverview, type AdminUsagePeoplePage, type AdminUsagePeopleQuery, type AdminUsagePerson,
  type AdminUsagePersonDetail, type AdminUsageQuery, type AdminUsageSharing, type AdminUsageTier,
  type AdminUsageBlueprintDetail, type AdminUsageConnectionDetail, type AdminUsageGadgetDetail, type AdminUsageWorkspace,
  type AdminUsageWorkspaceDetail, type AdminUsageWorkspacePage, type AdminUsageWorkspaceQuery,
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

const round2 = (value: number) => Number(value.toFixed(2))
const total = <T,>(list: T[], of: (item: T) => number) => list.reduce((sum, item) => sum + of(item), 0)
const count = <T,>(list: T[], test: (item: T) => boolean) => list.filter(test).length

/** How the fake deployment has been used: busy, recording only since partway into the window, or not at all. */
export type UsageFake = 'busy' | 'recent' | 'quiet' | 'none'

// How many days back the fake has recorded.
const recordedBackFor = (fake: UsageFake) => (fake === 'recent' ? 11 : 400)

// Each purpose's share of a day's spend, in ADMIN_USAGE_PURPOSES order.
const PURPOSE_SHARES = [0.66, 0.07, 0.15, 0.09, 0.03]

// Each source's share of a day's connection calls, in ADMIN_USAGE_CONNECTION_SOURCES order.
const CALL_SHARES = [0.45, 0.2, 0.15, 0.2]

// A day's `calls` split by source, the last taking what rounding leaves.
const callsBySourceOf = (calls: number): AdminUsageDay['connectionCallsBySource'] => {
  let left = calls
  return ADMIN_USAGE_CONNECTION_SOURCES.map((source, index) => {
    const part = index === CALL_SHARES.length - 1 ? left : Math.round(calls * CALL_SHARES[index]!)
    left -= part
    return { source, calls: part }
  })
}

// Usage on each day `daysBack` before today: busier on weekdays, and growing a little.
const dayFigures = (daysBack: number, random: () => number): Omit<AdminUsageDay, 'day'> => {
  const weekday = new Date(TODAY - daysBack * DAY_MS).getUTCDay()
  const weekend = weekday === 0 || weekday === 6
  const base = (weekend ? 6 : 17) + (90 - daysBack) * 0.08
  const active = Math.round(base * (0.8 + random() * 0.4))
  const chatters = Math.round(active * (0.7 + random() * 0.2))
  const builders = Math.round(active * (0.2 + random() * 0.15))
  const spend = round2(chatters * (1.1 + random() * 1.6))
  const connectionCalls = Math.round(active * (4 + random() * 4))
  return {
    active,
    builders,
    chatters,
    gadgetUsers: Math.round(active * (0.5 + random() * 0.25)),
    weeklyActive: Math.round(active * (1.6 + random() * 0.3)),
    spend,
    spendBySource: ADMIN_USAGE_PURPOSES.map((purpose, index) => ({ purpose, cost: round2(spend * PURPOSE_SHARES[index]!) })),
    connectionCalls,
    connectionCallsBySource: callsBySourceOf(connectionCalls),
  }
}

const NOTHING: Omit<AdminUsageDay, 'day'> = {
  active: 0, builders: 0, chatters: 0, gadgetUsers: 0, weeklyActive: 0, spend: 0, spendBySource: ADMIN_USAGE_PURPOSES.map((purpose) => ({ purpose, cost: 0 })), connectionCalls: 0,
  connectionCallsBySource: callsBySourceOf(0),
}

// The days of a window `days` long ending `endBack` days before today, oldest first. Days before
// `recordedBack` count nothing, as the deployment had not begun recording.
const windowDays = (days: number, endBack: number, recordedBack: number, fake: UsageFake): AdminUsageDay[] =>
  Array.from({ length: days }, (_, index) => {
    const back = endBack + days - 1 - index
    const none = fake === 'quiet' || fake === 'none' || back > recordedBack
    return { day: dayOf(TODAY - back * DAY_MS), ...(none ? NOTHING : dayFigures(back, seeded(back * 7919 + 17))) }
  })

const NAMES = [
  'Ada Lovelace', 'Grace Hopper', 'Margaret Hamilton', 'Linus Torvalds', 'Katherine Johnson', 'Alan Turing', 'Barbara Liskov',
  'Dennis Ritchie', 'Frances Allen', 'Ken Thompson', 'Radia Perlman', 'Donald Knuth', 'Hedy Lamarr', 'John McCarthy',
  'Annie Easley', 'Edsger Dijkstra', 'Jean Sammet', 'Tim Berners-Lee', 'Adele Goldberg', 'Leslie Lamport', 'Shafi Goldwasser',
  'Bjarne Stroustrup', 'Sophie Wilson', 'Guido van Rossum', 'Evelyn Boyd Granville', 'Niklaus Wirth', 'Mary Kenneth Keller',
  'Vint Cerf', 'Kathleen Booth', 'Brian Kernighan', 'Lynn Conway', 'Whitfield Diffie', 'Joan Clarke', 'Butler Lampson',
  'an-account-with-a-long-name-that-has-to-be-cut@example.com', 'Carol Shaw', 'Fernando Corbató', 'Ida Rhodes', 'Ivan Sutherland',
  'Elizabeth Feinler', 'Yukihiro Matsumoto', 'Roberta Williams', 'Larry Tesler', 'Dorothy Vaughan', 'Rob Pike',
]
const MODELS = ['anthropic/claude-sonnet-5-5', 'anthropic/claude-opus-5-5', 'openai/gpt-5.2', 'workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct']
const idOf = (name: string) => name.toLowerCase().replace(/[^a-z]+/g, '.')

// A tier from active days in the last 28, as the server judges it; an account under 28 days old is
// new whatever it did.
const tierOf = (activeDays: number, days: number, recent: boolean): AdminUsageTier => {
  if (recent) return 'new'
  const of28 = Math.min(28, activeDays * Math.min(1, 28 / days))
  return of28 >= 16 ? 'frequent' : of28 >= 4 ? 'weekly' : activeDays > 0 ? 'occasional' : 'inactive'
}

// Everyone the fake deployment has, with what they did over a window `days` long. The last few did
// nothing in it.
const peopleFor = (fake: UsageFake, days: number): AdminUsagePerson[] => {
  if (fake === 'none') return []
  const reach = fake === 'recent' ? Math.min(days, 11) : days
  return NAMES.map((name, index) => {
    const random = seeded(index * 131 + 7)
    const idle = fake === 'quiet' || index >= NAMES.length - 3
    const activeDays = idle ? 0 : Math.max(1, Math.round(reach * random() * (index < 12 ? 0.9 : 0.4)))
    const turns = Math.round(activeDays * (2 + random() * 9))
    const lastBack = Math.floor(random() * Math.min(reach, 9)) + (idle ? days + 3 : 0)
    return {
      id: index === 34 ? name : idOf(name),
      name,
      isAdmin: index === 0 || index === 4,
      lastActive: dayOf(TODAY - lastBack * DAY_MS),
      activeDays,
      tier: tierOf(activeDays, days, !idle && index % 11 === 5),
      workspaces: idle ? 0 : Math.max(1, Math.round(activeDays / (2 + random() * 4))),
      turns,
      spend: round2(turns * (0.06 + random() * 0.5)),
      gadgetsBuilt: Math.round(activeDays * random() * 0.4),
      gadgetsUsed: Math.round(activeDays * (0.3 + random() * 0.6)),
      peopleReached: idle ? 0 : index < 8 ? Math.round(random() * 9) : index < 16 && random() > 0.6 ? 1 : 0,
      blueprintCopies: idle ? 0 : index < 6 ? Math.round(random() * 4) : 0,
      topModel: idle || index % 9 === 8 ? undefined : MODELS[Math.floor(random() * MODELS.length)],
    }
  })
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
    const byDay = Array.from({ length: days }, (_, index) => (days - index > reach ? 0 : random() < 0.25 * weight ? 1 : 0))
    const value = total(byDay, (each) => each)
    const lastIndex = byDay.findLastIndex((each) => each > 0)
    return {
      ref,
      title,
      author: author ? { id: idOf(author), name: author } : undefined,
      bundled: !author,
      instantiations: { value, previous: fake === 'busy' ? Math.round(value * (0.6 + random() * 0.7)) : 0 },
      adopters: Math.max(value > 0 ? 1 : 0, Math.round(value * 0.7)),
      buildCost: build,
      adaptCost: adapt,
      // One copy in five or so is its author's own, which saves nothing.
      authorCopies: author ? Math.floor(value / 5) : 0,
      saved: build === undefined ? undefined : round2(build * (value - (author ? Math.floor(value / 5) : 0))),
      lastUsed: lastIndex < 0 ? undefined : dayOf(TODAY - (days - 1 - lastIndex) * DAY_MS),
      byDay,
    }
  }).filter(({ instantiations }) => instantiations.value > 0 || instantiations.previous > 0)
    .toSorted((a, b) => b.instantiations.value - a.instantiations.value)
}

const CONNECTIONS: { vendorId: string; weight: number; sources: [number, number, number, number]; types: string[]; actions: string[]; write: number }[] = [
  { vendorId: 'github', weight: 1, sources: [0.58, 0.12, 0.18, 0.12], types: ['repository', 'pull_request', 'issue'], actions: ['Comment', 'Create issue', 'Merge'], write: 0.12 },
  { vendorId: 'google', weight: 0.8, sources: [0.41, 0.04, 0.15, 0.4], types: ['sheets', 'docs', 'slides'], actions: ['Edit cells', 'Append rows'], write: 0.18 },
  { vendorId: 'slack', weight: 0.55, sources: [0.22, 0.08, 0.6, 0.1], types: ['channel'], actions: ['Post message'], write: 0.3 },
  { vendorId: 'jira', weight: 0.3, sources: [0.7, 0.1, 0.1, 0.1], types: ['project'], actions: ['Transition', 'Comment'], write: 0.2 },
  { vendorId: 'notion', weight: 0.12, sources: [0.5, 0, 0, 0.5], types: ['page'], actions: [], write: 0 },
  { vendorId: 'websearch', weight: 0.08, sources: [0.9, 0.1, 0, 0], types: [], actions: [], write: 0 },
]

/** The fake deployment's connection calls, most called first, as `AdminApi.getUsageConnections()` gives them. */
export const fakeUsageConnections = (fake: UsageFake, { days = 30 }: AdminUsageQuery = {}): AdminUsageConnection[] => {
  if (fake === 'quiet' || fake === 'none') return []
  const recordedBack = recordedBackFor(fake)
  const byDay = windowDays(days, 0, recordedBack, fake)
  const calls = total(byDay, ({ connectionCalls }) => connectionCalls)
  const callsBefore = total(windowDays(days, days, recordedBack, fake), ({ connectionCalls }) => connectionCalls)
  const weights = total(CONNECTIONS, ({ weight }) => weight)
  return CONNECTIONS.map(({ vendorId, weight, sources, types, actions, write }, index) => {
    const random = seeded(index * 389 + 11)
    const share = weight / weights
    const value = Math.round(calls * share)
    const taken = Math.round(value * write)
    return {
      vendorId,
      name: vendorId === 'websearch' ? 'Web Search' : undefined,
      calls: { value, previous: Math.round(callsBefore * share * (0.7 + random() * 0.5)) },
      actions: taken,
      reads: value - taken,
      bySource: ADMIN_USAGE_CONNECTION_SOURCES.map((source, at) => ({ source, calls: Math.round(value * sources[at]!) })),
      people: Math.max(1, Math.round(30 * Math.sqrt(share))),
      workspaces: Math.max(1, Math.round(40 * share + 2)),
      topResourceTypes: types.map((name, at) => ({ name, calls: Math.round((value * 0.6) / (at + 1)) })),
      topActions: actions.map((name, at) => ({ name, calls: Math.round((taken * 0.6) / (at + 1)) })),
      byDay: byDay.map(({ connectionCalls }) => Math.round(connectionCalls * share)),
    }
  })
}

const GADGETS: { title: string; output?: string; owner: string; workspace: string; reach: number; services: string[]; hooks?: boolean; sharing: AdminUsageSharing }[] = [
  { title: 'Team standup board', output: 'board', owner: 'Grace Hopper', workspace: 'Platform team', reach: 9, services: ['github', 'slack'], hooks: true, sharing: 'shared' },
  { title: 'Customer feedback triage', owner: 'Margaret Hamilton', workspace: 'Support', reach: 6, services: ['google', 'jira'], sharing: 'link' },
  { title: 'Release notes', output: 'document', owner: 'Ada Lovelace', workspace: 'Platform team', reach: 4, services: ['github'], sharing: 'shared' },
  { title: 'Hiring tracker', output: 'sheet', owner: 'Barbara Liskov', workspace: 'People ops', reach: 3, services: ['google'], sharing: 'shared' },
  { title: 'On-call digest', owner: 'Linus Torvalds', workspace: 'Infra', reach: 2, services: ['slack'], hooks: true, sharing: 'link' },
  { title: 'Expense tracker', output: 'sheet', owner: 'Ken Thompson', workspace: 'Personal', reach: 0, services: [], sharing: 'private' },
  { title: 'Reading list', owner: 'Donald Knuth', workspace: 'Personal', reach: 0, services: ['notion'], sharing: 'private' },
  { title: 'Weekly status report', output: 'document', owner: 'Hedy Lamarr', workspace: 'Marketing', reach: 1, services: ['google'], sharing: 'shared' },
  { title: 'Bug bash leaderboard', owner: 'Dennis Ritchie', workspace: 'Platform team', reach: 0, services: ['github'], sharing: 'private' },
  { title: 'Trip planner', owner: 'Rob Pike', workspace: 'Personal', reach: 0, services: [], sharing: 'private' },
]

// The fake deployment's workspaces: the gadgets' own, a personal one for each who keeps gadgets alone, and one with none.
const WORKSPACES: { title: string; owner: string; members: number; sharing: AdminUsageSharing; spend: number; turns: number; createdBack: number }[] = [
  { title: 'Platform team', owner: 'Grace Hopper', members: 9, sharing: 'shared', spend: 118, turns: 420, createdBack: 310 },
  { title: 'Support', owner: 'Margaret Hamilton', members: 6, sharing: 'link', spend: 74, turns: 260, createdBack: 190 },
  { title: 'People ops', owner: 'Barbara Liskov', members: 4, sharing: 'shared', spend: 31, turns: 96, createdBack: 140 },
  { title: 'Infra', owner: 'Linus Torvalds', members: 3, sharing: 'link', spend: 22, turns: 70, createdBack: 250 },
  { title: 'Personal', owner: 'Ken Thompson', members: 1, sharing: 'private', spend: 9.4, turns: 31, createdBack: 80 },
  { title: 'Marketing', owner: 'Hedy Lamarr', members: 3, sharing: 'shared', spend: 17, turns: 48, createdBack: 60 },
  { title: 'Personal', owner: 'Donald Knuth', members: 1, sharing: 'private', spend: 0, turns: 0, createdBack: 220 },
  { title: 'Personal', owner: 'Rob Pike', members: 1, sharing: 'private', spend: 3.2, turns: 12, createdBack: 20 },
  { title: 'Q3 planning', owner: 'Ada Lovelace', members: 2, sharing: 'shared', spend: 0, turns: 0, createdBack: 400 },
]

// Which of them a gadget is in: by title, and a personal one by its owner too.
const workspaceRefOf = (workspace: string, owner: string) => WORKSPACES.findIndex((each) => each.title === workspace && (workspace !== 'Personal' || each.owner === owner))

const gadgetsFor = (fake: UsageFake, days: number): AdminUsageGadget[] => {
  if (fake === 'none') return []
  const quiet = fake === 'quiet'
  const scale = fake === 'recent' ? Math.min(days, 11) / 30 : days / 30
  return GADGETS.map(({ title, output, owner, workspace, reach, services, hooks, sharing }, ref) => {
    const random = seeded(ref * 53 + 5)
    const usersBesidesOwner = quiet ? 0 : reach
    const users = quiet ? 0 : usersBesidesOwner + (random() > 0.2 ? 1 : 0)
    return {
      ref,
      title,
      output,
      workspaceTitle: workspace,
      workspaceRef: workspaceRefOf(workspace, owner),
      owner: { id: idOf(owner), name: owner },
      // Most are made by their workspace's owner; a few by someone working in it, and the oldest by no one known.
      maker: ref % 7 === 3 ? { id: idOf(NAMES[(ref + 2) % NAMES.length]!), name: NAMES[(ref + 2) % NAMES.length]! } : ref % 9 === 8 ? undefined : { id: idOf(owner), name: owner },
      created: dayOf(TODAY - Math.round(5 + random() * 120) * DAY_MS),
      lastUsed: users === 0 ? undefined : dayOf(TODAY - Math.floor(random() * 6) * DAY_MS),
      opens: Math.round(users * (2 + random() * 6) * scale),
      users,
      usersBesidesOwner,
      runs: hooks && !quiet ? Math.round(days * (1 + random() * 3)) : 0,
      workspaceSpend: quiet ? 0 : round2((5 + random() * 60) * scale),
      services: quiet ? [] : services.map((vendorId) => ({ vendorId, ...(vendorId === 'websearch' && { name: 'Web Search' }) })),
      sharing,
      collaborators: sharing === 'private' ? 0 : 1 + Math.round(random() * 4),
    }
  })
}

const date = (day?: string) => (day ? Date.parse(day) : 0)
const direct = (desc: number, direction: 'asc' | 'desc' | undefined) => (direction === 'asc' ? -desc : desc)

/** A page of the fake deployment's gadgets, ordered, searched and paged as the server does. */
export const fakeUsageGadgets = (fake: UsageFake, { days = 30, sort = 'usersBesidesOwner', direction = 'desc', query, filter, sharing, offset = 0, limit = 50 }: AdminUsageGadgetQuery = {}): AdminUsageGadgetPage => {
  const needle = query?.toLowerCase()
  const inactive = new Set(peopleFor(fake, days).filter(({ activeDays }) => activeDays === 0).map(({ id }) => id))
  const matching = gadgetsFor(fake, days)
    .filter(({ title, workspaceTitle, owner }) => !needle || [title, workspaceTitle, owner?.name, owner?.id].some((text) => text?.toLowerCase().includes(needle)))
    .filter(({ users, usersBesidesOwner, created, runs, owner }) => !filter || (
      filter === 'used' ? users > 0
        : filter === 'unused' ? users === 0
          : filter === 'usedByOthers' ? usersBesidesOwner > 0
            : filter === 'madeInWindow' ? created !== undefined
              : filter === 'runsNotOpened' ? runs > 0 && users === 0
                : !owner || inactive.has(owner.id)))
    .toSorted((a, b) => direct(
      sort === 'lastUsed' ? date(b.lastUsed) - date(a.lastUsed)
        : sort === 'created' ? date(b.created) - date(a.created)
          : sort === 'spend' ? b.workspaceSpend - a.workspaceSpend
            : b[sort] - a[sort],
      direction,
    ) || a.ref - b.ref)
  // Counted before the sharing asked for, as the server counts them.
  const bySharing = { private: count(matching, (g) => g.sharing === 'private'), shared: count(matching, (g) => g.sharing === 'shared'), link: count(matching, (g) => g.sharing === 'link') }
  const shown = sharing ? matching.filter((g) => g.sharing === sharing) : matching
  const since = dayOf(TODAY - Math.min(days - 1, 5) * DAY_MS)
  return { gadgets: shown.slice(offset, offset + limit), total: shown.length, next: offset + limit < shown.length ? offset + limit : undefined, bySharing, makersSince: since, gadgetCallsSince: since }
}

const workspacesFor = (fake: UsageFake, days: number): AdminUsageWorkspace[] => {
  if (fake === 'none') return []
  const quiet = fake === 'quiet'
  const scale = fake === 'recent' ? Math.min(days, 11) / 30 : days / 30
  const gadgets = gadgetsFor(fake, days)
  const from = TODAY - (days - 1) * DAY_MS
  return WORKSPACES.map(({ title, owner, members, sharing, spend, turns, createdBack }, ref) => {
    const random = seeded(ref * 31 + 7)
    const held = gadgets.filter(({ workspaceRef }) => workspaceRef === ref)
    const value = quiet ? 0 : round2(spend * scale)
    return {
      ref,
      title,
      owner: { id: idOf(owner), name: owner },
      members,
      sharing,
      spend: { value, previous: fake === 'busy' ? round2(value * (0.5 + random() * 0.9)) : 0 },
      gadgets: held.length,
      gadgetsNew: count(held, ({ created }) => created !== undefined && Date.parse(created) >= from),
      turns: quiet ? 0 : Math.round(turns * scale),
      lastActive: quiet || turns === 0 ? (createdBack > days ? undefined : dayOf(TODAY - createdBack * DAY_MS)) : dayOf(TODAY - Math.floor(random() * 4) * DAY_MS),
      // The oldest from before usage was recorded, so their day is not known.
      created: createdBack > 365 ? undefined : dayOf(TODAY - createdBack * DAY_MS),
    }
  })
}

/** A page of the fake deployment's workspaces, ordered, searched and paged as the server does. */
export const fakeUsageWorkspaces = (fake: UsageFake, { days = 30, sort = 'spend', direction, query, filter, offset = 0, limit = 50 }: AdminUsageWorkspaceQuery = {}): AdminUsageWorkspacePage => {
  const needle = query?.toLowerCase()
  const way = direction ?? (sort === 'title' ? 'asc' : 'desc')
  const inactive = new Set(peopleFor(fake, days).filter(({ activeDays }) => activeDays === 0).map(({ id }) => id))
  const matching = workspacesFor(fake, days)
    .filter(({ title, owner }) => !needle || [title, owner?.name, owner?.id].some((text) => text?.toLowerCase().includes(needle)))
    .filter(({ members, sharing, turns, spend, owner }) => !filter || (
      filter === 'shared' ? members > 1 || sharing === 'link'
        : filter === 'dormant' ? turns === 0 && spend.value === 0
          : !owner || inactive.has(owner.id)))
    .toSorted((a, b) => direct(
      sort === 'title' ? a.title.localeCompare(b.title) * -1
        : sort === 'lastActive' ? date(b.lastActive) - date(a.lastActive)
          : sort === 'created' ? date(b.created) - date(a.created)
            : sort === 'spend' ? b.spend.value - a.spend.value
              : b[sort] - a[sort],
      way,
    ) || b.spend.value - a.spend.value || a.ref - b.ref)
  return { workspaces: matching.slice(offset, offset + limit), total: matching.length, next: offset + limit < matching.length ? offset + limit : undefined }
}

const idle = (person: AdminUsagePerson) => person.activeDays === 0 && person.turns === 0

/** A page of the fake deployment's people, ordered, searched and paged as the server does: the active first. */
export const fakeUsagePeople = (fake: UsageFake, { days = 30, sort = 'spend', direction, query, tier, droppedOff, engaged, model, source, offset = 0, limit = 50 }: AdminUsagePeopleQuery = {}): AdminUsagePeoplePage => {
  if (model !== undefined && source !== undefined) throw new Error('Narrow by a model or a source, not both.')
  const needle = query?.toLowerCase()
  const way = direction ?? (sort === 'name' ? 'asc' : 'desc')
  const matching = peopleFor(fake, days)
    .filter((person) => !needle || person.name.toLowerCase().includes(needle) || person.id.toLowerCase().includes(needle))
    .filter((person) => !tier || person.tier === tier)
    .filter((person) => !engaged || person.tier === 'frequent' || person.tier === 'weekly')
    // Spend on a model is the part of theirs it was their top one for; on a source, a share of it by source.
    .map((person) => (model === undefined && source === undefined ? person : { ...person, spendOn: round2(model !== undefined ? (person.topModel === model ? person.spend * 0.7 : 0) : person.spend * (source === 'chat' ? 0.9 : 0.05)) }))
    .filter((person) => person.spendOn === undefined || person.spendOn > 0)
    // Those the overview counts as dropped off: the last who did nothing in the window.
    .filter((person, _, all) => !droppedOff || (fake === 'busy' && all.filter(idle).slice(0, 2).includes(person)))
    .toSorted((a, b) => Number(idle(a)) - Number(idle(b)) || direct(
      sort === 'name' ? a.name.localeCompare(b.name) * -1 : sort === 'lastActive' ? date(b.lastActive) - date(a.lastActive) : sort === 'spend' ? (b.spendOn ?? b.spend) - (a.spendOn ?? a.spend) : b[sort] - a[sort],
      way,
    ) || a.id.localeCompare(b.id))
  const people = matching.slice(offset, offset + limit)
  return { people, total: matching.length, next: offset + limit < matching.length ? offset + limit : undefined }
}

/** The fake deployment's overview, as `AdminApi.getUsageOverview()` gives it: its totals from the rows the other reads give. */
export const fakeUsageOverview = (fake: UsageFake, { days = 30 }: AdminUsageQuery = {}): AdminUsageOverview => {
  const recordedBack = recordedBackFor(fake)
  const byDay = windowDays(days, 0, recordedBack, fake)
  const before = windowDays(days, days, recordedBack, fake)
  const people = peopleFor(fake, days)
  const active = people.filter(({ activeDays }) => activeDays > 0)
  const builders = count(active, ({ gadgetsBuilt }) => gadgetsBuilt > 0)
  const spend = round2(total(byDay, (day) => day.spend))
  const spendBefore = round2(total(before, (day) => day.spend))
  const toDate = round2(total(windowDays(12, 0, recordedBack, fake), (day) => day.spend))
  const share = (part: number) => round2(spend * part)
  const blueprints = fakeUsageBlueprints(fake, { days })
  const gadgets = gadgetsFor(fake, days)
  const connections = fakeUsageConnections(fake, { days })
  const peopleSpend = total(people, (person) => person.spend)
  const top3 = total(people.toSorted((a, b) => b.spend - a.spend).slice(0, 3), (person) => person.spend)
  const tiers = (tier: AdminUsageTier) => count(people, (person) => person.tier === tier)
  const engaged = count(people, ({ tier }) => tier === 'frequent' || tier === 'weekly')
  const buildersNow = count(active, ({ gadgetsBuilt }) => gadgetsBuilt > 0)
  const chatted = count(active, ({ gadgetsBuilt, turns }) => gadgetsBuilt === 0 && turns > 0)
  const gadgetsOnly = count(active, ({ gadgetsBuilt, turns, gadgetsUsed }) => gadgetsBuilt === 0 && turns === 0 && gadgetsUsed > 0)
  const actions = total(connections, (each) => each.actions)
  return {
    days,
    from: byDay[0]!.day,
    to: byDay.at(-1)!.day,
    trackingSince: fake === 'none' ? undefined : fake === 'recent' ? dayOf(TODAY - recordedBack * DAY_MS) : '2025-10-02',
    updatedAt: Date.now() - 2 * 60_000,
    dataThrough: fake === 'none' ? undefined : Date.now() - 3 * 60_000,
    people: {
      total: people.length,
      active: { value: active.length, previous: Math.round(active.length * 0.8) },
      builders: { value: buildersNow, previous: Math.max(0, builders - 3) },
      chattedOnly: { value: chatted, previous: 12 },
      gadgetsOnly: { value: gadgetsOnly, previous: 1 },
      signedInOnly: { value: active.length - buildersNow - chatted - gadgetsOnly, previous: 2 },
      weeklyActive: byDay.at(-1)!.weeklyActive,
      monthlyActive: active.length,
      reachBuilders: { value: count(active, ({ peopleReached }) => peopleReached > 0), previous: 4 },
      engaged: { value: engaged, previous: Math.round(engaged * 0.85) },
      tiers: { new: tiers('new'), frequent: tiers('frequent'), weekly: tiers('weekly'), occasional: tiers('occasional'), inactive: tiers('inactive') },
      neverActive: fake === 'busy' ? 1 : 0,
      droppedOff: fake === 'busy' ? 2 : 0,
      created: { value: fake === 'busy' ? Math.round(days / 6) : fake === 'recent' ? 3 : 0, previous: fake === 'busy' ? Math.round(days / 7) : 0 },
    },
    workspaces: {
      total: fake === 'none' ? 0 : 214,
      active: { value: fake === 'busy' ? 96 : fake === 'recent' ? 31 : 0, previous: fake === 'busy' ? 88 : 0 },
      created: { value: fake === 'busy' ? 40 : fake === 'recent' ? 12 : 0, previous: fake === 'busy' ? 35 : 0 },
    },
    gadgets: {
      total: gadgets.length,
      created: { value: fake === 'busy' ? 4 : fake === 'recent' ? 2 : 0, previous: fake === 'busy' ? 3 : 0 },
      used: { value: count(gadgets, ({ users }) => users > 0), previous: 6 },
      usedByOthers: { value: count(gadgets, ({ usersBesidesOwner }) => usersBesidesOwner > 0), previous: 4 },
      createdWithoutMaker: count(gadgets, ({ created, maker }) => created !== undefined && maker === undefined),
      users: { value: Math.round(active.length * 0.7), previous: Math.round(active.length * 0.6) },
      runs: { value: total(gadgets, ({ runs }) => runs), previous: Math.round(total(gadgets, ({ runs }) => runs) * 0.8) },
    },
    spend: {
      total: { value: spend, previous: spendBefore },
      confirmed: share(0.86),
      month: { month: '2026-12', toDate, projected: round2((toDate / 12) * 31) },
      byModel: spend === 0
        ? []
        : [
            { model: MODELS[0]!, cost: share(0.55), calls: Math.round(spend * 9), inputTokens: Math.round(spend * 210_000), outputTokens: Math.round(spend * 9_800) },
            { model: MODELS[1]!, cost: share(0.25), calls: Math.round(spend * 1.2), inputTokens: Math.round(spend * 28_000), outputTokens: Math.round(spend * 1_900) },
            { model: MODELS[2]!, cost: share(0.14), calls: Math.round(spend * 3.1), inputTokens: Math.round(spend * 61_000), outputTokens: Math.round(spend * 4_400) },
            { model: MODELS[3]!, cost: share(0.06), calls: Math.round(spend * 22), inputTokens: Math.round(spend * 300_000), outputTokens: Math.round(spend * 6_000) },
          ],
      byPurpose: ADMIN_USAGE_PURPOSES.map((purpose, index) => ({ purpose, cost: share(PURPOSE_SHARES[index]!) })),
      perActivePerson: active.length > 0 ? round2(spend / active.length) : 0,
      topPeopleShare: { people: Math.min(3, count(people, (person) => person.spend > 0)), share: peopleSpend > 0 ? top3 / peopleSpend : 0 },
    },
    blueprints: {
      // A few of the authored ones were first published in the window, none where nothing was copied.
      created: blueprints.length === 0 ? { value: 0, previous: 0 } : fake === 'busy' ? { value: 3, previous: 2 } : { value: 1, previous: 0 },
      instantiations: { value: total(blueprints, ({ instantiations }) => instantiations.value), previous: total(blueprints, ({ instantiations }) => instantiations.previous) },
      saved: round2(total(blueprints, ({ saved }) => saved ?? 0)),
    },
    connections: {
      calls: { value: total(connections, ({ calls }) => calls.value), previous: total(connections, ({ calls }) => calls.previous) },
      actionsTaken: { value: actions, previous: Math.round(actions * 0.7) },
    },
    byDay,
  }
}

/** One person's usage over a window, as `AdminApi.getUsagePerson()` gives it. */
export const fakeUsagePerson = (fake: UsageFake, id: string, { days = 30 }: AdminUsageQuery = {}): AdminUsagePersonDetail => {
  const person = peopleFor(fake, days).find((each) => each.id === id)
  if (!person) throw new Error('No such account.')
  const random = seeded(id.length * 101 + days)
  const byDay = windowDays(days, 0, recordedBackFor(fake), fake).map(({ day }) => {
    const active = person.activeDays > 0 && random() < person.activeDays / days
    return { day, active, spend: active ? round2((person.spend / Math.max(1, person.activeDays)) * (0.5 + random())) : 0 }
  })
  const share = (part: number) => round2(person.spend * part)
  return {
    person,
    days,
    from: byDay[0]!.day,
    to: byDay.at(-1)!.day,
    byDay,
    spendBySource: ADMIN_USAGE_PURPOSES.map((purpose, index) => ({ purpose, cost: share(PURPOSE_SHARES[index]!) })),
    spendByModel: person.spend === 0 ? [] : [{ model: MODELS[0]!, cost: share(0.7), calls: Math.round(person.turns * 3) }, { model: MODELS[2]!, cost: share(0.3), calls: person.turns }],
    connections: person.activeDays === 0 ? [] : [{ vendorId: 'github', reads: 40 + person.turns, actions: 6 }, { vendorId: 'google', reads: 22, actions: 3 }, { vendorId: 'websearch', name: 'Web Search', reads: 12, actions: 0 }],
    workspaces: person.workspaces === 0 ? [] : [{ ref: 0, title: 'Platform team', owner: { id: 'grace.hopper', name: 'Grace Hopper' }, cost: share(0.6), gadgets: 3 }, { ref: 5, title: 'Marketing', owner: { id: 'hedy.lamarr', name: 'Hedy Lamarr' }, cost: share(0.4), gadgets: 1 }],
  }
}

/** One of the fake deployment's gadgets over a window, as `AdminApi.getUsageGadget()` gives it. */
export const fakeUsageGadget = (fake: UsageFake, ref: number, { days = 30 }: AdminUsageQuery = {}): AdminUsageGadgetDetail => {
  const gadget = gadgetsFor(fake, days).find((each) => each.ref === ref)
  if (!gadget) throw new Error('No such gadget.')
  const random = seeded(ref * 131 + 7)
  const byDay = windowDays(days, 0, recordedBackFor(fake), fake).map(({ day }) => ({ day, opens: random() < 0.4 ? Math.round(random() * (gadget.opens / 6 + 1)) : 0, runs: gadget.runs > 0 ? Math.round(random() * (gadget.runs / days) * 2) : 0 }))
  return {
    gadget,
    days,
    from: byDay[0]!.day,
    to: byDay.at(-1)!.day,
    byDay,
    // Only its first gatekeeper has calls of its own recorded, as each gadget's calls are counted only from now on.
    connections: gadget.services.slice(0, 1).map((vendor) => ({ ...vendor, reads: 12 + ref, actions: ref % 3 })),
    gadgetCallsSince: dayOf(TODAY - Math.min(days - 1, 5) * DAY_MS),
  }
}

/** One of the fake deployment's gatekeepers over a window, as `AdminApi.getUsageConnection()` gives it. */
export const fakeUsageConnection = (fake: UsageFake, vendorId: string, { days = 30 }: AdminUsageQuery = {}): AdminUsageConnectionDetail => {
  const connection = fakeUsageConnections(fake, { days }).find((each) => each.vendorId === vendorId)
  if (!connection) throw new Error('No such gatekeeper.')
  const people = peopleFor(fake, days).filter(({ activeDays }) => activeDays > 0).slice(0, 5)
  const gadgets = gadgetsFor(fake, days).filter(({ services }) => services.some((vendor) => vendor.vendorId === vendorId)).slice(0, 5)
  const byDay = windowDays(days, 0, recordedBackFor(fake), fake)
  const share = connection.calls.value / Math.max(1, total(byDay, ({ connectionCalls }) => connectionCalls))
  return {
    connection,
    days,
    from: byDay[0]!.day,
    to: byDay.at(-1)!.day,
    topPeople: people.map(({ id, name }, place) => ({ person: { id, name }, calls: Math.round(connection.calls.value / (place + 2)), actions: Math.round(connection.actions / (place + 2)) })),
    topGadgets: gadgets.map(({ ref, title, workspaceTitle, workspaceRef, owner }, place) => {
      const calls = Math.round(connection.calls.value / (place + 4))
      const hooked = place % 2 === 0 ? Math.round(calls * 0.6) : 0
      return { ref, title, workspaceTitle, workspaceRef, owner, calls, bySource: ADMIN_USAGE_CONNECTION_SOURCES.map((source) => ({ source, calls: source === 'automation' ? hooked : source === 'gadget' ? calls - hooked : 0 })) }
    }),
    byDay: byDay.map(({ day, connectionCallsBySource }) => {
      const bySource = connectionCallsBySource.map(({ source, calls }) => ({ source, calls: Math.round(calls * share) }))
      return { day, calls: total(bySource, ({ calls }) => calls), bySource }
    }),
  }
}

/** One of the fake deployment's blueprints over a window, as `AdminApi.getUsageBlueprint()` gives it. */
export const fakeUsageBlueprint = (fake: UsageFake, ref: number, { days = 30 }: AdminUsageQuery = {}): AdminUsageBlueprintDetail => {
  const blueprint = fakeUsageBlueprints(fake, { days }).find((each) => each.ref === ref)
  if (!blueprint) throw new Error('No such blueprint.')
  const people = peopleFor(fake, days).slice(0, Math.max(1, blueprint.adopters))
  const from = dayOf(TODAY - (days - 1) * DAY_MS)
  const copies = blueprint.byDay.flatMap((made, index) => (made > 0 ? [{ index, made }] : [])).toReversed().map(({ index, made }, place) => {
    const person = people[place % people.length]!
    return { day: dayOf(TODAY - (days - 1 - index) * DAY_MS), person: { id: person.id, name: person.name }, kind: (['workspace', 'added', 'applied'] as const)[place % 3]!, count: made, workspaceTitle: `${blueprint.title}${place > 0 ? ` ${place + 1}` : ''}`, owner: { id: person.id, name: person.name } }
  })
  return {
    blueprint,
    days,
    from,
    to: dayOf(TODAY),
    adopters: people.map(({ id, name }) => ({ person: { id, name }, copies: count(copies, (copy) => copy.person.id === id), lastCopied: copies.find((copy) => copy.person.id === id)?.day ?? dayOf(TODAY) })).filter(({ copies: made }) => made > 0),
    copies,
    byDay: blueprint.byDay,
  }
}

/** One of the fake deployment's workspaces over a window, as `AdminApi.getUsageWorkspace()` gives it. */
export const fakeUsageWorkspace = (fake: UsageFake, ref: number, { days = 30 }: AdminUsageQuery = {}): AdminUsageWorkspaceDetail => {
  const workspace = workspacesFor(fake, days).find((each) => each.ref === ref)
  if (!workspace) throw new Error('No such workspace.')
  const random = seeded(ref * 211 + days)
  const byDay = windowDays(days, 0, recordedBackFor(fake), fake).map(({ day, active }) => {
    const busy = workspace.turns > 0 && active > 0 && random() < 0.75
    return { day, spend: busy ? round2((workspace.spend.value / days) * (0.4 + random() * 1.2)) : 0, turns: busy ? Math.round((workspace.turns / days) * (0.4 + random() * 1.2)) : 0 }
  })
  // Its owner first, then the others by name.
  const others = NAMES.filter((name) => name !== workspace.owner?.name).slice(ref, ref + workspace.members - 1).toSorted((a, b) => a.localeCompare(b))
  return {
    workspace,
    days,
    from: byDay[0]!.day,
    to: byDay.at(-1)!.day,
    byDay,
    members: [...(workspace.owner ? [workspace.owner] : []), ...others.map((name) => ({ id: idOf(name), name }))],
    gadgets: gadgetsFor(fake, days).filter(({ workspaceRef }) => workspaceRef === ref).map(({ ref: gadget, title }) => ({ ref: gadget, title })).toSorted((a, b) => a.title.localeCompare(b.title)),
  }
}
