import type { ReactNode } from 'react'
import { ArrowRight01Icon } from '@/components/icons'
import { ADMIN_USAGE_TIER_DAYS, type AdminUsageCount, type AdminUsageOverview, type AdminUsageTier } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { SettingsCard, SettingsGroup } from '@gadgets/ui'
import { TONE_BG, type ChartTone } from '@/components/chartTones'
import { DailyChart } from '@/components/DailyChart'
import { SegmentBar } from '@/components/SegmentBar'
import { formatTokenCount } from '@/components/usageFormat'
import {
  comparesWithBefore, firstRecordedDay, formatAxisMoney, formatCompactCount, formatCount, formatDay, formatLongDay, formatMoney, formatMonthName, formatShare,
  modelName, SOURCE_DETAILS, SOURCE_NAMES, type UsageDrill,
} from './usageFigures'
import { UsageHint } from './UsageHint'
import { useAdminSettings } from '../useAdminSettings'
import { ADOPTION_TONES, BUILT_TONE, MONEY_TONE, PEOPLE_TONE, SOURCE_TONES, TIER_TONES } from './usagePalette'
import { ChangeLine, ChangeNote } from './UsageSummary'

// The views a figure can lead to, by name, as their tabs say it.
const VIEW_NAMES: Record<UsageDrill['view'], string> = { people: 'People', gadgets: 'Gadgets', gatekeepers: 'Gatekeepers', blueprints: 'Blueprints' }

// A figure that leads to the view listing what it counts: the figure is the link, the view's name
// said to whatever reads it out and on pointing.
const Drill = ({ to, onDrill, children }: { to: UsageDrill; onDrill: (to: UsageDrill) => void; children: ReactNode }) => (
  <button
    type="button"
    title={`Show in ${VIEW_NAMES[to.view]}`}
    onClick={() => onDrill(to)}
    className="cursor-pointer rounded-sm tabular-nums decoration-current/40 underline-offset-4 hover:underline focus-visible:outline-offset-2"
  >
    {children}
    <span className="sr-only">, show in {VIEW_NAMES[to.view]}</span>
  </button>
)

type LineProps = {
  label: ReactNode
  /** The fixed span it counts over where that is not the window, said after the label: "last 28 days". */
  span?: string
  change?: AdminUsageCount
  days: number
  /** Anything that qualifies the value, quieter, after it. */
  after?: string
  /** Where the value leads, as a link. */
  to?: UsageDrill
  onDrill?: (to: UsageDrill) => void
  children: ReactNode
}

// A figure under a tile's headline, its value at the line's end; how it moved before the value, and
// anything that qualifies it, quieter, after.
const Line = ({ label, span, change, days, after, to, onDrill, children }: LineProps) => (
  <div className="flex items-baseline justify-between gap-4 border-t border-kumo-line py-3 first:border-t-0">
    <dt className="min-w-0 flex-1 text-kumo-subtle">
      {label}
      {span && <span className="block text-sm">{span}</span>}
    </dt>
    <dd className="flex shrink-0 items-baseline gap-2 text-kumo-default tabular-nums">
      {change && <ChangeNote count={change} days={days} className="text-sm text-kumo-subtle" />}
      {to && onDrill ? <Drill to={to} onDrill={onDrill}>{children}</Drill> : children}
      {after && <span className="text-sm text-kumo-subtle">{after}</span>}
    </dd>
  </div>
)

type OutputProps = {
  label: string
  hint: string
  count: AdminUsageCount
  days: number
  compare: boolean
  to: UsageDrill
  onDrill: (to: UsageDrill) => void
}

// One of what the deployment turned out in the window, at the top of the overview, leading to the view that lists it.
const Output = ({ label, hint, count, days, compare, to, onDrill }: OutputProps) => (
  <li className="flex min-w-0 flex-col py-4">
    <span className="text-sm text-kumo-subtle"><UsageHint hint={hint}>{label}</UsageHint></span>
    <button
      type="button"
      onClick={() => onDrill(to)}
      className="group mt-1 flex cursor-pointer items-center gap-1.5 self-start rounded-sm text-2xl font-medium text-kumo-default tabular-nums focus-visible:outline-offset-2"
    >
      {formatCount(count.value)}
      <span className="sr-only">, show in {VIEW_NAMES[to.view]}</span>
      <ArrowRight01Icon aria-hidden="true" className="size-4 text-kumo-subtle opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none" />
    </button>
    {compare && <ChangeNote count={count} days={days} className="mt-0.5 text-sm text-kumo-subtle" />}
  </li>
)

// A heading inside a tile, over lines that are of something other than the window.
const LineHeading = ({ children }: { children: ReactNode }) => (
  <div className="border-t border-kumo-line pt-4 pb-1 text-sm font-medium text-kumo-subtle">{children}</div>
)

type TileProps = {
  title: ReactNode
  /** The figure the tile is for, large. */
  value: string
  /** What the figure counts, after it. */
  unit?: string
  /** How it moved from the window before, under it. */
  change?: AdminUsageCount
  /** What is said under it otherwise, quieter. */
  note?: ReactNode
  days: number
  children: ReactNode
}

// One of the headline figures, on a surface of its own, with what goes with it under it.
const Tile = ({ title, label, value, unit, change, note, days, children }: TileProps & { label: string }) => (
  <SettingsCard>
    <section aria-label={label} className="flex flex-col border-b border-kumo-line py-4">
      <h3 className="text-sm text-kumo-subtle">{title}</h3>
      <p className="mt-1 text-kumo-subtle">
        <span className="text-2xl font-medium text-kumo-default tabular-nums">{value}</span>
        {unit && <> {unit}</>}
      </p>
      {change && (
        <p className="mt-0.5 text-sm text-kumo-subtle">
          <ChangeLine count={change} days={days} />
        </p>
      )}
      {note && <p className="mt-0.5 text-sm text-kumo-subtle">{note}</p>}
    </section>
    <dl className="flex flex-col">{children}</dl>
  </SettingsCard>
)

// A share of the largest, as a bar under a row's name, in the colour of what it is.
const Meter = ({ part, whole, tone }: { part: number; whole: number; tone: ChartTone }) => (
  <span aria-hidden="true" className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-kumo-contrast/6">
    <span className={cn('block h-full rounded-full', TONE_BG[tone])} style={{ width: `${whole > 0 ? Math.max(part > 0 ? 1.5 : 0, (part / whole) * 100) : 0}%` }} />
  </span>
)

// A card's own heading, over its rows.
const CardTitle = ({ children }: { children: ReactNode }) => (
  <h3 className="border-b border-kumo-line py-4 font-medium text-kumo-default">{children}</h3>
)

/** How often someone comes, in plain words, as every view says it. */
export const TIER_NAMES: Record<AdminUsageTier, string> = { new: 'New', frequent: 'Most days', weekly: 'Weekly', occasional: 'Now and then', inactive: 'Not active' }

const TIERS = [
  { key: 'new', label: 'New', hint: `Accounts under ${ADMIN_USAGE_TIER_DAYS} days old, too new to judge` },
  { key: 'frequent', label: 'Most days', hint: `Active on 16 or more of their last ${ADMIN_USAGE_TIER_DAYS} days` },
  { key: 'weekly', label: 'Weekly', hint: `Active on 4 to 15 of their last ${ADMIN_USAGE_TIER_DAYS} days` },
  { key: 'occasional', label: 'Now and then', hint: `Active on 1 to 3 of their last ${ADMIN_USAGE_TIER_DAYS} days` },
  { key: 'inactive', label: 'Not active', hint: `Not active in their last ${ADMIN_USAGE_TIER_DAYS} days` },
] as const satisfies { key: AdminUsageTier; label: string; hint: string }[]

// What active people did, each in one part, so that the parts add up to them.
const ADOPTION = [
  { key: 'builders', label: 'Built', hint: 'Made or changed a gadget or automation, or published a blueprint' },
  { key: 'chattedOnly', label: 'Chatted only', hint: 'Started an agent turn, but built nothing' },
  { key: 'gadgetsOnly', label: 'Used gadgets only', hint: 'Opened a gadget, but neither built nor chatted' },
  { key: 'signedInOnly', label: 'Signed in only', hint: 'Began a session, and nothing more' },
] as const

type KeyProps = {
  tone: ChartTone
  label: string
  hint: string
  value: number
  /** Where its count leads, as a link. */
  to?: UsageDrill
  onDrill?: (to: UsageDrill) => void
}

// A part of a bar's key: its colour, its name and how many, which leads to those it counts where it can.
const Key = ({ tone, label, hint, value, to, onDrill }: KeyProps) => (
  <li className="flex items-center gap-1.5">
    <span aria-hidden="true" className={cn('size-2 rounded-full', TONE_BG[tone])} />
    <UsageHint hint={hint}>{label}</UsageHint>
    <span className="text-kumo-default tabular-nums">{to && onDrill ? <Drill to={to} onDrill={onDrill}>{formatCount(value)}</Drill> : formatCount(value)}</span>
  </li>
)

/**
 * The deployment's use over a window, at a glance: who used it, what it cost and how far what was
 * built reached, each against the window before where that was recorded all through; how people
 * came to build and how often they came; activity, and spend by source, by day; and where the
 * spend went, by model and by source. What was billed through AI Gateway is said only where the
 * deployment provides models through it, as the Gateway models settings say.
 */
export const UsageOverview = ({ overview, onDrill }: { overview: AdminUsageOverview; onDrill: (to: UsageDrill) => void }) => {
  const { days, from, trackingSince, people, spend, gadgets, blueprints, connections, byDay } = overview
  // Against a window before that was not recorded all through, every change would read as growth.
  const compare = comparesWithBefore(from, days, trackingSince)
  const firstKnown = firstRecordedDay(byDay.map(({ day }) => day), trackingSince)
  const against = (count: AdminUsageCount) => (compare ? count : undefined)
  const dayLabels = byDay.map(({ day }) => formatDay(day))
  const dayNames = byDay.map(({ day }) => formatLongDay(day))
  const topModel = Math.max(0, ...spend.byModel.map(({ cost }) => cost))
  const topPurpose = Math.max(0, ...spend.byPurpose.map(({ cost }) => cost))
  const purposes = spend.byPurpose.map(({ purpose }) => purpose)
  const leaders = spend.topPeopleShare.people
  const settings = useAdminSettings()
  const viaGateway = settings.state.status === 'ready' && Boolean(settings.state.view.gatewayModels)
  const weekly = byDay.some(({ weeklyActive }) => weeklyActive > 0)

  return (
    <>
      {/* What the deployment turned out, before what it cost, each leading to the view that lists it; then the tiles, side by side where the part is wide enough for all three. */}
      <div className="flex flex-col gap-3 @container">
        <SettingsCard>
          <ul aria-label="What was made and done" className="grid grid-cols-2 gap-x-6 @2xl:grid-cols-4">
            <Output label="Gadgets built" hint="Gadgets made in this time, from scratch or from a blueprint" count={gadgets.created} days={days} compare={compare} to={{ view: 'gadgets', sort: 'created' }} onDrill={onDrill} />
            <Output label="Gadgets opened" hint="Different gadgets anyone opened in this time" count={gadgets.used} days={days} compare={compare} to={{ view: 'gadgets', filter: 'used' }} onDrill={onDrill} />
            <Output label="Actions in services" hint="Things gatekeepers did in connected services, such as mail sent or an issue filed" count={connections.actionsTaken} days={days} compare={compare} to={{ view: 'gatekeepers' }} onDrill={onDrill} />
            <Output label="Blueprint copies" hint="Gadgets made from a blueprint in this time" count={blueprints.instantiations} days={days} compare={compare} to={{ view: 'blueprints' }} onDrill={onDrill} />
          </ul>
        </SettingsCard>
        <div className="grid gap-3 @2xl:grid-cols-3">
          <Tile
            title="People"
            label="People"
            value={formatCount(people.active.value)}
            unit={`of ${formatCount(people.total)} active${people.total > 0 ? ` (${formatShare(people.active.value, people.total)})` : ''}`}
            change={against(people.active)}
            days={days}
          >
            <Line label={<UsageHint hint={`Active in the ${days} days before, not in these`}>Dropped off</UsageHint>} days={days} to={{ view: 'people', droppedOff: true }} onDrill={onDrill}>{formatCount(people.droppedOff)}</Line>
            <Line label={<UsageHint hint={`Accounts made in this time, of ${formatCount(people.total)} in all`}>New accounts</UsageHint>} change={against(people.created)} days={days}>{formatCount(people.created.value)}</Line>
            <Line label={<UsageHint hint={`Active on 8 or more of their last ${ADMIN_USAGE_TIER_DAYS} days, new accounts left out`}>Engaged</UsageHint>} span={`last ${ADMIN_USAGE_TIER_DAYS} days`} change={against(people.engaged)} days={days} to={{ view: 'people', sort: 'activeDays' }} onDrill={onDrill}>
              {formatCount(people.engaged.value)}
            </Line>
            {people.monthlyActive > 0 && (
              <Line label={<UsageHint hint="People active in the last 7 days, of those active in the last 30">Weekly of monthly</UsageHint>} span="last 30 days" days={days}>
                {formatShare(people.weeklyActive, people.monthlyActive)}
              </Line>
            )}
          </Tile>
          <Tile
            title={<UsageHint hint="What models cost for chats, agents, automations and gadgets: as AI Gateway priced it where it did, and at list prices otherwise">Spend</UsageHint>}
            label="Spend"
            value={formatMoney(spend.total.value)}
            change={against(spend.total)}
            note={viaGateway ? `${formatMoney(spend.confirmed)} priced · ${formatMoney(Math.max(0, spend.total.value - spend.confirmed))} estimated` : undefined}
            days={days}
          >
            <Line label="Per active person" days={days} to={{ view: 'people', sort: 'spend' }} onDrill={onDrill}>{formatMoney(spend.perActivePerson)}</Line>
            {leaders > 0 && (
              <Line label={<UsageHint hint="The share of spend charged to the people who spent most">{`Top ${leaders} ${leaders === 1 ? 'person' : 'people'}`}</UsageHint>} days={days} to={{ view: 'people', sort: 'spend' }} onDrill={onDrill}>
                {formatShare(spend.topPeopleShare.share, 1)}
              </Line>
            )}
            {/* The calendar month, apart from the window, so that the two are not read as one. */}
            <LineHeading>This month, {formatMonthName(spend.month.month)}</LineHeading>
            <Line label="So far" days={days}>{formatMoney(spend.month.toDate)}</Line>
            <Line label={<UsageHint hint="This month’s spend so far, carried on at its daily rate to the month’s end">Projected</UsageHint>} days={days}>{formatMoney(spend.month.projected)}</Line>
          </Tile>
          <Tile
            title="Gadgets"
            label="Gadgets"
            value={formatCount(gadgets.used.value)}
            unit={`of ${formatCount(gadgets.total)} opened`}
            change={against(gadgets.used)}
            days={days}
          >
            <Line label={<UsageHint hint="Gadgets someone besides their maker opened">Used beyond their maker</UsageHint>} change={against(gadgets.usedByOthers)} days={days} to={{ view: 'gadgets', sort: 'usersBesidesOwner' }} onDrill={onDrill}>
              {formatCount(gadgets.usedByOthers.value)}
            </Line>
            <Line label={<UsageHint hint="People who opened any gadget">Using gadgets</UsageHint>} change={against(gadgets.users)} days={days} to={{ view: 'people', sort: 'gadgetsUsed' }} onDrill={onDrill}>{formatCount(gadgets.users.value)}</Line>
            <Line label={<UsageHint hint="People who own a gadget someone else opened">Their makers</UsageHint>} change={against(people.reachBuilders)} days={days} to={{ view: 'people', sort: 'peopleReached' }} onDrill={onDrill}>{formatCount(people.reachBuilders.value)}</Line>
            <Line label={<UsageHint hint="Times a schedule, event or callback woke a gadget">Automation runs</UsageHint>} change={against(gadgets.runs)} days={days} to={{ view: 'gadgets' }} onDrill={onDrill}>{formatCount(gadgets.runs.value)}</Line>
          </Tile>
        </div>
      </div>
      <SettingsGroup title="Adoption" plain>
        <SettingsCard>
          <div className="flex flex-col gap-5 py-5">
            <div className="flex flex-col gap-3">
              <h4 className="text-sm text-kumo-subtle">What the {formatCount(people.active.value)} active people did</h4>
              <SegmentBar segments={ADOPTION.map(({ key }) => ({ id: key, value: people[key].value, tone: ADOPTION_TONES[key] }))} />
              <ul aria-label="What active people did" className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-kumo-subtle">
                {ADOPTION.map(({ key, label, hint }) => <Key key={key} tone={ADOPTION_TONES[key]} label={label} hint={hint} value={people[key].value} />)}
              </ul>
            </div>
            <div className="flex flex-col gap-3 border-t border-kumo-line pt-5">
              <h4 className="text-sm text-kumo-subtle">How often each of the {formatCount(people.total)} accounts comes, over their last {ADMIN_USAGE_TIER_DAYS} days</h4>
              <SegmentBar segments={TIERS.map(({ key }) => ({ id: key, value: people.tiers[key], tone: TIER_TONES[key] }))} />
              <ul aria-label="How often people came" className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-kumo-subtle">
                {TIERS.map(({ key, label, hint }) => <Key key={key} tone={TIER_TONES[key]} label={label} hint={hint} value={people.tiers[key]} to={{ view: 'people', tier: key }} onDrill={onDrill} />)}
              </ul>
            </div>
          </div>
        </SettingsCard>
      </SettingsGroup>
      <SettingsGroup title="Active per day" plain>
        <SettingsCard>
          <div className="py-4">
            <DailyChart
              aria-label="Active people, weekly active people, builders and people using gadgets by day"
              kind="line"
              days={dayLabels}
              dayNames={dayNames}
              series={[
                { label: 'Active', values: byDay.map(({ active }) => active), tone: PEOPLE_TONE },
                ...(weekly ? [{ label: 'Weekly active', values: byDay.map(({ weeklyActive }) => weeklyActive), tone: 'neutral' as const, dashed: true }] : []),
                { label: 'Built', values: byDay.map(({ builders }) => builders), tone: BUILT_TONE },
                { label: 'Using gadgets', values: byDay.map(({ gadgetUsers }) => gadgetUsers), tone: SOURCE_TONES.gadget },
              ]}
              formatValue={formatCount}
              formatTick={formatCompactCount}
              integer
              firstKnown={firstKnown}
              partialLast
            />
          </div>
        </SettingsCard>
      </SettingsGroup>
      <SettingsGroup title="Spend" plain>
        <SettingsCard>
          <div className="py-4">
            <DailyChart
              aria-label="Spend by day, by source"
              kind="bar"
              days={dayLabels}
              dayNames={dayNames}
              series={purposes.map((purpose) => ({
                label: SOURCE_NAMES[purpose],
                values: byDay.map(({ spendBySource }) => spendBySource.find((each) => each.purpose === purpose)?.cost ?? 0),
                tone: SOURCE_TONES[purpose],
              }))}
              formatValue={formatMoney}
              formatTick={formatAxisMoney}
              firstKnown={firstKnown}
              partialLast
            />
          </div>
        </SettingsCard>
        {/* Apart from the chart by a little more than the group's own gap, as the tiles are from the charts. */}
        <div className="mt-2 @container">
          <div className="grid items-start gap-3 @2xl:grid-cols-2">
            <SettingsCard>
              <CardTitle>By model</CardTitle>
              {spend.byModel.length === 0
                ? <p className="py-4 text-kumo-subtle">No spend in this time.</p>
                : (
                    <ul aria-label="Spend by model" className="flex flex-col">
                      {spend.byModel.map(({ model, cost, calls, inputTokens, outputTokens }) => (
                        <li key={model} className="border-t border-kumo-line py-3 first:border-t-0">
                          <div className="flex items-baseline justify-between gap-4">
                            <span title={model} className="min-w-0 truncate text-kumo-default">{modelName(model)}</span>
                            <span className="shrink-0 text-kumo-default tabular-nums">
                              <span className="me-2 text-sm text-kumo-subtle">{formatShare(cost, spend.total.value)}</span>
                              {formatMoney(cost)}
                            </span>
                          </div>
                          <Meter part={cost} whole={topModel} tone={MONEY_TONE} />
                          <p className="mt-1.5 text-sm text-kumo-subtle tabular-nums">
                            {formatCount(calls)} {calls === 1 ? 'call' : 'calls'} · {formatTokenCount(inputTokens)} in · {formatTokenCount(outputTokens)} out
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
            </SettingsCard>
            <SettingsCard>
              <CardTitle>By source</CardTitle>
              <ul aria-label="Spend by source" className="flex flex-col">
                {spend.byPurpose.map(({ purpose, cost }) => (
                  <li key={purpose} className="border-t border-kumo-line py-3 first:border-t-0">
                    <div className="flex items-baseline justify-between gap-4">
                      <span className="min-w-0 text-kumo-default">{SOURCE_NAMES[purpose]}</span>
                      <span className="shrink-0 text-kumo-default tabular-nums">
                        <span className="me-2 text-sm text-kumo-subtle">{formatShare(cost, spend.total.value)}</span>
                        {formatMoney(cost)}
                      </span>
                    </div>
                    <Meter part={cost} whole={topPurpose} tone={SOURCE_TONES[purpose]} />
                    <p className="mt-1.5 text-sm text-kumo-subtle">{SOURCE_DETAILS[purpose]}</p>
                  </li>
                ))}
              </ul>
            </SettingsCard>
          </div>
        </div>
      </SettingsGroup>
    </>
  )
}
