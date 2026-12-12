import type { ReactNode } from 'react'
import { ADMIN_USAGE_TIER_DAYS, type AdminUsageCount, type AdminUsageOverview, type AdminUsageTier } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { SettingsCard, SettingsGroup } from '@gadgets/ui'
import { TONE_BG, type ChartTone } from '@/components/chartTones'
import { DailyChart } from '@/components/DailyChart'
import { SegmentBar } from '@/components/SegmentBar'
import { formatTokenCount } from '@/components/usageFormat'
import {
  comparesWithBefore, firstRecordedDay, formatAxisMoney, formatCompactCount, formatCount, formatDay, formatLongDay, formatMoney, formatMonthName, formatShare,
  modelName, SOURCE_DETAILS, SOURCE_NAMES,
} from './usageFigures'
import { UsageHint } from './UsageHint'
import { useAdminSettings } from '../useAdminSettings'
import { ADOPTION_TONES, MONEY_TONE, PEOPLE_TONE, SOURCE_TONES, TIER_TONES } from './usagePalette'
import { ChangeLine, ChangeNote } from './UsageSummary'

// A figure under a tile's headline, its value at the line's end; how it moved before the value, and
// anything that qualifies it, quieter, after.
const Line = ({ label, change, days, after, children }: { label: ReactNode; change?: AdminUsageCount; days: number; after?: string; children: ReactNode }) => (
  <div className="flex items-baseline justify-between gap-4 border-t border-kumo-line py-3 first:border-t-0">
    <dt className="min-w-0 flex-1 text-kumo-subtle">{label}</dt>
    <dd className="flex shrink-0 items-baseline gap-2 text-kumo-default tabular-nums">
      {change && <ChangeNote count={change} days={days} className="text-sm text-kumo-subtle" />}
      {children}
      {after && <span className="text-sm text-kumo-subtle">{after}</span>}
    </dd>
  </div>
)

// A heading inside a tile, over lines that are of something other than the window.
const LineHeading = ({ children }: { children: ReactNode }) => (
  <div className="border-t border-kumo-line pt-4 pb-1 text-xs font-medium tracking-wide text-kumo-subtle uppercase">{children}</div>
)

type TileProps = {
  title: string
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
const Tile = ({ title, value, unit, change, note, days, children }: TileProps) => (
  <SettingsCard>
    <section aria-label={title} className="flex flex-col border-b border-kumo-line py-4">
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
export const TIER_NAMES: Record<AdminUsageTier, string> = { frequent: 'Most days', weekly: 'Weekly', occasional: 'Now and then', inactive: 'Not active' }

const TIERS = [
  { key: 'frequent', label: 'Most days', hint: `Active on ${16} or more of their last ${ADMIN_USAGE_TIER_DAYS} days` },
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

// A part of a bar's key: its colour, its name and how many.
const Key = ({ tone, label, hint, value }: { tone: ChartTone; label: string; hint: string; value: number }) => (
  <li className="flex items-center gap-1.5">
    <span aria-hidden="true" className={cn('size-2 rounded-full', TONE_BG[tone])} />
    <UsageHint hint={hint}>{label}</UsageHint>
    <span className="text-kumo-default tabular-nums">{formatCount(value)}</span>
  </li>
)

/**
 * The deployment's use over a window, at a glance: who used it, what it cost and how far what was
 * built reached, each against the window before where that was recorded all through; how people
 * came to build and how often they came; activity, and spend by source, by day; and where the
 * spend went, by model and by source. What was billed through AI Gateway is said only where the
 * deployment provides models through it, as the Gateway models settings say.
 */
export const UsageOverview = ({ overview }: { overview: AdminUsageOverview }) => {
  const { days, from, trackingSince, people, spend, gadgets, byDay } = overview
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
      {/* Side by side where the part is wide enough for all three. */}
      <div className="@container">
        <div className="grid gap-3 @2xl:grid-cols-3">
          <Tile title="People" value={formatCount(people.active.value)} unit="active" change={against(people.active)} days={days}>
            <Line label={<UsageHint hint={`Active on 8 or more of their last ${ADMIN_USAGE_TIER_DAYS} days`}>Engaged</UsageHint>} change={against(people.engaged)} days={days}>{formatCount(people.engaged.value)}</Line>
            {people.monthlyActive > 0 && (
              <Line label={<UsageHint hint="People active in the last 7 days, of those active in the last 30">Weekly of monthly</UsageHint>} days={days}>
                {formatShare(people.weeklyActive, people.monthlyActive)}
              </Line>
            )}
            <Line label={<UsageHint hint={`Active in the ${days} days before, not in these`}>Dropped off</UsageHint>} days={days}>{formatCount(people.droppedOff)}</Line>
            <Line label={<UsageHint hint={`Accounts made in this time, of ${formatCount(people.total)} in all`}>New accounts</UsageHint>} change={against(people.created)} days={days}>{formatCount(people.created.value)}</Line>
          </Tile>
          <Tile title="Spend" value={formatMoney(spend.total.value)} change={against(spend.total)} days={days}>
            <Line label="Per active person" days={days}>{formatMoney(spend.perActivePerson)}</Line>
            {leaders > 0 && (
              <Line label={<UsageHint hint="The share of spend charged to the people who spent most">{`Top ${leaders} ${leaders === 1 ? 'person' : 'people'}`}</UsageHint>} days={days}>
                {formatShare(spend.topPeopleShare.share, 1)}
              </Line>
            )}
            {viaGateway && spend.confirmed > 0 && (
              <Line label={<UsageHint hint="Billed through AI Gateway; the rest is estimated from list prices">Billed via AI Gateway</UsageHint>} days={days}>
                {formatShare(spend.confirmed, spend.total.value)}
              </Line>
            )}
            {/* The calendar month, apart from the window, so that the two are not read as one. */}
            <LineHeading>{formatMonthName(spend.month.month)}</LineHeading>
            <Line label="So far" days={days}>{formatMoney(spend.month.toDate)}</Line>
            <Line label="Projected" days={days}>{formatMoney(spend.month.projected)}</Line>
          </Tile>
          <Tile
            title="Gadgets"
            value={formatCount(gadgets.usedByOthers.value)}
            unit="used beyond their maker"
            change={against(gadgets.usedByOthers)}
            days={days}
          >
            <Line label={<UsageHint hint="Different gadgets anyone opened in this time">Opened</UsageHint>} change={against(gadgets.used)} days={days} after={`of ${formatCount(gadgets.total)} in all`}>
              {formatCount(gadgets.used.value)}
            </Line>
            <Line label="Built" change={against(gadgets.created)} days={days}>{formatCount(gadgets.created.value)}</Line>
            <Line label={<UsageHint hint="People who opened any gadget">Using gadgets</UsageHint>} change={against(gadgets.users)} days={days}>{formatCount(gadgets.users.value)}</Line>
            <Line label={<UsageHint hint="People who own a gadget someone else opened">Their makers</UsageHint>} change={against(people.reachBuilders)} days={days}>{formatCount(people.reachBuilders.value)}</Line>
            <Line label={<UsageHint hint="Times a schedule, event or callback woke a gadget">Automation runs</UsageHint>} change={against(gadgets.runs)} days={days}>{formatCount(gadgets.runs.value)}</Line>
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
                {TIERS.map(({ key, label, hint }) => <Key key={key} tone={TIER_TONES[key]} label={label} hint={hint} value={people.tiers[key]} />)}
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
                ...(weekly ? [{ label: 'Weekly active', values: byDay.map(({ weeklyActive }) => weeklyActive), tone: 'soft' as const }] : []),
                { label: 'Built', values: byDay.map(({ builders }) => builders), tone: 'neutral' },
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
