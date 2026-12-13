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
  modelName, SOURCE_DETAILS, SOURCE_NAMES, type UsageDrill, USAGE_SO_FAR,
} from './usageFigures'
import { UsageHint } from './UsageHint'
import { useAdminSettings } from '../useAdminSettings'
import { ADOPTION_TONES, BUILT_TONE, MONEY_TONE, PEOPLE_TONE, SOURCE_TONES, TIER_TONES } from './usagePalette'
import { ChangeNote } from './UsageSummary'

// The views a figure can lead to, by name, as their tabs say it.
const VIEW_NAMES: Record<UsageDrill['view'], string> = { people: 'People', gadgets: 'Gadgets', gatekeepers: 'Gatekeepers', blueprints: 'Blueprints' }

type DrillProps = {
  /** What the figure is, for its name: "Dropped off". */
  name: string
  /** The figure as it is shown. */
  value: string
  to: UsageDrill
  onDrill: (to: UsageDrill) => void
  className?: string
  children: ReactNode
}

// A figure that leads to the view listing what it counts: the figure with a chevron always beside
// it, and the button over the whole of what it is in (which is `relative isolate`, and a `group`),
// lit under it on pointing, so that anywhere on the row leads there. A hint in its label stays a
// hint, as it is over the button's reach. Named with the label, the figure and where it leads.
const Drill = ({ name, value, to, onDrill, className, children }: DrillProps) => (
  <button
    type="button"
    aria-label={`${name}: ${value}, show in ${VIEW_NAMES[to.view]}`}
    title={`Show in ${VIEW_NAMES[to.view]}`}
    onClick={() => onDrill(to)}
    className={cn(
      'flex cursor-pointer items-center gap-1 tabular-nums outline-none',
      'after:absolute after:-inset-x-2 after:inset-y-0 after:-z-10 after:rounded-lg group-hover:after:bg-kumo-contrast/4',
      'focus-visible:after:outline-2 focus-visible:after:outline-solid focus-visible:after:[outline-color:-webkit-focus-ring-color]',
      className,
    )}
  >
    {children}
    <ArrowRight01Icon aria-hidden="true" className="size-3.5 shrink-0 text-kumo-subtle" />
  </button>
)

type LineProps = {
  label: string
  /** More about what it counts, on pointing at its label. */
  hint?: string
  /** The fixed span it counts over where that is not the window, said after the label: "last 28 days". */
  span?: string
  change?: AdminUsageCount
  days: number
  /** Where the value leads, as a link. */
  to?: UsageDrill
  onDrill?: (to: UsageDrill) => void
  /** The figure, as it is shown. */
  value: string
}

// A figure under a tile's headline, its value at the line's end, how it moved before the value; the
// whole row a link where it leads somewhere.
const Line = ({ label, hint, span, change, days, to, onDrill, value }: LineProps) => (
  <div className={cn('flex items-baseline justify-between gap-4 border-t border-kumo-line py-3 first:border-t-0', to && 'group relative isolate')}>
    <dt className="min-w-0 flex-1 text-kumo-subtle">
      {hint ? <UsageHint hint={hint}>{label}</UsageHint> : label}
      {span && <span className="block text-sm">{span}</span>}
    </dt>
    <dd className="flex shrink-0 items-baseline gap-2 text-kumo-default tabular-nums">
      {change && <ChangeNote count={change} days={days} />}
      {to && onDrill ? <Drill name={label} value={value} to={to} onDrill={onDrill} className="self-center">{value}</Drill> : value}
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
  /** Said under it, quieter: what it counts that its list does not show. */
  note?: string
}

// One of what the deployment turned out in the window, at the top of the overview, leading to the view that lists it.
const Output = ({ label, hint, count, days, compare, to, onDrill, note }: OutputProps) => (
  <li className="group relative isolate flex min-w-0 flex-col py-4">
    <span className="self-start text-sm text-kumo-subtle"><UsageHint hint={hint}>{label}</UsageHint></span>
    <Drill name={label} value={formatCount(count.value)} to={to} onDrill={onDrill} className="mt-1 self-start text-2xl font-medium text-kumo-default">
      {formatCount(count.value)}
    </Drill>
    {compare && <ChangeNote count={count} days={days} className="mt-0.5 self-start" />}
    {note && <span className="mt-0.5 text-sm text-kumo-subtle">{note}</span>}
  </li>
)

// A heading inside a tile, over lines that are of something other than the window.
const LineHeading = ({ children }: { children: ReactNode }) => (
  <div className="border-t border-kumo-line pt-4 pb-1 text-sm font-medium text-kumo-subtle">{children}</div>
)

type TileProps = {
  label: string
  /** More about what the tile counts, on pointing at its title. */
  hint?: string
  /** The figure the tile is for, large. */
  value: string
  /** What the figure counts, after it. */
  unit?: string
  /** How it moved from the window before, under it. */
  change?: AdminUsageCount
  /** What is said under it otherwise, quieter. */
  note?: ReactNode
  days: number
  /** Where the figure leads, as a link. */
  to: UsageDrill
  onDrill: (to: UsageDrill) => void
  children: ReactNode
}

// One of the headline figures, on a surface of its own, leading to the view that lists it, with
// what goes with it under it.
const Tile = ({ label, hint, value, unit, change, note, days, to, onDrill, children }: TileProps) => (
  <SettingsCard>
    <section aria-label={label} className="group relative isolate flex flex-col border-b border-kumo-line py-4">
      <h3 className="self-start text-sm text-kumo-subtle">{hint ? <UsageHint hint={hint}>{label}</UsageHint> : label}</h3>
      <p className="mt-1 flex items-baseline gap-1.5 text-kumo-subtle">
        <Drill name={label} value={unit ? `${value} ${unit}` : value} to={to} onDrill={onDrill} className="self-center text-2xl font-medium text-kumo-default">{value}</Drill>
        {unit && <span aria-hidden="true">{unit}</span>}
      </p>
      {change && <ChangeNote count={change} days={days} className="mt-0.5 self-start" />}
      {note && <p className="mt-0.5 text-sm text-kumo-subtle">{note}</p>}
    </section>
    <dl className="flex flex-col">{children}</dl>
  </SettingsCard>
)

// What spend on no model in particular is listed as, by model, which no one can be narrowed to.
const OTHER_MODEL = 'other'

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
  { key: 'new', label: 'New', hint: `Accounts under ${ADMIN_USAGE_TIER_DAYS} days old that have been active, too new to judge` },
  { key: 'frequent', label: 'Most days', hint: `Active on 16 or more of their last ${ADMIN_USAGE_TIER_DAYS} days` },
  { key: 'weekly', label: 'Weekly', hint: `Active on 4 to 15 of their last ${ADMIN_USAGE_TIER_DAYS} days` },
  { key: 'occasional', label: 'Now and then', hint: `Active on 1 to 3 of their last ${ADMIN_USAGE_TIER_DAYS} days` },
  { key: 'inactive', label: 'Not active', hint: `Not active in their last ${ADMIN_USAGE_TIER_DAYS} days, new accounts not yet active and those never active included` },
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
  /** Said after the count, quieter: "2 never active". */
  note?: string
}

// A part of a bar's key: its colour, its name and how many, which leads to those it counts where it can.
const Key = ({ tone, label, hint, value, to, onDrill, note }: KeyProps) => (
  <li className={cn('flex items-center gap-1.5', to && 'group relative isolate')}>
    {/* The empty track's colour, ringed so that its swatch shows. */}
    <span aria-hidden="true" className={cn('size-2 rounded-full', TONE_BG[tone], tone === 'track' && 'ring-1 ring-kumo-line ring-inset')} />
    <UsageHint hint={hint}>{label}</UsageHint>
    <span className="text-kumo-default tabular-nums">
      {to && onDrill ? <Drill name={label} value={formatCount(value)} to={to} onDrill={onDrill}>{formatCount(value)}</Drill> : formatCount(value)}
    </span>
    {note && <span className="text-kumo-subtle">({note})</span>}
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
            <Output
              label="Gadgets built"
              hint="Gadgets made in this time that still exist, from scratch or from a blueprint"
              // Those People credits to no one, so that its builders' gadgets add up to this.
              note={gadgets.createdWithoutMaker > 0 ? `${formatCount(gadgets.createdWithoutMaker)} made before makers were recorded` : undefined}
              count={gadgets.created} days={days} compare={compare} to={{ view: 'gadgets', filter: 'madeInWindow', sort: 'created' }} onDrill={onDrill} />
            <Output label="Used by others" hint="Gadgets someone besides their maker opened in this time" count={gadgets.usedByOthers} days={days} compare={compare} to={{ view: 'gadgets', filter: 'usedByOthers' }} onDrill={onDrill} />
            <Output label="Actions in services" hint="Things gatekeepers did in connected services, such as mail sent or an issue filed" count={connections.actionsTaken} days={days} compare={compare} to={{ view: 'gatekeepers' }} onDrill={onDrill} />
            <Output label="Blueprint copies" hint="Blueprints used in this time: gadgets made from one, and ones applied to an existing gadget" count={blueprints.instantiations} days={days} compare={compare} to={{ view: 'blueprints' }} onDrill={onDrill} />
          </ul>
        </SettingsCard>
        <div className="grid gap-3 @2xl:grid-cols-3">
          <Tile
            label="People"
            value={formatCount(people.active.value)}
            unit={`of ${formatCount(people.total)} active${people.total > 0 ? ` (${formatShare(people.active.value, people.total)})` : ''}`}
            change={against(people.active)}
            days={days}
            to={{ view: 'people', sort: 'lastActive' }}
            onDrill={onDrill}
          >
            <Line label="Dropped off" hint={`Active in the ${days} days before, not in these`} days={days} to={{ view: 'people', droppedOff: true }} onDrill={onDrill} value={formatCount(people.droppedOff)} />
            <Line label="New accounts" hint={`Accounts under ${ADMIN_USAGE_TIER_DAYS} days old, of ${formatCount(people.total)} in all`} span={`last ${ADMIN_USAGE_TIER_DAYS} days`} change={against(people.created)} days={days} value={formatCount(people.created.value)} />
            <Line
              label="Engaged"
              hint={`Active most days or weekly: on 4 or more of their last ${ADMIN_USAGE_TIER_DAYS} days, accounts under ${ADMIN_USAGE_TIER_DAYS} days old left out`}
              span={`last ${ADMIN_USAGE_TIER_DAYS} days`}
              change={against(people.engaged)}
              days={days}
              to={{ view: 'people', engaged: true, sort: 'activeDays' }}
              onDrill={onDrill}
              value={formatCount(people.engaged.value)}
            />
            {people.monthlyActive > 0 && (
              <Line label="Weekly of monthly" hint="People active in the last 7 days, of those active in the last 30" span="last 30 days" days={days} value={formatShare(people.weeklyActive, people.monthlyActive)} />
            )}
          </Tile>
          <Tile
            label="Spend"
            hint="What models cost for chats, agents, automations and gadgets: as AI Gateway priced it where it did, and at list prices otherwise"
            value={formatMoney(spend.total.value)}
            change={against(spend.total)}
            note={viaGateway ? `${formatMoney(spend.confirmed)} priced by AI Gateway · ${formatMoney(Math.max(0, spend.total.value - spend.confirmed))} estimated at list price` : undefined}
            days={days}
            to={{ view: 'people', sort: 'spend' }}
            onDrill={onDrill}
          >
            <Line label="Per active person" hint="Spend divided among the people active in this time" days={days} to={{ view: 'people', sort: 'spend' }} onDrill={onDrill} value={formatMoney(spend.perActivePerson)} />
            {leaders > 0 && (
              <Line
                label={`Top ${leaders} ${leaders === 1 ? 'person' : 'people'}`}
                hint="The share of spend charged to the people who spent most"
                days={days}
                to={{ view: 'people', sort: 'spend' }}
                onDrill={onDrill}
                value={formatShare(spend.topPeopleShare.share, 1)}
              />
            )}
            {/* The calendar month, apart from the window, so that the two are not read as one. */}
            <LineHeading>This month, {formatMonthName(spend.month.month)}</LineHeading>
            <Line label="So far" days={days} value={formatMoney(spend.month.toDate)} />
            <Line label="Projected" hint="This month’s spend so far, carried on at its daily rate to the month’s end" days={days} value={formatMoney(spend.month.projected)} />
          </Tile>
          <Tile
            label="Gadgets"
            value={formatCount(gadgets.used.value)}
            unit={`of ${formatCount(gadgets.total)} opened`}
            change={against(gadgets.used)}
            days={days}
            to={{ view: 'gadgets', filter: 'used' }}
            onDrill={onDrill}
          >
            <Line label="People using gadgets" hint="People who opened any gadget, theirs or someone else’s" change={against(gadgets.users)} days={days} to={{ view: 'people', sort: 'gadgetsUsed' }} onDrill={onDrill} value={formatCount(gadgets.users.value)} />
            <Line label="Makers who reached others" hint="People who own a gadget someone else opened" change={against(people.reachBuilders)} days={days} to={{ view: 'people', sort: 'peopleReached' }} onDrill={onDrill} value={formatCount(people.reachBuilders.value)} />
            <Line label="Automation runs" hint="Times a schedule, event or callback woke a gadget" change={against(gadgets.runs)} days={days} to={{ view: 'gadgets', sort: 'runs' }} onDrill={onDrill} value={formatCount(gadgets.runs.value)} />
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
                {TIERS.map(({ key, label, hint }) => (
                  <Key
                    key={key}
                    tone={TIER_TONES[key]}
                    label={label}
                    hint={hint}
                    value={people.tiers[key]}
                    to={{ view: 'people', tier: key }}
                    onDrill={onDrill}
                    note={key === 'inactive' && people.neverActive > 0 ? `${formatCount(people.neverActive)} never active` : undefined}
                  />
                ))}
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
              partialLast={USAGE_SO_FAR}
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
              partialLast={USAGE_SO_FAR}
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
                        // Each leads to who spent on it, but the spend on no model in particular.
                        <li key={model} className={cn('border-t border-kumo-line py-3 first:border-t-0', model !== OTHER_MODEL && 'group relative isolate')}>
                          <div className="flex items-baseline justify-between gap-4">
                            <span title={model} className="min-w-0 truncate text-kumo-default">{modelName(model)}</span>
                            <span className="flex shrink-0 items-baseline text-kumo-default tabular-nums">
                              <span className="me-2 text-sm text-kumo-subtle">{formatShare(cost, spend.total.value)}</span>
                              {model === OTHER_MODEL
                                ? formatMoney(cost)
                                : <Drill name={`Spend on ${modelName(model)}`} value={formatMoney(cost)} to={{ view: 'people', spendOn: { model }, sort: 'spend' }} onDrill={onDrill} className="self-center">{formatMoney(cost)}</Drill>}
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
                  <li key={purpose} className="group relative isolate border-t border-kumo-line py-3 first:border-t-0">
                    <div className="flex items-baseline justify-between gap-4">
                      <span className="min-w-0 text-kumo-default">{SOURCE_NAMES[purpose]}</span>
                      <span className="flex shrink-0 items-baseline text-kumo-default tabular-nums">
                        <span className="me-2 text-sm text-kumo-subtle">{formatShare(cost, spend.total.value)}</span>
                        <Drill name={`Spend on ${SOURCE_NAMES[purpose]}`} value={formatMoney(cost)} to={{ view: 'people', spendOn: { source: purpose }, sort: 'spend' }} onDrill={onDrill} className="self-center">{formatMoney(cost)}</Drill>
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
